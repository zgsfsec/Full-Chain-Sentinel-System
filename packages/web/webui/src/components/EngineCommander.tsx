import { Badge, Empty, Space, Typography } from "antd";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { commanderEntries } from "../commander-process.ts";
import { t } from "../i18n.ts";
import { formatMs, toolSummary } from "../subagent-process.ts";
import type { SentinelEngine, SentinelProjectInfo, SentinelSubagentEvent, SentinelTeamGoal } from "../types.ts";
import { CommanderComposer } from "./EngineCommanderComposer.tsx";
import { TeamGoalDrawer, TeamGoalPill } from "./EngineTeamGoal.tsx";
import { MarkdownText } from "./MessageView.tsx";

const { Text } = Typography;

const STATUS_LABELS: Record<SentinelEngine["status"], string> = {
	queued: t("排队中"),
	running: t("执行中"),
	completed: t("已完成"),
	paused: t("已暂停"),
	scheduled: t("等待开始"),
	stopped: t("已终止"),
};

function clock(at: number): string {
	return new Date(at).toLocaleTimeString("zh-CN", { hour12: false });
}

interface CommanderFeedProps {
	engineId: string;
	status: SentinelEngine["status"];
	project: SentinelProjectInfo | null;
	events: SentinelSubagentEvent[];
	onSend: (message: unknown) => void;
	active?: boolean;
	readOnly?: boolean;
	/** The coordinator-only Goal of a generic Swarm team; absent everywhere else. */
	goal?: SentinelTeamGoal | null;
	roundLimit?: number;
}

