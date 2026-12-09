import { type AuxiliaryModelReply, completeAuxiliaryModel, resolveAuxiliaryModel } from "./auxiliary-model.ts";
import {
	applyWorkProcessAnalysis,
	buildWorkProcessInput,
	WORK_ANALYSIS_REFUSAL_LIMIT,
	WORK_PROCESS_PROMPT,
	WorkAnalysisRejected,
} from "./work-process-analysis.ts";
import { type WorkProcessSources, workEvidenceFingerprint } from "./work-process-source.ts";
import { type WorkProcessStore, workProcessKey } from "./work-process-store.ts";
import type {
	WorkAttempt,
	WorkAttemptOutcome,
	WorkProcess,
	WorkProcessItem,
	WorkProcessRef,
	WorkRevision,
	WorkSourceSnapshot,
} from "./work-process-types.ts";

export type WorkProcessCompletion = (
	input: string,
	signal: AbortSignal,
) => Promise<AuxiliaryModelReply & { model: string }>;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Which kind of failure an attempt ended in. The kind is what an operator
 * reads first: a refused answer needs a smaller batch, a timeout needs a
 * faster endpoint, and a cancelled run says nothing about the model.
 */
function attemptOutcome(controller: AbortController, error: unknown): WorkAttemptOutcome {
	if (controller.signal.aborted) return "aborted";
	return error instanceof Error && error.name === "TimeoutError" ? "timeout" : "error";
}

function initial(snapshot: WorkSourceSnapshot): WorkProcess {
	return {
		...snapshot.source,
		enabled: false,
		running: false,
		error: null,
		nodes: [],
		edges: [],
		evidence: [],
		consumed: {},
		pending: 0,
		revision: 0,
		model: null,
		usage: { input: 0, output: 0, total: 0 },
		lastAnalyzedAt: null,
	};
}

function synchronize(process: WorkProcess, snapshot: WorkSourceSnapshot): WorkProcess {
	const evidence = new Map(process.evidence.map((entry) => [entry.id, entry]));
	for (const lane of snapshot.lanes) for (const entry of lane.evidence) evidence.set(entry.id, entry);
	const nodes = new Map(process.nodes.map((node) => [node.id, node]));
	for (const node of snapshot.nodes) nodes.set(node.id, node);
	const edges = new Map(process.edges.map((edge) => [edge.id, edge]));
	for (const edge of snapshot.edges) edges.set(edge.id, edge);
	return {
		...process,
		...snapshot.source,
		nodes: [...nodes.values()],
		edges: [...edges.values()],
		evidence: [...evidence.values()],
		pending: snapshot.lanes
			.flatMap((lane) => lane.evidence)
			.filter((entry) => process.consumed[entry.id] !== workEvidenceFingerprint(entry)).length,
	};
}

/** Unconsumed records of one lane. A lane is the unit the analyzer works on. */
export interface WorkLaneState {
	ownerId: string;
	pending: number;
}

/** Why a wait stopped. Everything but `settled` means the graph is incomplete. */
export type WorkWaitReason = "settled" | "timeout" | "error" | "disabled" | "unavailable";

export interface WorkWaitResult {
	complete: boolean;
	reason: WorkWaitReason;
	/** Lanes that still hold unconsumed records; empty when the wait settled. */
	pending: WorkLaneState[];
	running: boolean;
	error: string | null;
	retry: { attempt: number; at: number } | null;
	waitedMs: number;
}

/**
 * Unconsumed records per lane, for the lanes a caller asked about only.
 * Hashing every record of a whole graph on each poll would cost more than the
 * analysis it is waiting for, and a waiter never needs the other lanes.
 */
function lanePending(process: WorkProcess, snapshot: WorkSourceSnapshot, ownerIds: Set<string>): WorkLaneState[] {
	const result: WorkLaneState[] = [];
	for (const lane of snapshot.lanes) {
		if (!ownerIds.has(lane.ownerId)) continue;
		let pending = 0;
		for (const entry of lane.evidence)
			if (process.consumed[entry.id] !== workEvidenceFingerprint(entry)) pending += 1;
		result.push({ ownerId: lane.ownerId, pending });
	}
	return result;
}

