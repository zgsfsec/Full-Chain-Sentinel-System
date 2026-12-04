/**
 * The container guard model: the chat model the operator assigned to the `guard` role, asked about a process.
 *
 * It is an ordinary model from the model library, not a decision endpoint. It reads the account of a process as
 * a message and answers in JSON. What it is asked, and how its answer becomes a verdict, is in
 * container-security-judge.ts. What is here is one call with a deadline, JSON mode where the protocol has it,
 * and a reply that has to hold a JSON object, or the call failed.
 */
import { completeAuxiliaryModel } from "./auxiliary-model.ts";
import { t } from "./i18n.ts";
import { resolveLibraryRole } from "./model-library.ts";

export interface GuardQuestion {
	/** What the model is and what it may answer. */
	system: string;
	/** The account of one process, or of the processes of an inspection. */
	input: string;
	maxTokens: number;
}

/** Asks the guard model once and returns what it answered. Tests replace it. */
export type GuardCaller = (question: GuardQuestion, options: { signal: AbortSignal }) => Promise<string>;

/** The model behind the `guard` role, as the container security page names it and asks it. */
export interface GuardModel {
	/** The entry and the model: another one means the operator changed the model. */
	ident: string;
	label: string;
	ask: GuardCaller;
}

/** How long one question may take. A model that thinks needs half a minute. */
export const ANSWER_TIMEOUT_MS = 90_000;
/** Thinking is paid out of the output budget before the answer: this leaves room for the answer after it. */
export const ANSWER_TOKENS = 8000;

/** The model the `guard` role resolves to, or null when the role has nothing behind it. */
export function resolveGuardModel(agentDir: string): GuardModel | null {
	const resolved = resolveLibraryRole(agentDir, "guard");
	if (!resolved) return null;
	const config = { ...resolved.config, agentDir, providerId: resolved.entryId };
	return {
		ident: `${resolved.entryId}/${resolved.config.modelId}`,
		label: resolved.followedMain
			? t("{model}（跟随主模型）", { model: resolved.config.modelId })
			: `${resolved.entryName} ${resolved.config.modelId}`,
		ask: async (question, { signal }) => {
			const reply = await completeAuxiliaryModel(config, {
				systemPrompt: question.system,
				input: question.input,
				signal,
				json: true,
				// A classifier wants the answer, not the deliberation.
				disableReasoning: true,
				maxTokens: question.maxTokens,
			});
			if (!reply.content.trim() && reply.finishReason === "length") {
				// Seen with a thinking model given too small a budget: the deliberation used all of it.
				throw new GuardError(t("容器守护模型把输出额度都用在思考上，没有写出结论。给它换一个不思考的模型。"));
			}
			return reply.content;
		},
	};
}

/** Why a question to the guard model came back with nothing usable. */
export class GuardError extends Error {}

/** Asks once, within the deadline, and names the two ways the model can fail to answer at all. */
export async function askGuard(
	caller: GuardCaller,
	question: GuardQuestion,
	timeoutMs = ANSWER_TIMEOUT_MS,
): Promise<string> {
	try {
		return await caller(question, { signal: AbortSignal.timeout(timeoutMs) });
	} catch (error) {
		if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
			throw new GuardError(t("容器守护模型没有在规定时间内回答。"));
		}
		throw error;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON object the model answered, wherever in its text it put it; an error when there is none. */
export function readJsonObject(text: string): Record<string, unknown> {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start !== -1 && end > start) {
		try {
			const parsed: unknown = JSON.parse(text.slice(start, end + 1));
			if (isRecord(parsed)) return parsed;
		} catch {
			// Not JSON: reported below like a missing object.
		}
	}
	throw new GuardError(t("容器守护模型没有按要求回答一个 JSON 对象。"));
}