export const CommanderFeed = memo(function CommanderFeed({
	engineId,
	status,
	project,
	events,
	onSend,
	active = true,
	readOnly = false,
	goal = null,
	roundLimit = 0,
}: CommanderFeedProps) {
	const feed = useRef<HTMLDivElement>(null);
	const follow = useRef(true);
	const entries = useMemo(() => commanderEntries(events), [events]);
	const [goalOpen, setGoalOpen] = useState(false);
	const goalDrawerId = useId();
	const goalPillRef = useRef<HTMLButtonElement>(null);
	const goalCloseRef = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (!goal && goalOpen) setGoalOpen(false);
	}, [goal, goalOpen]);
	useEffect(() => {
		if (!goalOpen) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setGoalOpen(false);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [goalOpen]);
	useEffect(() => {
		if (!goalOpen) return;
		const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		goalCloseRef.current?.focus();
		return () => {
			if (previous?.isConnected && previous !== document.body) previous.focus();
			else if (goalPillRef.current?.isConnected) goalPillRef.current.focus();
		};
	}, [goalOpen]);
	useEffect(() => {
		if (active && feed.current && follow.current) feed.current.scrollTop = feed.current.scrollHeight;
	}, [entries, active]);
	// antd shows a tab's pane in a later commit than the one that marks the tab
	// active, so the effect above can run while the stream is still `display:
	// none` and has no height to scroll. The stream is laid out afterwards: that
	// is when it moves to its end.
	useEffect(() => {
		const element = feed.current;
		if (!element) return;
		const observer = new ResizeObserver(() => {
			if (active && follow.current && element.clientHeight > 0) element.scrollTop = element.scrollHeight;
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [active]);
	return (
		<section className="engine-commander" aria-label={t("协调者")}>
			<div className="engine-workspace__panel-head">
				<Text strong>{readOnly ? t("历史指挥官记录") : t("协调者")}</Text>
				<Space size={8} align="center" wrap className="engine-team-goal__head-tools">
					<Badge
						status={status === "running" ? "processing" : status === "completed" ? "success" : "default"}
						text={STATUS_LABELS[status]}
					/>
					{!readOnly && goal ? (
						<TeamGoalPill
							goal={goal}
							roundLimit={roundLimit}
							open={goalOpen}
							drawerId={goalDrawerId}
							onToggle={() => setGoalOpen((open) => !open)}
							buttonRef={goalPillRef}
						/>
					) : null}
				</Space>
			</div>
			<div
				ref={feed}
				className="engine-commander__stream"
				aria-live="polite"
				onScroll={() => {
					if (!active) return;
					const element = feed.current;
					if (element) follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
				}}
			>
				{entries.length === 0 ? (
					<Empty
						image={Empty.PRESENTED_IMAGE_SIMPLE}
						description={readOnly ? t("旧版指挥官没有留下执行记录。") : t("协调者还没有动作。")}
					/>
				) : null}
				{entries.map((entry) => {
					if (entry.kind === "tool") {
						const { start, end } = entry;
						const name = start.toolName ?? end?.toolName ?? t("工具调用");
						const pending = !end;
						const duration = end
							? (end.durationMs ?? (start === end ? undefined : end.at - start.at))
							: undefined;
						const summary = toolSummary(
							name,
							start.args,
							end?.output ?? "",
							pending ? "running" : end.isError ? "error" : "done",
						);
						return (
							<details key={start.seq} className="engine-commander__process">
								<summary>
									<time className="engine-commander__time">{clock(start.at)}</time>
									<span className="engine-commander__tool" title={name}>
										{name}
									</span>
									<span className="engine-commander__preview" title={summary}>
										{summary || "—"}
									</span>
									<span
										className={
											end?.isError ? "engine-commander__result is-error" : "engine-commander__result"
										}
									>
										{pending
											? status === "running"
												? t("执行中")
												: t("未完成")
											: end.isError
												? t("失败")
												: t("成功")}
									</span>
									{duration !== undefined ? (
										<span className="engine-commander__duration">{formatMs(duration)}</span>
									) : null}
								</summary>
								<div className="engine-commander__details">
									{start.args !== undefined ? (
										<div>
											<Text type="secondary">{t("参数")}</Text>
											<pre>
												{typeof start.args === "string" ? start.args : JSON.stringify(start.args, null, 2)}
											</pre>
										</div>
									) : null}
									{end ? (
										<div>
											<Text type="secondary">{t("结果")}</Text>
											<pre>{end.output || t("（无输出）")}</pre>
											{end.truncated ? <Text type="secondary">{t("输出已截断")}</Text> : null}
										</div>
									) : null}
								</div>
							</details>
						);
					}
					const { event } = entry;
					if (event.kind === "thinking") {
						return (
							<details key={event.seq} className="engine-commander__process">
								<summary>
									<time className="engine-commander__time">{clock(event.at)}</time>
									<span>{t("思考")}</span>
									<span className="engine-commander__preview">
										{t("{count} 字", { count: (event.text ?? "").length })}
									</span>
								</summary>
								<div className="engine-commander__details">
									<MarkdownText text={event.text ?? ""} />
								</div>
							</details>
						);
					}
					if (event.kind === "text") {
						return (
							<div
								key={event.seq}
								className={
									event.from === "operator"
										? "engine-commander__message is-operator"
										: "engine-commander__message"
								}
							>
								<div className="engine-commander__meta">
									<span>{event.from === "operator" ? t("你") : readOnly ? t("指挥官") : t("协调者")}</span>
									<time>{clock(event.at)}</time>
								</div>
								{event.from === "operator" ? (
									<div className="engine-commander__operator-text">{event.text}</div>
								) : (
									<MarkdownText text={event.text ?? ""} />
								)}
							</div>
						);
					}
					return (
						<div
							key={event.seq}
							className={event.status === "error" ? "engine-commander__note is-error" : "engine-commander__note"}
						>
							{event.note ?? event.status ?? ""}
						</div>
					);
				})}
			</div>
			{!readOnly && (
				<CommanderComposer
					key={`${engineId}:${project?.id ?? "no-project"}`}
					status={status}
					project={project}
					onSubmit={(text) => {
						onSend({ type: "engine_steer_coordinator", id: engineId, text });
						follow.current = true;
					}}
				/>
			)}
			{!readOnly && goal ? (
				<TeamGoalDrawer
					goal={goal}
					roundLimit={roundLimit}
					open={goalOpen}
					drawerId={goalDrawerId}
					onClose={() => setGoalOpen(false)}
					closeButtonRef={goalCloseRef}
				/>
			) : null}
		</section>
	);
}, sameCommanderFeedProps);

function sameCommanderFeedProps(previous: CommanderFeedProps, next: CommanderFeedProps): boolean {
	if (previous.active === false && next.active === false) return true;
	return (
		previous.active === next.active &&
		previous.engineId === next.engineId &&
		previous.status === next.status &&
		previous.project === next.project &&
		previous.events === next.events &&
		previous.onSend === next.onSend &&
		previous.readOnly === next.readOnly &&
		previous.goal === next.goal &&
		previous.roundLimit === next.roundLimit
	);
}