export function workProcessItem(process: WorkProcess): WorkProcessItem {
	const latest = [...process.nodes].reverse().find((node) => node.kind === "step");
	return {
		projectId: process.projectId,
		projectName: process.projectName,
		kind: process.kind,
		id: process.id,
		title: process.title,
		updatedAt: process.lastAnalyzedAt ?? process.updatedAt,
		active: process.active,
		enabled: process.enabled,
		state: process.retry
			? "retrying"
			: process.error
				? "error"
				: process.running
					? "analyzing"
					: process.enabled
						? "watching"
						: process.revision
							? "paused"
							: "off",
		nodeCount: process.nodes.filter((node) => node.kind === "step" || node.kind === "goal").length,
		pending: process.pending,
		intent: latest?.intent ?? "",
	};
}

/** One independent queue, two bounded model requests, and no execution/steering capability. */
export class WorkProcesses {
	private readonly store: WorkProcessStore;
	private readonly sources: WorkProcessSources;
	private readonly complete: WorkProcessCompletion;
	private readonly jobs = new Map<string, { ref: WorkProcessRef; once: boolean }>();
	private readonly running = new Map<string, AbortController>();
	private readonly lastLane = new Map<string, string>();
	private readonly versions = new Map<string, number>();
	private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/**
	 * Consecutive refused answers per link. Kept in memory on purpose: a restart
	 * is a new chance, while a running service must not spend calls forever on a
	 * batch the model keeps getting wrong.
	 */
	private readonly refusals = new Map<string, number>();
	/**
	 * Lanes a caller is blocked on, per graph. The analyzer serves them first:
	 * a conversation that keeps producing records would otherwise starve the
	 * finished lane a caller is waiting for, and no amount of waiting fixes that.
	 */
	private readonly priority = new Map<string, Map<string, number>>();
	private timer: ReturnType<typeof setInterval> | undefined;
	private closed = false;

	constructor(store: WorkProcessStore, sources: WorkProcessSources, complete: WorkProcessCompletion) {
		this.store = store;
		this.sources = sources;
		this.complete = complete;
		// A crash cannot leave a persisted request claiming to still be in flight.
		for (const process of store.list()) {
			const resolved = this.resolve(process);
			if (workProcessKey(resolved) !== workProcessKey(process)) {
				// Keep an old task-session graph on disk, but stop scheduling it as an independent link.
				store.save({ ...process, enabled: false, running: false, error: null, retry: null });
				continue;
			}
			if (!process.retry && process.enabled && process.error)
				process.retry = { attempt: 1, at: Date.now() + 3000, once: false };
			if (process.running || process.retry) store.save({ ...process, running: false });
			if (process.retry) this.scheduleRetry(process, process.retry);
		}
	}

	resolve(ref: WorkProcessRef): WorkProcessRef {
		return this.sources.resolve?.(ref) ?? ref;
	}

	private scheduleRetry(ref: WorkProcessRef, retry: NonNullable<WorkProcess["retry"]>): void {
		const key = workProcessKey(ref);
		clearTimeout(this.retryTimers.get(key));
		const timer = setTimeout(
			() => {
				this.retryTimers.delete(key);
				if (this.closed) return;
				const saved = this.store.get(ref)?.retry;
				if (saved?.at === retry.at && saved.attempt === retry.attempt) this.enqueue(ref, retry.once);
			},
			Math.max(0, retry.at - Date.now()),
		);
		timer.unref();
		this.retryTimers.set(key, timer);
	}

	start(): void {
		if (this.timer || this.closed) return;
		this.timer = setInterval(() => this.refresh(), 3000);
		this.timer.unref();
		this.refresh();
	}

	private refresh(): void {
		if (this.closed) return;
		for (const ref of this.store.watchers()) this.enqueue(ref, false);
	}

	async list(projectId: string, kind: WorkProcessRef["kind"]): Promise<WorkProcessItem[]> {
		const sources = await this.sources.list(projectId, kind);
		return sources.map((source) => {
			const saved = this.store.get(source);
			return saved
				? workProcessItem({ ...saved, ...source })
				: { ...source, enabled: false, state: "off", nodeCount: 0, pending: 0, intent: "" };
		});
	}

