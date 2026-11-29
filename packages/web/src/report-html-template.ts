/**
 * An HTML report template: HTML and CSS with `{{…}}` placeholders that the
 * console fills in when a report is shown or exported.
 *
 * A template holds no logic. No scripts, no loops, no conditions: the console
 * hands it finished pieces (the rendered Markdown, the table of contents, field
 * values), so a template cannot fail at render time and a report cannot run code
 * in the console.
 *
 * The server checks templates with this module and the browser's editor checks
 * its drafts with it, so it uses nothing only one of them has: no Node built-ins.
 */
import type {
	AnyReportTemplateSnapshot,
	HtmlReportTemplateSnapshot,
	HtmlTemplateField,
	HtmlTemplateSection,
	ReportTemplateKind,
} from "./report-types.ts";

export const HTML_TEMPLATE_MAX_BYTES = 256 * 1024;
export const HTML_TEMPLATE_MAX_FIELDS = 40;
/** Field names double as placeholder names and JSON keys, so they stay plain. */
export const FIELD_NAME_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
export const HTML_PLACEHOLDER_HELP =
	"可用的占位符：{{title}}、{{project}}、{{createdAt}}、{{toc}}、{{body}}、{{section:章节标题}}、{{details:章节标题}}（章节，三级标题折叠）、{{field:字段名}}、{{pie:字段名}}（饼图）、{{bars:字段名}}（条形图）";

