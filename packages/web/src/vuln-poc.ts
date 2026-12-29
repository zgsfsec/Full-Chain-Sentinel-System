import { Type } from "typebox";
import { t } from "./i18n.ts";
import { pocRunDuration } from "./poc-run-shared.ts";
import type { SentinelVulnPoc } from "./protocol.ts";

export const vulnPocSchema = Type.Object({
	filename: Type.String({
		minLength: 1,
		maxLength: 120,
		pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$",
		description: "Download filename, e.g. poc.py or poc.sh; no directory components",
	}),
	script: Type.String({
		minLength: 1,
		maxLength: 65536,
		description:
			"Complete self-contained reproduction script, including imports and dependencies/setup instructions; for a static code-audit finding, a minimal reproducible request/check script with verified code locations; never just a path or pseudocode",
	}),
	command: Type.String({
		minLength: 1,
		maxLength: 4096,
		description:
			"The exact one-command invocation you already executed, including arguments, or for a static finding that could not be executed here the minimal command/request to reproduce it; refer to filename",
	}),
	successCriteria: Type.String({
		minLength: 1,
		maxLength: 4096,
		description:
			"Observable output or behavior that proves the vulnerability; state required manual interaction, if any",
	}),
	output: Type.String({
		minLength: 1,
		maxLength: 65536,
		description:
			"Actual output from executing this POC, including exit status if it printed nothing. For a static code-audit finding that could not be executed in this environment, state that it was not dynamically executed and cite the verified code locations/call chain. Do not invent or predict output",
	}),
});

/** Validate at the tool boundary as well as in the model-facing schema. */
export function normalizeVulnPoc(input: unknown): SentinelVulnPoc {
	if (!input || typeof input !== "object" || Array.isArray(input))
		throw new Error("必须提交一键复现 POC：文件名、完整脚本、执行命令、成功判定方式和实际输出或静态代码验证说明。");
	const value = input as Record<string, unknown>;
	for (const [key, limit] of [
		["filename", 120],
		["script", 65536],
		["command", 4096],
		["successCriteria", 4096],
		["output", 65536],
	] as const) {
		if (typeof value[key] !== "string" || !value[key].trim() || value[key].length > limit)
			throw new Error(`POC 的 ${key} 必须为非空文本，且不超过 ${limit} 个字符。`);
	}
	const poc = value as unknown as SentinelVulnPoc;
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(poc.filename))
		throw new Error("POC 文件名只能包含字母、数字、点、下划线和短横线，且必须以字母或数字开头。");
	return {
		filename: poc.filename,
		script: poc.script,
		command: poc.command.trim(),
		successCriteria: poc.successCriteria.trim(),
		output: poc.output,
	};
}

/**
 * The timeline entry a finished run leaves: how the script ended and how long it
 * took. It states the exit code and nothing more — whether that means the flaw
 * reproduced is for the operator to judge against the record's success criteria.
 */
export function pocRunNoteText(run: { code: number | null; durationMs: number; stopped: boolean }): string {
	const duration = pocRunDuration(run.durationMs);
	if (run.stopped) return t("运行 POC：已停止，用时 {duration}", { duration });
	if (run.code === null) return t("运行 POC：没有拿到退出码，用时 {duration}", { duration });
	return t("运行 POC：退出码 {code}，用时 {duration}", { code: run.code, duration });
}