	async detail(ref: WorkProcessRef): Promise<WorkProcess> {
		return (await this.inspect(ref)).process;
	}

	/** The saved graph merged with what the sources show right now, plus the lanes behind it. */
	private async inspect(ref: WorkProcessRef): Promise<{ process: WorkProcess; snapshot: WorkSourceSnapshot }> {
		ref = this.resolve(ref);
		const snapshot = await this.sources.load(ref);
		const saved = this.store.get(ref);
		return { process: synchronize(saved ?? initial(snapshot), snapshot), snapshot };
	}

	async control(ref: WorkProcessRef, action: "enable" | "pause" | "analyze" | "retry"): Promise<WorkProcess> {
		ref = this.resolve(ref);
		const paused = action === "pause" ? this.store.get(ref) : null;
		const snapshot = paused ? null : await this.sources.load(ref);
		if (this.closed) throw new Error("工作链路服务已关闭");
		const key = workProcessKey(ref);
		this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
		this.running.get(key)?.abort();
		clearTimeout(this.retryTimers.get(key));
		this.retryTimers.delete(key);
		this.jobs.delete(key);
		this.priority.delete(key);
		this.refusals.delete(key);
		const current = this.store.get(ref) ?? (snapshot ? initial(snapshot) : paused);
		if (!current) throw new Error("工作链路不存在");
		const updated = {
			...current,
			enabled: action === "enable" ? true : action === "pause" ? false : current.enabled,
			running: false,
			error: null,
			retry: null,
		};
		const next = snapshot ? synchronize(updated, snapshot) : updated;
		next.running = action !== "pause" && next.pending > 0;
		this.store.save(next);
		if (action !== "pause") this.enqueue(ref, true);
		return next;
	}

	private enqueue(ref: WorkProcessRef, once: boolean): void {
		if (this.closed) return;
		const key = workProcessKey(ref);
		if (!this.jobs.has(key)) this.jobs.set(key, { ref, once });
		this.pump();
	}

	/**
	 * Analyze now instead of on the watcher's schedule. The watcher holds a small
	 * batch back for 15 seconds so a busy conversation is not analyzed record by
	 * record; a caller that must hand over a finished graph cannot wait for that.
	 */
	flush(ref: WorkProcessRef): void {
		if (this.closed) return;
		ref = this.resolve(ref);
		this.jobs.set(workProcessKey(ref), { ref, once: true });
		this.pump();
	}

	private hold(key: string, ownerIds: Set<string>): void {
		const held = this.priority.get(key) ?? new Map<string, number>();
		for (const ownerId of ownerIds) held.set(ownerId, (held.get(ownerId) ?? 0) + 1);
		this.priority.set(key, held);
	}

	private release(key: string, ownerIds: Set<string>): void {
		const held = this.priority.get(key);
		if (!held) return;
		for (const ownerId of ownerIds) {
			const left = (held.get(ownerId) ?? 0) - 1;
			if (left > 0) held.set(ownerId, left);
			else held.delete(ownerId);
		}
		if (held.size === 0) this.priority.delete(key);
	}

	/**
	 * Wait until the named lanes hold no unconsumed records, or until the
	 * deadline. Polling is the only option: one model call analyzes one lane of
	 * one graph at a time, and nothing signals when it lands.
	 */
	async waitForLanes(
		ref: WorkProcessRef,
		ownerIds: string[],
		options: { deadlineAt: number; intervalMs?: number },
	): Promise<WorkWaitResult> {
		const startedAt = Date.now();
		ref = this.resolve(ref);
		const key = workProcessKey(ref);
		const wanted = new Set(ownerIds);
		const interval = Math.max(200, options.intervalMs ?? 1500);
		const result = (
			process: WorkProcess | undefined,
			pending: WorkLaneState[],
			reason: WorkWaitReason,
		): WorkWaitResult => ({
			complete: reason === "settled",
			reason,
			pending,
			running: process?.running ?? false,
			error: process?.error ?? null,
			retry: process?.retry ? { attempt: process.retry.attempt, at: process.retry.at } : null,
			waitedMs: Date.now() - startedAt,
		});
		try {
			this.hold(key, wanted);
			while (true) {
				if (this.closed) return result(undefined, [], "unavailable");
				const { process, snapshot } = await this.inspect(ref);
				const pending = lanePending(process, snapshot, wanted).filter((lane) => lane.pending > 0);
				if (pending.length === 0) return result(process, [], "settled");
				// Nothing will consume these records: recording is off, or analysis
				// failed for good. Waiting out the deadline would only delay the
				// caller for a result that cannot change.
				if (!process.enabled) return result(process, pending, "disabled");
				if (process.error && !process.retry) return result(process, pending, "error");
				if (Date.now() >= options.deadlineAt) return result(process, pending, "timeout");
				this.flush(ref);
				await new Promise((resolve) => setTimeout(resolve, interval));
			}
		} finally {
			this.release(key, wanted);
		}
	}