/** What a new HTML template starts from in the editor: a valid template an operator edits into their own. */
export const HTML_TEMPLATE_STARTER = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{title}}</title>
<style>
body { margin: 0; padding: 40px 24px; color: #1f2733; font: 15px/1.75 "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; background: #f3f5f8; }
.report { max-width: 860px; margin: 0 auto; padding: 48px 56px; background: #fff; border: 1px solid #dfe5ec; border-radius: 6px; }
h1 { margin: 0 0 8px; font-size: 26px; }
.meta { margin: 0 0 24px; color: #6b7787; font-size: 13px; }
h2 { margin: 28px 0 10px; font-size: 19px; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 8px 10px; border: 1px solid #cfd8e3; text-align: left; }
img { max-width: 100%; }
pre { padding: 12px 16px; overflow-x: auto; background: #f6f8fa; border-radius: 4px; white-space: pre-wrap; }
</style>
</head>
<body>
<article class="report">
<h1>{{title}}</h1>
<p class="meta">{{project}} · {{createdAt}}</p>
{{toc}}
<main>
{{body}}
</main>
</article>
</body>
</html>
`;

const utf8 = new TextEncoder();

export type HtmlPlaceholder =
	| { kind: "title" | "project" | "createdAt" | "toc" | "body" }
	/** A chapter placed as it was written, or with each of its third-level subsections folded into an item the reader opens. */
	| { kind: "section" | "details"; name: string }
	| { kind: "field"; name: string }
	/** A chart drawn from the table a Markdown field holds: a ring, or one bar per row. */
	| { kind: "chart"; chart: "pie" | "bars"; name: string }
	| { kind: "unknown"; text: string };

const SIMPLE_PLACEHOLDERS = ["title", "project", "createdAt", "toc", "body"];

/** Every `{{…}}` in a template, braces included; the capture is what it names. */
export const HTML_PLACEHOLDER_PATTERN = /\{\{([^{}]*)\}\}/g;

/** What one placeholder names, given the text between its braces. */
export function parseHtmlPlaceholder(text: string): HtmlPlaceholder {
	const trimmed = text.trim();
	const split = trimmed.indexOf(":");
	const head = split === -1 ? trimmed : trimmed.slice(0, split).trim();
	const argument = split === -1 ? "" : trimmed.slice(split + 1).trim();
	if (split === -1 && (SIMPLE_PLACEHOLDERS as string[]).includes(trimmed))
		return { kind: trimmed as "title" | "project" | "createdAt" | "toc" | "body" };
	if (argument && (head === "section" || head === "details" || head === "field"))
		return { kind: head, name: argument };
	if (argument && (head === "pie" || head === "bars")) return { kind: "chart", chart: head, name: argument };
	return { kind: "unknown", text: trimmed };
}

/** Every `{{…}}` in the template, in document order. One it does not recognise comes back as `unknown`. */
export function parseHtmlPlaceholders(html: string): HtmlPlaceholder[] {
	return [...html.matchAll(HTML_PLACEHOLDER_PATTERN)].map((match) => parseHtmlPlaceholder(match[1]));
}

/** Content that runs code or loads another document has no place in a template. */
const ACTIVE_CONTENT: readonly [RegExp, string][] = [
	[/<\s*script\b/i, "脚本"],
	[/\bon[a-z]+\s*=/i, "事件处理属性（onclick 等）"],
	[/javascript\s*:/i, "javascript: 链接"],
	[/<\s*(iframe|object|embed|link)\b/i, "iframe、object、embed 或 link 标签"],
	[/<\s*meta[^>]*http-equiv\s*=\s*["']?\s*refresh/i, "自动跳转的 meta 标签"],
];

/** Checks one field of a field table and returns it in its stored form; throws, in words for the operator, when it is not well-formed. */
function checkField(item: unknown): HtmlTemplateField {
	if (!item || typeof item !== "object") throw new Error("字段表里有不是对象的项。");
	const field = item as Record<string, unknown>;
	if (typeof field.name !== "string" || !FIELD_NAME_PATTERN.test(field.name))
		throw new Error("字段名只能用字母、数字、横线和下划线，1–40 个字符。");
	if (typeof field.label !== "string" || !field.label.trim() || field.label.trim().length > 60)
		throw new Error(`字段 ${field.name} 的显示名须为 1–60 个字符。`);
	if (typeof field.description !== "string" || field.description.length > 500)
		throw new Error(`字段 ${field.name} 的填写说明不能超过 500 个字符。`);
	if (field.source !== "agent" && field.source !== "operator")
		throw new Error(`字段 ${field.name} 的来源只能是 agent 或 operator。`);
	if (typeof field.required !== "boolean") throw new Error(`字段 ${field.name} 必须写明是否必填。`);
	if (field.format !== "text" && field.format !== "markdown")
		throw new Error(`字段 ${field.name} 的格式只能是 text 或 markdown。`);
	return {
		name: field.name,
		label: field.label.trim(),
		description: field.description,
		source: field.source,
		required: field.required,
		format: field.format,
	};
}

/** The field table as the console stores it; throws when it is not a list of well-formed, uniquely named fields. */
export function validateHtmlTemplateFields(fields: unknown): HtmlTemplateField[] {
	if (!Array.isArray(fields) || fields.length > HTML_TEMPLATE_MAX_FIELDS)
		throw new Error(`字段表必须是最多 ${HTML_TEMPLATE_MAX_FIELDS} 项的列表。`);
	const names = new Set<string>();
	return fields.map((item) => {
		const field = checkField(item);
		if (names.has(field.name)) throw new Error(`字段名重复：${field.name}。`);
		names.add(field.name);
		return field;
	});
}

/** What is wrong with one field of the editor's field table, in words; null when it is well-formed. A name another field already has is not judged here. */
export function htmlTemplateFieldError(field: unknown): string | null {
	try {
		checkField(field);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

export const HTML_TEMPLATE_MAX_SECTIONS = 40;
/** A chapter name is a heading: one line, short, and free of the marks a heading or a placeholder is made of. */
const SECTION_NAME_PATTERN = /^[^\r\n#{}|]{1,60}$/;

/** Checks one chapter of a template's section table and returns it in its stored form; throws, in words for the operator, when it is not well-formed. */
function checkSection(item: unknown): HtmlTemplateSection {
	if (!item || typeof item !== "object") throw new Error("章节表里有不是对象的项。");
	const section = item as Record<string, unknown>;
	if (typeof section.name !== "string" || !SECTION_NAME_PATTERN.test(section.name.trim()))
		throw new Error("章节名须为 1–60 个字符的单行文字，不含 #、花括号和竖线。");
	if (typeof section.description !== "string" || section.description.length > 500)
		throw new Error(`章节 ${section.name.trim()} 的填写说明不能超过 500 个字符。`);
	return { name: section.name.trim(), description: section.description };
}

/** The section table as the console stores it; throws when it is not a list of well-formed, uniquely named chapters. */
export function validateHtmlTemplateSections(sections: unknown): HtmlTemplateSection[] {
	if (!Array.isArray(sections) || sections.length > HTML_TEMPLATE_MAX_SECTIONS)
		throw new Error(`章节表必须是最多 ${HTML_TEMPLATE_MAX_SECTIONS} 项的列表。`);
	const names = new Set<string>();
	return sections.map((item) => {
		const section = checkSection(item);
		if (names.has(section.name)) throw new Error(`章节名重复：${section.name}。`);
		names.add(section.name);
		return section;
	});
}

/** What is wrong with one chapter of the editor's section table, in words; null when it is well-formed. A name another chapter already has is not judged here. */
export function htmlTemplateSectionError(section: unknown): string | null {
	try {
		checkSection(section);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/**
 * Refuse a template that could not serve every report written for it: unknown
 * placeholders, active content, a `{{body}}` next to `{{section}}` or
 * `{{details}}` placeholders (the report would be placed twice over), a chapter
 * or a field that is placed but not declared, a chart placed for a field that
 * is not a Markdown table, and a chapter that is declared but never placed.
 *
 * The editor's preview passes `forPreview`, which lets an undeclared chapter or
 * field through while its row is still being filled in: the value shows as
 * missing, where refusing would blank the preview.
 */
export function validateHtmlTemplate(
	html: unknown,
	fields: readonly HtmlTemplateField[],
	sections: readonly HtmlTemplateSection[] = [],
	forPreview = false,
): void {
	if (typeof html !== "string" || !html.trim()) throw new Error("请填写 HTML 模板正文。");
	if (utf8.encode(html).length > HTML_TEMPLATE_MAX_BYTES) throw new Error("HTML 模板正文不能超过 256 KB。");
	for (const [pattern, what] of ACTIVE_CONTENT) if (pattern.test(html)) throw new Error(`HTML 模板不能包含${what}。`);
	const declaredFields = new Set(fields.map((field) => field.name));
	const declaredSections = new Set(sections.map((section) => section.name));
	const placedSections = new Set<string>();
	let body = false;
	for (const placeholder of parseHtmlPlaceholders(html)) {
		if (placeholder.kind === "unknown")
			throw new Error(`模板里有不认识的占位符「{{${placeholder.text}}}」。${HTML_PLACEHOLDER_HELP}。`);
		if (placeholder.kind === "field" && !forPreview && !declaredFields.has(placeholder.name))
			throw new Error(`占位符 {{field:${placeholder.name}}} 对应的字段不在字段表里。`);
		if (placeholder.kind === "section" || placeholder.kind === "details") {
			// Both place a chapter; `details` only folds what is under its third-level headings.
			if (!forPreview && !declaredSections.has(placeholder.name))
				throw new Error(`占位符 {{${placeholder.kind}:${placeholder.name}}} 对应的章节不在章节表里。`);
			placedSections.add(placeholder.name);
		}
		if (placeholder.kind === "chart") {
			// A chart is drawn from the table its field holds, so there must be a field, and it must be Markdown.
			const placed = `{{${placeholder.chart}:${placeholder.name}}}`;
			const field = fields.find((item) => item.name === placeholder.name);
			if (!forPreview && !field) throw new Error(`占位符 ${placed} 对应的字段不在字段表里。`);
			if (field && field.format !== "markdown")
				throw new Error(
					`占位符 ${placed} 要画成图表，字段 ${placeholder.name} 的格式必须是 markdown（一张两列表格）。`,
				);
		}
		if (placeholder.kind === "body") body = true;
	}
	if (body && placedSections.size > 0)
		throw new Error(
			"模板不能同时用 {{body}} 和 {{section:章节标题}}（或 {{details:章节标题}}）：正文要么整篇放置，要么按章节分开放置。",
		);
	if (!body && placedSections.size === 0)
		throw new Error(`模板至少要用 {{body}} 或一个 {{section:章节标题}} 放置报告正文。${HTML_PLACEHOLDER_HELP}。`);
	const unplaced = sections.find((section) => !placedSections.has(section.name));
	if (unplaced) throw new Error(`章节「${unplaced.name}」没有放进模板，缺少 {{section:${unplaced.name}}}。`);
}

/** The chapters a template declares that a report's Markdown has no `##` heading for, judged the way the console places chapters. */
export function missingReportSections(sections: readonly HtmlTemplateSection[], markdown: string): string[] {
	const found = splitReportSections(markdown).sections;
	return sections.filter((section) => findReportSection(found, section.name) === -1).map((section) => section.name);
}

/** A frozen template of either kind, narrowed to the HTML one: the kind that makes reports web pages. */
export function isHtmlTemplateSnapshot(
	template: AnyReportTemplateSnapshot | null | undefined,
): template is HtmlReportTemplateSnapshot {
	return !!template && "html" in template;
}

/** Whether a frozen template makes Markdown reports or web pages; null when no template was chosen. */
export function reportTemplateKind(template: AnyReportTemplateSnapshot | null | undefined): ReportTemplateKind | null {
	if (!template) return null;
	return isHtmlTemplateSnapshot(template) ? "html" : "markdown";
}

/** One `##` heading and what follows it, up to the next `##`. */
export interface ReportSection {
	/** The heading line, e.g. `## 3. 测试方法`. */
	heading: string;
	/** The heading's text. */
	title: string;
	/** The section without its heading line. */
	body: string;
}

/** Split a report at its second-level headings so a template can place each chapter on its own. */
export function splitReportSections(markdown: string): { preamble: string; sections: ReportSection[] } {
	const lines = markdown.split("\n");
	const sections: ReportSection[] = [];
	let preamble: string[] = [];
	let current: ReportSection | undefined;
	let body: string[] = [];
	for (const line of lines) {
		const heading = /^##\s+(.+?)\s*#*\s*$/.exec(line);
		if (heading) {
			if (current) sections.push({ ...current, body: body.join("\n") });
			else preamble = body;
			current = { heading: line, title: heading[1], body: "" };
			body = [];
		} else body.push(line);
	}
	if (current) sections.push({ ...current, body: body.join("\n") });
	else preamble = body;
	return { preamble: preamble.join("\n"), sections };
}

/** A heading as a template names it: without its number, surrounding space or trailing punctuation. */
export function normalizeSectionTitle(title: string): string {
	return title
		.replace(
			/^\s*(?:第\s*[0-9一二三四五六七八九十百千]+\s*[章节部分篇]|[0-9]+(?:\.[0-9]+)*\s*[.、．)：:]?|[（(][0-9一二三四五六七八九十]+[)）)])\s*/,
			"",
		)
		.replace(/[\s.。．、:：;；]+$/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Where a template's `{{section:name}}` points. The name must match a heading
 * once numbering is dropped; when nothing matches exactly, one heading that
 * contains the name is taken, so 「修复建议」 finds 「8.2 整体改进与修复建议」.
 */
export function findReportSection(sections: readonly ReportSection[], name: string): number {
	const wanted = normalizeSectionTitle(name);
	if (!wanted) return -1;
	const exact = sections.findIndex((section) => normalizeSectionTitle(section.title) === wanted);
	if (exact !== -1) return exact;
	const titled = sections.map((section, index) => ({ index, title: normalizeSectionTitle(section.title) }));
	return titled.find((section) => section.title.includes(wanted))?.index ?? -1;
}
