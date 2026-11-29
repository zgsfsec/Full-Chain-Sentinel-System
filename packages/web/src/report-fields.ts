/** The values a report carries for its HTML template's fields, and who may set which. */

import type { HtmlReportTemplateSnapshot } from "./report-types.ts";

export const REPORT_FIELD_MAX_TEXT_CHARS = 4000;
export const REPORT_FIELD_MAX_MARKDOWN_CHARS = 32_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The values one side reports for the fields the template asks that side for.
 * A field that side does not fill is refused rather than dropped, so a value
 * never silently fails to reach the report.
 */
function readFieldValues(
	snapshot: HtmlReportTemplateSnapshot,
	submitted: unknown,
	source: "agent" | "operator",
	what: string,
): { fields: Record<string, string>; error?: string } {
	const declared = snapshot.fields.filter((field) => field.source === source);
	if (submitted === undefined) return { fields: {} };
	if (!isRecord(submitted)) return { fields: {}, error: `${what}必须是「字段名: 内容」的对象。` };
	const fields: Record<string, string> = {};
	for (const [name, value] of Object.entries(submitted)) {
		const field = declared.find((item) => item.name === name);
		if (!field) {
			return {
				fields: {},
				error: `${what}里有模板没有定义、或不由${source === "agent" ? "Agent" : "操作员"}填写的字段：${name}。`,
			};
		}
		if (typeof value !== "string") return { fields: {}, error: `字段「${field.label}」的内容必须是文字。` };
		const text = value.trim();
		// An empty value is a field left out, which is what an optional field may be.
		if (!text) continue;
		const limit = field.format === "markdown" ? REPORT_FIELD_MAX_MARKDOWN_CHARS : REPORT_FIELD_MAX_TEXT_CHARS;
		if (text.length > limit) return { fields: {}, error: `字段「${field.label}」的内容超过 ${limit} 字符上限。` };
		fields[name] = text;
	}
	return { fields };
}

/** What the agent reports: only the fields the template asks it for, and every required one present. */
export function resolveReportedFields(
	snapshot: HtmlReportTemplateSnapshot,
	reported: unknown,
): { fields: Record<string, string>; error?: string } {
	const { fields, error } = readFieldValues(snapshot, reported, "agent", "上报的字段（fields）");
	if (error) return { fields, error };
	const missing = snapshot.fields.filter((field) => field.source === "agent" && field.required && !fields[field.name]);
	if (missing.length > 0) {
		return {
			fields: {},
			error: `报告缺少必填字段：${missing.map((field) => `${field.label}（${field.name}）`).join("、")}。请在 fields 里补上后重新提交。`,
		};
	}
	return { fields };
}

/**
 * The operator's edits over what the report already holds: they replace the
 * operator's own fields, and what the agent reported stays as reported.
 */
export function mergeOperatorFields(
	snapshot: HtmlReportTemplateSnapshot | null | undefined,
	stored: Readonly<Record<string, string>>,
	submitted: unknown,
): { fields: Record<string, string>; error?: string } {
	if (!snapshot) {
		return isRecord(submitted) && Object.keys(submitted).length > 0
			? { fields: {}, error: "这是一份 Markdown 报告，没有报告信息可填。" }
			: { fields: { ...stored } };
	}
	const { fields, error } = readFieldValues(snapshot, submitted, "operator", "报告信息（fields）");
	if (error) return { fields: {}, error };
	for (const [name, value] of Object.entries(stored))
		if (snapshot.fields.some((field) => field.name === name && field.source === "agent")) fields[name] = value;
	return { fields };
}