	private pump(): void {
		if (this.closed) return;
		for (const [key, job] of this.jobs) {
			if (this.running.size >= 2) break;
			if (this.running.has(key)) continue;
			this.jobs.delete(key);
			const controller = new AbortController();
			this.running.set(key, controller);
			void this.run(job.ref, job.once, controller).finally(() => {
				this.running.delete(key);
				this.pump();
			});
		}
	}

	/**
	 * Writes one attempt row. A failing log must never cost the analysis its
	 * retry: the graph and the retry schedule are what an operator needs most,
	 * so a log that cannot be written is dropped rather than raised.
	 */
	private note(ref: WorkProcessRef, attempt: WorkAttempt): void {
		try {
			this.store.recordAttempt(ref, attempt);
		} catch {
			// Intentionally ignored; see above.
		}
	}

	private async run(ref: WorkProcessRef, once: boolean, controller: AbortController): Promise<void> {
		const key = workProcessKey(ref);
		const version = this.versions.get(key) ?? 0;
		const current = (): boolean =>
			!this.closed && !controller.signal.aborted && version === (this.versions.get(key) ?? 0);
		const startedAt = Date.now();
		// One row per attempt. A failure that already wrote its row must not get a
		// second one from the catch below, so every attempt clears this first.
		let noted = false;
		let attemptAt = startedAt;
		try {
			if (!current()) return;
			let process = this.store.get(ref);
			if (!process) return;
			once ||= process.retry?.once ?? false;
			if (process.retry && process.retry.at > Date.now()) return;
			if ((process.error && !process.retry) || (!process.enabled && !once)) return;
			const snapshot = await this.sources.load(ref);
			if (!current()) return;
			const stored = process;
			process = synchronize(process, snapshot);
			const pendingLanes = snapshot.lanes.filter((lane) =>
				lane.evidence.some((entry) => process?.consumed[entry.id] !== workEvidenceFingerprint(entry)),
			);
			const held = this.priority.get(key);
			const lane =
				(held ? pendingLanes.find((entry) => held.has(entry.ownerId)) : undefined) ??
				pendingLanes.find((entry) => entry.ownerId !== this.lastLane.get(key)) ??
				pendingLanes[0];
			if (!lane) {
				const next = { ...process, running: false, error: null, retry: null };
				if (JSON.stringify(next) !== JSON.stringify(stored)) this.store.save(next);
				return;
			}
			this.lastLane.set(key, lane.ownerId);
			let batch = lane.evidence
				.filter((entry) => process?.consumed[entry.id] !== workEvidenceFingerprint(entry))
				.slice(0, process.batchSize ?? 12);
			if (
				!once &&
				process.active &&
				batch.length < 12 &&
				process.lastAnalyzedAt !== null &&
				Date.now() - process.lastAnalyzedAt < 15_000
			) {
				this.store.save({ ...process, running: false });
				return;
			}
			this.store.save({ ...process, running: true });
			let compact = process.compactAnalysis ?? false;
			const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]);
			let reply: Awaited<ReturnType<WorkProcessCompletion>>;
			// Retry only truncation. Each unsuccessful response leaves the graph and cursor untouched.
			while (true) {
				noted = false;
				attemptAt = Date.now();
				const batchSize = batch.length;
				signal.throwIfAborted();
				try {
					reply = await this.complete(buildWorkProcessInput(process, lane, batch, compact), signal);
				} catch (error) {
					noted = true;
					this.note(ref, {
						at: attemptAt,
						outcome: attemptOutcome(controller, error),
						error: errorText(error),
						model: process.model,
						batchSize,
						compact,
						durationMs: Date.now() - attemptAt,
						pending: process.pending,
						revision: process.revision,
						usage: { input: 0, output: 0, total: 0 },
					});
					throw error;
				}
				if (!current()) {
					// The reply arrived after the run was cancelled: it analyzed nothing,
					// and without a row it would look like the batch was never tried.
					noted = true;
					this.note(ref, {
						at: attemptAt,
						outcome: "aborted",
						error: null,
						model: reply.model,
						batchSize,
						compact,
						durationMs: Date.now() - attemptAt,
						pending: process.pending,
						revision: process.revision,
						usage: reply.usage,
					});
					return;
				}
				process = {
					...process,
					model: reply.model,
					usage: {
						input: process.usage.input + reply.usage.input,
						output: process.usage.output + reply.usage.output,
						total: process.usage.total + reply.usage.total,
					},
				};
				if (reply.finishReason !== "length") {
					this.store.save({ ...process, running: true });
					break;
				}
				noted = true;
				this.note(ref, {
					at: attemptAt,
					outcome: "truncated",
					error: `模型输出被截断（finish_reason=length，本次输出 ${reply.usage.output} tokens）`,
					model: reply.model,
					batchSize,
					compact,
					durationMs: Date.now() - attemptAt,
					pending: process.pending,
					revision: process.revision,
					usage: reply.usage,
				});
				if (batch.length > 1) {
					batch = batch.slice(0, Math.max(1, Math.floor(batch.length / 2)));
					process.batchSize = batch.length;
				} else if (!compact) {
					compact = true;
					process.compactAnalysis = true;
				} else {
					this.store.save({ ...process, running: true });
					throw new Error(
						`工作链路模型输出被截断：已自动缩减至单条记录并使用精简输出，仍未完成（模型 ${reply.model}，本次输出 ${reply.usage.output} tokens）。请在 设置 → 模型 中提高该模型最大输出，或选择输出额度更高的模型；原有图谱与待分析记录已保留。`,
					);
				}
				this.store.save({ ...process, running: true });
			}
			let revision: WorkRevision;
			try {
				revision = applyWorkProcessAnalysis(process, lane, batch, reply.content);
			} catch (error) {
				noted = true;
				this.note(ref, {
					at: attemptAt,
					outcome: error instanceof WorkAnalysisRejected ? "refused" : "error",
					error: errorText(error),
					model: reply.model,
					batchSize: batch.length,
					compact,
					durationMs: Date.now() - attemptAt,
					pending: process.pending,
					revision: process.revision,
					usage: reply.usage,
				});
				throw error;
			}
			const nodes = new Map(process.nodes.map((node) => [node.id, node]));
			const edges = new Map(process.edges.map((edge) => [edge.id, edge]));
			for (const node of revision.nodes) nodes.set(node.id, node);
			for (const edge of revision.edges) edges.set(edge.id, edge);
			const consumed = { ...process.consumed };
			for (const entry of batch) consumed[entry.id] = workEvidenceFingerprint(entry);
			const next: WorkProcess = {
				...process,
				nodes: [...nodes.values()],
				edges: [...edges.values()],
				consumed,
				pending: process.pending - batch.length,
				running: false,
				error: null,
				retry: null,
				revision: revision.revision,
				lastAnalyzedAt: revision.at,
				model: reply.model,
			};
			this.store.save(next, revision);
			noted = true;
			this.note(ref, {
				at: attemptAt,
				outcome: "success",
				error: null,
				model: reply.model,
				batchSize: batch.length,
				compact,
				durationMs: Date.now() - attemptAt,
				pending: process.pending,
				revision: revision.revision,
				usage: reply.usage,
			});
			this.refusals.delete(key);
			if (next.pending > 0) this.jobs.set(key, { ref, once });
		} catch (error) {
			if (!current()) return;
			const process = this.store.get(ref);
			if (!process) return;
			const message = errorText(error);
			if (!noted) {
				// Nothing reached the model: the sources or the schedule failed first.
				// Without a row that failure would only ever show as a retry counter.
				this.note(ref, {
					at: startedAt,
					outcome: attemptOutcome(controller, error),
					error: message,
					model: process.model,
					batchSize: process.batchSize ?? 12,
					compact: process.compactAnalysis ?? false,
					durationMs: Date.now() - startedAt,
					pending: process.pending,
					revision: process.revision,
					usage: { input: 0, output: 0, total: 0 },
				});
			}
			// A refused answer is the model's, not the endpoint's: the same batch
			// will be refused again unless it shrinks or the model is told what
			// was wrong, so it shrinks and the reason is fed back through
			// `previousAnalysisError`. Stopping beats looping: a waiter would
			// otherwise burn its whole deadline on a batch that cannot pass.
			if (error instanceof WorkAnalysisRejected) {
				const refusals = (this.refusals.get(key) ?? 0) + 1;
				this.refusals.set(key, refusals);
				if (refusals >= WORK_ANALYSIS_REFUSAL_LIMIT) {
					this.store.save({
						...process,
						running: false,
						error: `${message}（已连续 ${refusals} 次被拒，已停止自动重试；原有图谱与待分析记录已保留，可在工作链路页面点「重试」）`,
						retry: null,
					});
					return;
				}
				const attempt = (process.retry?.attempt ?? 0) + 1;
				const retry = { attempt, at: Date.now() + 3000, once: once || (process.retry?.once ?? false) };
				const batchSize = process.batchSize ?? 12;
				this.store.save({
					...process,
					running: false,
					error: message,
					retry,
					...(batchSize > 1 ? { batchSize: Math.max(1, Math.floor(batchSize / 2)) } : { compactAnalysis: true }),
				});
				this.scheduleRetry(ref, retry);
				return;
			}
			const attempt = (process.retry?.attempt ?? 0) + 1;
			const retry = {
				attempt,
				at: Date.now() + Math.min(60000, 3000 * 2 ** Math.min(attempt - 1, 5)),
				once: once || (process.retry?.once ?? false),
			};
			this.store.save({ ...process, running: false, error: message, retry });
			this.scheduleRetry(ref, retry);
		}
	}

	revisions(ref: WorkProcessRef, nodeId: string) {
		ref = this.resolve(ref);
		return this.store.revisions(ref, nodeId);
	}

	async original(ref: WorkProcessRef, evidenceId: string): Promise<{ text: string; truncated: boolean }> {
		ref = this.resolve(ref);
		const process = await this.detail(ref);
		const entry = process.evidence.find((entry) => entry.id === evidenceId);
		if (!entry) throw new Error("证据记录不存在");
		return this.sources.original(ref, entry);
	}

	delete(ref: WorkProcessRef): void {
		const key = workProcessKey(ref);
		this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
		this.running.get(key)?.abort();
		clearTimeout(this.retryTimers.get(key));
		this.retryTimers.delete(key);
		this.jobs.delete(key);
		this.priority.delete(key);
		this.refusals.delete(key);
		this.store.delete(ref);
	}

	purgeProject(projectId: string): void {
		for (const process of this.store.list(projectId)) this.delete(process);
	}

	close(): void {
		this.closed = true;
		clearInterval(this.timer);
		for (const timer of this.retryTimers.values()) clearTimeout(timer);
		this.retryTimers.clear();
		for (const controller of this.running.values()) controller.abort();
		for (const process of this.store.list()) if (process.running) this.store.save({ ...process, running: false });
		this.jobs.clear();
		this.priority.clear();
		this.store.close();
	}
}

export function completeWorkProcess(agentDir: string): WorkProcessCompletion {
	return async (input, signal) => {
		const config = resolveAuxiliaryModel(agentDir, "workprocess");
		if (!config) throw new Error("请在设置 → 模型中配置工作链路模型");
		const reply = await completeAuxiliaryModel(config, {
			input,
			signal,
			systemPrompt: WORK_PROCESS_PROMPT,
			json: true,
		});
		return { ...reply, model: config.modelId };
	};
}
