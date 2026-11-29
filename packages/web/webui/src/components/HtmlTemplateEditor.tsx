/**
 * The HTML template editor: the template's name, the chapters it asks the agent
 * to write, the fields, and its HTML. The preview on the right fills the draft
 * with a sample report, so an operator sees what a report will look like before
 * saving.
 *
 * This file runs in the browser: it may use only what `report-html-template.ts`
 * guarantees works there as well as on the server.
 */

import { DeleteOutlined, PlusOutlined } from "@ant-design/icons";
import { Alert, Button, Checkbox, Input, Select, Typography } from "antd";
import { useDeferredValue, useMemo } from "react";
import {
	FIELD_NAME_PATTERN,
	HTML_PLACEHOLDER_HELP,
	HTML_TEMPLATE_MAX_FIELDS,
	HTML_TEMPLATE_MAX_SECTIONS,
	htmlTemplateFieldError,
	htmlTemplateSectionError,
	parseHtmlPlaceholders,
	validateHtmlTemplate,
	validateHtmlTemplateFields,
	validateHtmlTemplateSections,
} from "../../../src/report-html-template.ts";
import type { HtmlTemplateField, HtmlTemplateSection } from "../../../src/report-types.ts";
import { getLanguage } from "../i18n.ts";
import { renderHtmlReport } from "../report-html.tsx";
import { HtmlReportFrame } from "./ReportHtmlView.tsx";

const tx = (zh: string, en: string) => getLanguage() === "en" ? en : zh;

/**
 * An HTML template as the editor holds it: its content, and once saved its id
 * and revision. A template states its chapters, each placed by
 * `{{section:章节名}}`, or takes the whole report in `{{body}}`; never both.
 */
export interface HtmlTemplateDraft {
	kind: "html";
	name: string;
	html: string;
	sections: HtmlTemplateSection[];
	fields: HtmlTemplateField[];
	id?: string;
	revision?: string;
}

/** What keeps this draft from being saved, in the server's own words; null when it is a valid template. */
export function htmlTemplateError(draft: { html: string; sections?: unknown; fields: unknown }): string | null {
	try {
		const sections = validateHtmlTemplateSections(draft.sections ?? []);
		validateHtmlTemplate(draft.html, validateHtmlTemplateFields(draft.fields), sections);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/**
 * The fields the preview can already place: every row whose name is usable, the
 * first time that name appears. A row that is still being filled in has no name
 * yet and is left out; what is missing from it is said on the row itself.
 */
export function previewFields(fields: readonly HtmlTemplateField[]): HtmlTemplateField[] {
	const seen = new Set<string>();
	return fields.flatMap((field) => {
		if (!FIELD_NAME_PATTERN.test(field.name) || seen.has(field.name)) return [];
		seen.add(field.name);
		return [{ ...field, label: field.label.trim() || field.name }];
	});
}

/** The chapters of the section table the preview can work with: every row with a usable name, the first time it appears. */
export function previewSections(sections: readonly HtmlTemplateSection[]): HtmlTemplateSection[] {
	const seen = new Set<string>();
	return sections.flatMap((section) => {
		if (htmlTemplateSectionError(section) !== null || seen.has(section.name.trim())) return [];
		seen.add(section.name.trim());
		return [{ name: section.name.trim(), description: section.description }];
	});
}

/** The chapter names the HTML places, as it wrote them (`{{section:…}}`) or with their subsections folded (`{{details:…}}`). */
function placedSectionNames(html: string): Set<string> {
	return new Set(
		parseHtmlPlaceholders(html).flatMap((placeholder) =>
			placeholder.kind === "section" || placeholder.kind === "details" ? [placeholder.name] : [],
		),
	);
}

/** The chapter names the HTML places with `{{details:…}}`. */
function foldedSectionNames(html: string): Set<string> {
	return new Set(
		parseHtmlPlaceholders(html).flatMap((placeholder) => (placeholder.kind === "details" ? [placeholder.name] : [])),
	);
}

/**
 * What keeps the preview from rendering: a problem with the HTML itself. A field
 * or a chapter the table does not declare (yet) shows as missing in the preview,
 * a chapter declared but not placed yet is left for the row to say, and a row
 * still being filled in is said on its own row.
 */
export function htmlPreviewError(draft: HtmlTemplateDraft): string | null {
	try {
		const placed = placedSectionNames(draft.html);
		const sections = previewSections(draft.sections).filter((section) => placed.has(section.name));
		validateHtmlTemplate(draft.html, previewFields(draft.fields), sections, true);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** What is wrong with one row of the field table: the field itself, or a usable name an earlier row already has. */
export function fieldRowError(field: HtmlTemplateField, index: number, fields: readonly HtmlTemplateField[]): string | null {
	const fault = htmlTemplateFieldError(field);
	if (fault) return fault;
	const earlier = fields.slice(0, index).some((other) => other.name === field.name);
	return earlier ? tx(`字段名重复：${field.name}。`, `Duplicate field name: ${field.name}.`) : null;
}

/** What is wrong with one row of the section table: the chapter itself, or a name an earlier row already has. */
export function sectionRowError(section: HtmlTemplateSection, index: number, sections: readonly HtmlTemplateSection[]): string | null {
	const fault = htmlTemplateSectionError(section);
	if (fault) return fault;
	const earlier = sections.slice(0, index).some((other) => other.name.trim() === section.name.trim());
	return earlier ? tx(`章节名重复：${section.name.trim()}。`, `Duplicate chapter name: ${section.name.trim()}.`) : null;
}

/** A short report with a title, an opening, three numbered chapters and one sub-heading, as reports are written. */
const SAMPLE_REPORT = [
	"# 示例报告",
	"",
	"这是模板预览用的示例正文。**加粗**、`代码`、[链接](https://example.com) 和表格会按 HTML 显示。",
	"",
	"## 1. 概述",
	"",
	"| 项目 | 内容 |",
	"| --- | --- |",
	"| 范围 | 示例 |",
	"",
	"## 2. 漏洞详情",
	"",
	"### 2.1 示例漏洞",
	"",
	"- **等级**：高危",
	"- **目标**：https://example.com",
	"",
	"```http",
	"GET / HTTP/1.1",
	"Host: example.com",
	"```",
	"",
	"## 3. 修复建议",
	"",
	"1. 示例建议",
	"",
].join("\n");

/**
 * The preview's sample report: one chapter for each the template declares, or
 * the fixed one for a template that takes the whole report. A chapter the page
 * folds gets two subsections, so the folded items can be seen.
 */
function sampleReport(sections: readonly HtmlTemplateSection[], folded: ReadonlySet<string>): string {
	if (sections.length === 0) return SAMPLE_REPORT;
	return [
		"# 示例报告",
		"",
		"这是模板预览用的开头正文。**加粗**、`代码` 和表格会按 HTML 显示。",
		"",
		// Headings carry no number, as the agent is told to write them: a template that numbers chapters itself would print two.
		...sections.flatMap((section) => [
			`## ${section.name}`,
			"",
			section.description ? `${section.description}：这一章的示例内容。` : "这一章的示例内容。",
			"",
			"| 项目 | 内容 |",
			"| --- | --- |",
			"| 示例 | 内容 |",
			"",
			...(folded.has(section.name)
				? [
						"### 示例项一",
						"",
						"点开一项才看到的内容。**加粗**、`代码` 和列表都在这里。",
						"",
						"- 要点一",
						"- 要点二",
						"",
						"### 示例项二",
						"",
						"第二项的内容，默认收起。",
						"",
					]
				: []),
		]),
	].join("\n");
}

const newField: HtmlTemplateField = {
	name: "",
	label: "",
	description: "",
	source: "agent",
	required: false,
	format: "text",
};
const newSection: HtmlTemplateSection = { name: "", description: "" };
/** A chart's sample: the three severities, so a previewed ring or bar list shows them in their own colors. */
const CHART_SAMPLE = ["| 等级 | 数量 |", "| --- | --- |", "| 高危 | 4 |", "| 中危 | 7 |", "| 低危 | 5 |"].join("\n");

function SectionsEditor({ sections, onChange, disabled }: {
	sections: HtmlTemplateSection[]; onChange: (sections: HtmlTemplateSection[]) => void; disabled: boolean;
}) {
	const update = (index: number, change: Partial<HtmlTemplateSection>) =>
		onChange(sections.map((section, at) => (at === index ? { ...section, ...change } : section)));
	return <div className="report-fields">
		{sections.map((section, index) => {
			// A row just added is not wrong yet: it says what it needs instead of an error.
			const fresh = !section.name;
			const fault = fresh ? null : sectionRowError(section, index, sections);
			return <div key={index} className="report-fields__row report-fields__row--sections">
				<div>
					<label className="report-fields__label">{tx("章节名", "Chapter")}</label>
					<Input aria-label={tx("章节名", "Chapter")} placeholder={tx("概述", "Overview")} value={section.name} maxLength={60} disabled={disabled} status={fault && !section.name.trim() ? "error" : undefined} onChange={(event) => update(index, { name: event.target.value })} />
				</div>
				<div className="report-fields__wide">
					<label className="report-fields__label">{tx("填写说明", "Description")}</label>
					<Input aria-label={tx("章节填写说明", "Chapter description")} placeholder={tx("这一章写什么，例如：目标、范围和测试时间", "What this chapter holds, e.g. targets, scope and dates")} value={section.description} maxLength={500} disabled={disabled} onChange={(event) => update(index, { description: event.target.value })} />
				</div>
				<div className="report-fields__actions">
					<Button type="text" size="small" danger icon={<DeleteOutlined />} aria-label={tx("删除章节", "Remove chapter")} disabled={disabled} onClick={() => onChange(sections.filter((_, at) => at !== index))} />
				</div>
				{fresh ? <Typography.Text type="secondary" className="report-fields__error">{tx("新章节：填上章节名，Agent 就必须写这个二级标题；再用 {{section:章节名}} 把它放进 HTML。", "New chapter: once named, the agent must write this second-level heading; place it in the HTML with {{section:name}}.")}</Typography.Text> : null}
				{fault ? <Typography.Text type="danger" className="report-fields__error">{fault}</Typography.Text> : null}
			</div>;
		})}
		<Button size="small" icon={<PlusOutlined />} disabled={disabled || sections.length >= HTML_TEMPLATE_MAX_SECTIONS} onClick={() => onChange([...sections, { ...newSection }])}>{tx("添加章节", "Add chapter")}</Button>
	</div>;
}

function FieldsEditor({ fields, onChange, disabled }: {
	fields: HtmlTemplateField[]; onChange: (fields: HtmlTemplateField[]) => void; disabled: boolean;
}) {
	const update = (index: number, change: Partial<HtmlTemplateField>) =>
		onChange(fields.map((field, at) => (at === index ? { ...field, ...change } : field)));
	return <div className="report-fields">
		{fields.map((field, index) => {
			// A row just added is not wrong yet: it says what it needs instead of an error.
			const fresh = !field.name && !field.label;
			const fault = fresh ? null : fieldRowError(field, index, fields);
			return <div key={index} className="report-fields__row">
				<div>
					<label className="report-fields__label">{tx("字段名", "Field name")}</label>
					<Input aria-label={tx("字段名", "Field name")} placeholder="client" value={field.name} maxLength={40} disabled={disabled} spellCheck={false} status={fault && !FIELD_NAME_PATTERN.test(field.name) ? "error" : undefined} onChange={(event) => update(index, { name: event.target.value })} />
				</div>
				<div>
					<label className="report-fields__label">{tx("显示名", "Label")}</label>
					<Input aria-label={tx("显示名", "Label")} placeholder={tx("委托方", "Client")} value={field.label} maxLength={60} disabled={disabled} status={fault && !field.label.trim() ? "error" : undefined} onChange={(event) => update(index, { label: event.target.value })} />
				</div>
				<div>
					<label className="report-fields__label">{tx("来源", "Source")}</label>
					<Select aria-label={tx("来源", "Source")} value={field.source} disabled={disabled} options={[{ value: "agent", label: tx("Agent 上报", "Reported by agent") }, { value: "operator", label: tx("操作员填写", "Filled by operator") }]} onChange={(source: HtmlTemplateField["source"]) => update(index, { source, ...(source === "operator" ? { required: false } : {}) })} />
				</div>
				<div>
					<label className="report-fields__label">{tx("格式", "Format")}</label>
					<Select aria-label={tx("格式", "Format")} value={field.format} disabled={disabled} options={[{ value: "text", label: tx("纯文本", "Text") }, { value: "markdown", label: "Markdown" }]} onChange={(format: HtmlTemplateField["format"]) => update(index, { format })} />
				</div>
				<div className="report-fields__wide">
					<label className="report-fields__label">{tx("填写说明", "Description")}</label>
					<Input aria-label={tx("填写说明", "Description")} placeholder={tx("写什么，例如：委托本次工作的单位名称", "What belongs here, e.g. the commissioning organization")} value={field.description} maxLength={500} disabled={disabled} onChange={(event) => update(index, { description: event.target.value })} />
				</div>
				<div className="report-fields__actions">
					<Checkbox checked={field.required} disabled={disabled || field.source !== "agent"} onChange={(event) => update(index, { required: event.target.checked })}>{tx("必填", "Required")}</Checkbox>
					<Button type="text" size="small" danger icon={<DeleteOutlined />} aria-label={tx("删除字段", "Remove field")} disabled={disabled} onClick={() => onChange(fields.filter((_, at) => at !== index))} />
				</div>
				{fresh ? <Typography.Text type="secondary" className="report-fields__error">{tx("新字段：先填字段名和显示名，预览里才会用到它。", "New field: give it a name and a label before the preview can use it.")}</Typography.Text> : null}
				{fault ? <Typography.Text type="danger" className="report-fields__error">{fault}</Typography.Text> : null}
			</div>;
		})}
		<Button size="small" icon={<PlusOutlined />} disabled={disabled || fields.length >= HTML_TEMPLATE_MAX_FIELDS} onClick={() => onChange([...fields, { ...newField }])}>{tx("添加字段", "Add field")}</Button>
	</div>;
}

export function HtmlTemplateEditor({ draft, onChange, disabled }: {
	draft: HtmlTemplateDraft; onChange: (draft: HtmlTemplateDraft) => void; disabled: boolean;
}) {
	const deferred = useDeferredValue(draft);
	const error = useMemo(() => htmlPreviewError(deferred), [deferred]);
	// A chapter the table declares has to reach the page: until the HTML places it, the row below says so.
	const unplaced = useMemo(() => {
		const placed = placedSectionNames(deferred.html);
		return previewSections(deferred.sections).filter((section) => !placed.has(section.name)).map((section) => section.name);
	}, [deferred.html, deferred.sections]);
	const preview = useMemo(() => {
		if (error) return null;
		const fields = previewFields(deferred.fields);
		const sections = previewSections(deferred.sections).filter((section) => placedSectionNames(deferred.html).has(section.name));
		// A field the page draws as a chart is previewed as the table it will hold.
		const charts = new Set(
			parseHtmlPlaceholders(deferred.html).flatMap((item) => (item.kind === "chart" ? [item.name] : [])),
		);
		const sampleValue = (field: HtmlTemplateField): string =>
			charts.has(field.name) ? CHART_SAMPLE : field.format === "markdown" ? `**${field.label}**` : `${field.label}示例`;
		return renderHtmlReport({
			title: tx("示例报告", "Sample report"),
			projectName: tx("示例项目", "Sample project"),
			createdAt: new Date().toISOString(),
			markdown: sampleReport(sections, foldedSectionNames(deferred.html)),
			template: { id: "draft", name: deferred.name, revision: "", html: deferred.html, sections, fields },
			fields: Object.fromEntries(fields.map((field) => [field.name, sampleValue(field)])),
		});
	}, [deferred, error]);
	const set = (change: Partial<HtmlTemplateDraft>) => onChange({ ...draft, ...change });
	return <div className="report-editor">
		<section className="report-editor__pane" aria-label={tx("编辑 HTML 模板", "Edit HTML template")}>
			<div className="report-editor__head"><Typography.Text strong>{tx("HTML、章节与字段", "HTML, chapters and fields")}</Typography.Text></div>
			<div className="report-editor__fields report-editor__fields--scroll">
				<label htmlFor="html-template-name">{tx("模板名称", "Template name")}</label>
				<Input id="html-template-name" value={draft.name} maxLength={120} disabled={disabled} onChange={(event) => set({ name: event.target.value })} />
				<Typography.Text className="report-editor__label">{tx("章节", "Chapters")}</Typography.Text>
				<Typography.Text type="secondary" className="report-editor__hint">{tx("章节决定报告分几章：Agent 必须为每个章节写一个同名的二级标题，缺了会被拒绝；控制台用 {{section:章节名}} 把它放到页面上；想让章里的三级标题默认收起、点开再看（比如一条漏洞一项），改用 {{details:章节名}}。不设章节的模板用 {{body}} 放整篇正文。", "Chapters are what the report is made of: the agent must write a second-level heading of that name for each, and a report without one is refused. The console places each with {{section:name}}, or with {{details:name}} to fold the third-level subsections under it into items the reader opens. A template with no chapters places the whole report with {{body}}.")}</Typography.Text>
				<SectionsEditor sections={draft.sections} disabled={disabled} onChange={(sections) => set({ sections })} />
				{unplaced.length > 0 ? <Typography.Text type="warning" className="report-editor__hint">{tx(`还没放进 HTML：${unplaced.join("、")}。每个章节用 {{section:章节名}} 或 {{details:章节名}} 放置，保存前要放好。`, `Not placed in the HTML yet: ${unplaced.join(", ")}. Place each with {{section:name}} or {{details:name}} before saving.`)}</Typography.Text> : null}
				<Typography.Text className="report-editor__label">{tx("字段", "Fields")}</Typography.Text>
				<Typography.Text type="secondary" className="report-editor__hint">{tx("Agent 上报的字段由 Agent 在提交报告时填写，必填的缺了会被拒绝；操作员填写的在报告中心补全。字段名用于占位符 {{field:字段名}}。格式为 Markdown 的字段如果是一张两列表格（名称、数量），可以用 {{pie:字段名}} 画成饼图、{{bars:字段名}} 画成条形图。", "Fields the agent reports are filled in when it submits the report, and a missing required one is refused; the operator's are filled in in the report center. The name is what {{field:name}} places. A Markdown field that holds a two-column table (name, count) can be drawn as a ring with {{pie:name}} or as bars with {{bars:name}}.")}</Typography.Text>
				<FieldsEditor fields={draft.fields} disabled={disabled} onChange={(fields) => set({ fields })} />
				<label htmlFor="html-template-html">{tx("HTML 正文", "HTML")}</label>
				<Input.TextArea id="html-template-html" className="report-editor__input report-editor__input--html" value={draft.html} disabled={disabled} spellCheck={false} placeholder={tx("<!doctype html>…{{title}}…{{toc}}…{{body}}…", "<!doctype html>…{{title}}…{{toc}}…{{body}}…")} onChange={(event) => set({ html: event.target.value })} />
				<Typography.Text type="secondary" className="report-editor__hint">{HTML_PLACEHOLDER_HELP}。{tx("最多 256 KB；不能包含脚本、事件属性、iframe 或外链样式表。", "Up to 256 KB; no scripts, event attributes, iframes or external stylesheets.")}</Typography.Text>
			</div>
		</section>
		<section className="report-editor__pane" aria-label={tx("模板样例预览", "Sample preview")}>
			<div className="report-editor__head"><Typography.Text strong>{tx("样例预览", "Sample preview")}</Typography.Text><Typography.Text type="secondary">{tx("用一份示例报告填充", "Filled with a sample report")}</Typography.Text></div>
			{error ? <Alert className="report-editor__error" type="error" showIcon title={error} /> : null}
			<div className="report-editor__preview report-editor__preview--flush">
				{preview ? <HtmlReportFrame html={preview.html} title={tx("HTML 模板样例", "HTML template sample")} warnings={preview.warnings} /> : null}
			</div>
		</section>
	</div>;
}
