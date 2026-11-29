import { CopyOutlined, DeleteOutlined, PlusOutlined, ReloadOutlined, SaveOutlined } from "@ant-design/icons";
import { Alert, App, Button, Empty, Flex, Input, Space, Table, Tag, Typography } from "antd";
import { useDeferredValue, useEffect, useState } from "react";
import Markdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { HTML_TEMPLATE_STARTER } from "../../../src/report-html-template.ts";
import type {
	HtmlReportTemplate,
	ReportTemplate,
	ReportTemplateKind,
	ReportTemplateList,
	ReportTemplateSummary,
} from "../../../src/report-types.ts";
import { getLanguage } from "../i18n.ts";
import { htmlReportTemplateRequest, reportTemplateRequest } from "../report-template-api.ts";
import { HtmlTemplateEditor, htmlTemplateError, type HtmlTemplateDraft } from "./HtmlTemplateEditor.tsx";

const tx = (zh: string, en: string) => getLanguage() === "en" ? en : zh;
type Template = ReportTemplate | HtmlReportTemplate;
interface MarkdownDraft { kind: "markdown"; name: string; markdown: string; id?: string; revision?: string }
type HtmlDraft = HtmlTemplateDraft;
type Draft = MarkdownDraft | HtmlDraft;
interface Editor { original: Template | null; draft: Draft }

const isHtml = (draft: Draft): draft is HtmlDraft => draft.kind === "html";
const draftKey = (kind: ReportTemplateKind, id?: string) =>
	`sentinel-report-${kind === "html" ? "html-" : ""}template-draft:${id ?? "new"}`;
/** Everything of a draft but its id and revision: what is saved, and what makes it differ from the saved template. */
const bodyOf = (draft: Draft) =>
	JSON.stringify(isHtml(draft) ? [draft.name, draft.html, draft.sections, draft.fields] : [draft.name, draft.markdown]);
const canSave = (draft: Draft) =>
	isHtml(draft) ? draft.html.trim() !== "" && htmlTemplateError(draft) === null : draft.markdown.trim() !== "";

/** The draft a template opens as: itself, a copy of it, or a new one. A new HTML template starts from a working skeleton. */
function draftOf(kind: ReportTemplateKind, template: Template | null, copy = false): Draft {
	if (!template)
		return kind === "html"
			? { kind, name: "", html: HTML_TEMPLATE_STARTER, sections: [], fields: [] }
			: { kind, name: "", markdown: "" };
	const name = copy ? `${template.name.slice(0, 110)} ${tx("副本", "copy")}` : template.name;
	const identity = copy ? {} : { id: template.id, revision: template.revision };
	return template.kind === "html"
		? {
				kind: "html",
				name,
				html: template.html,
				sections: template.sections.map((section) => ({ ...section })),
				fields: template.fields.map((field) => ({ ...field })),
				...identity,
			}
		: { kind: "markdown", name, markdown: template.markdown, ...identity };
}

/** An unsaved draft left in browser storage, when it is for this template and this kind; else undefined. */
function savedDraft(kind: ReportTemplateKind, id?: string): Draft | undefined {
	try {
		const saved = JSON.parse(sessionStorage.getItem(draftKey(kind, id)) ?? "null") as Record<string, unknown> | null;
		if (!saved || typeof saved.name !== "string" || (id && typeof saved.revision !== "string")) return undefined;
		const identity = { id, ...(typeof saved.revision === "string" ? { revision: saved.revision } : {}) };
		if (kind === "html")
			return typeof saved.html === "string" && Array.isArray(saved.fields)
				? {
						kind: "html",
						name: saved.name,
						html: saved.html,
						// A draft from before templates had chapters has no chapter table: it declares none.
						sections: Array.isArray(saved.sections) ? (saved.sections as HtmlReportTemplate["sections"]) : [],
						fields: saved.fields as HtmlReportTemplate["fields"],
						...identity,
					}
				: undefined;
		return typeof saved.markdown === "string"
			? { kind: "markdown", name: saved.name, markdown: saved.markdown, ...identity }
			: undefined;
	} catch {
		return undefined; // Invalid drafts do not prevent opening a template.
	}
}

function MarkdownTemplateEditor({ draft, onChange, disabled }: {
	draft: MarkdownDraft; onChange: (draft: Draft) => void; disabled: boolean;
}) {
	const markdown = useDeferredValue(draft.markdown);
	return <div className="report-editor">
		<section className="report-editor__pane" aria-label={tx("编辑模板", "Edit template")}>
			<div className="report-editor__head"><Typography.Text strong>Markdown</Typography.Text></div>
			<div className="report-editor__fields">
				<label htmlFor="template-name">{tx("模板名称", "Template name")}</label><Input id="template-name" value={draft.name} maxLength={120} disabled={disabled} onChange={(event) => onChange({ ...draft, name: event.target.value })} />
				<label htmlFor="template-markdown">{tx("模板正文", "Template body")}</label><Input.TextArea id="template-markdown" className="report-editor__input" value={draft.markdown} disabled={disabled} spellCheck={false} placeholder={tx("写入报告章节、固定文字和填写说明。", "Write report sections, fixed text and writing instructions.")} onChange={(event) => onChange({ ...draft, markdown: event.target.value })} />
				<Typography.Text type="secondary" className="report-editor__hint">{tx("最多 64 KB。Agent 保留章节顺序，根据实际证据填写；HTML 注释可用作填写说明。", "Up to 64 KB. The agent preserves section order and uses actual evidence. HTML comments can contain writing instructions.")}</Typography.Text>
			</div>
		</section>
		<section className="report-editor__pane" aria-label={tx("模板实时预览", "Live template preview")}>
			<div className="report-editor__head"><Typography.Text strong>{tx("实时预览", "Live preview")}</Typography.Text><Typography.Text type="secondary">{tx("正文结构预览", "Document structure")}</Typography.Text></div>
			<div className="report-editor__preview report-markdown"><Markdown remarkPlugins={[remarkGfm]} skipHtml urlTransform={(url, key) => key === "src" ? "" : defaultUrlTransform(url)} components={{ img: () => <span className="report-image-missing">{tx("图片在生成报告时提供", "Images are supplied when generating the report")}</span> }}>{markdown}</Markdown></div>
		</section>
	</div>;
}

/**
 * One kind of template, listed and edited apart from the other. A Markdown
 * template says what a Markdown report contains; an HTML template says what an
 * HTML report contains and how it looks. Neither is a default: a conversation or
 * an engine names the one its report is written against.
 */
export function ReportTemplatesPanel({ kind, refreshToken = 0 }: {
	kind: ReportTemplateKind; refreshToken?: number;
}) {
	const { modal, message } = App.useApp();
	const html = kind === "html";
	const request = html ? htmlReportTemplateRequest : reportTemplateRequest;
	const [data, setData] = useState<ReportTemplateList | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [revision, setRevision] = useState(0);
	const [editor, setEditor] = useState<Editor | null>(null);
	const [busy, setBusy] = useState(false);
	const [search, setSearch] = useState("");
	const [loading, setLoading] = useState(true);
	const dirty = !!editor && bodyOf(editor.draft) !== bodyOf(draftOf(kind, editor.original));
	useEffect(() => {
		const controller = new AbortController();
		setLoading(true);
		void request<ReportTemplateList>("", { signal: controller.signal })
			.then((next) => { if (!controller.signal.aborted) { setData(next); setError(null); } })
			.catch((failure: unknown) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure)); })
			.finally(() => { if (!controller.signal.aborted) setLoading(false); });
		return () => controller.abort();
	}, [revision, refreshToken, kind]);
	useEffect(() => {
		if (!editor) return;
		try {
			if (dirty) sessionStorage.setItem(draftKey(kind, editor.draft.id), JSON.stringify(editor.draft));
			else sessionStorage.removeItem(draftKey(kind, editor.draft.id));
		} catch { /* Editing remains available without browser storage. */ }
	}, [editor, dirty, kind]);
	useEffect(() => {
		if (!dirty) return;
		const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [dirty]);

	const open = async (id?: string, copy = false) => {
		setBusy(true);
		try {
			const original = id ? await request<Template>(`/${encodeURIComponent(id)}`) : null;
			// A draft left unsaved comes back for a new template as much as for an existing one; a copy starts clean.
			const restored = copy ? undefined : savedDraft(kind, id);
			if (restored) void message.info(tx("已恢复未保存的模板草稿", "Unsaved template draft restored"));
			setEditor({ original: copy ? null : original, draft: restored ?? draftOf(kind, original, copy) });
			setError(null);
		} catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
		finally { setBusy(false); }
	};
	const leave = () => {
		const discard = () => {
			try { sessionStorage.removeItem(draftKey(kind, editor?.draft.id)); } catch { /* Storage is optional. */ }
			setEditor(null); setError(null);
		};
		if (!dirty) { discard(); return; }
		modal.confirm({ title: tx("放弃未保存的模板修改？", "Discard unsaved template changes?"), okText: tx("放弃修改", "Discard changes"), cancelText: tx("继续编辑", "Keep editing"), onOk: discard });
	};
	const save = async () => {
		if (!editor) return;
		const { draft } = editor;
		setBusy(true);
		try {
			const body = isHtml(draft)
				? { name: draft.name, html: draft.html, sections: draft.sections, fields: draft.fields }
				: { name: draft.name, markdown: draft.markdown };
			const saved = await request<Template>(draft.id ? `/${encodeURIComponent(draft.id)}` : "", {
				method: draft.id ? "PUT" : "POST", headers: { "content-type": "application/json" },
				body: JSON.stringify(draft.id ? { ...body, revision: draft.revision } : body),
			});
			try { sessionStorage.removeItem(draftKey(kind, draft.id)); } catch { /* Storage is optional. */ }
			setEditor({ original: saved, draft: draftOf(kind, saved) }); setRevision((value) => value + 1); setError(null);
			void message.success(tx("模板已保存", "Template saved"));
		} catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
		finally { setBusy(false); }
	};
	const remove = (template: ReportTemplateSummary) => modal.confirm({
		title: html ? tx("删除 HTML 模板？", "Delete HTML template?") : tx("删除报告模板？", "Delete report template?"), content: tx(`删除「${template.name}」。已选用它的对话、工程和已归档的报告各自保留当时冻结的副本。`, `Delete “${template.name}”. Conversations, engines and archived reports that chose it keep the copy they froze.`),
		okText: tx("删除", "Delete"), cancelText: tx("取消", "Cancel"), okButtonProps: { danger: true },
		onOk: async () => {
			try {
				await request(`/${encodeURIComponent(template.id)}`, { method: "DELETE", headers: { "content-type": "application/json" } });
				setRevision((value) => value + 1);
			} catch (failure) { void message.error(failure instanceof Error ? failure.message : String(failure)); throw failure; }
		},
	});
	const edit = (draft: Draft) => setEditor((current) => (current ? { ...current, draft } : current));
	return <div className="report-center">
		{error ? <Alert type="error" showIcon title={error} action={!editor ? <Button onClick={() => setRevision((value) => value + 1)}>{tx("重试", "Retry")}</Button> : undefined} /> : null}
		{editor ? <>
			<Flex justify="space-between" align="center" gap={12} wrap>
				<Button disabled={busy} onClick={leave}>{tx("返回模板列表", "Back to templates")}</Button>
				<Space><Typography.Text type="secondary">{dirty ? tx("有未保存的修改", "Unsaved changes") : tx("已保存", "Saved")}</Typography.Text><Button type="primary" icon={<SaveOutlined />} loading={busy} disabled={!dirty || !editor.draft.name.trim() || !canSave(editor.draft)} onClick={() => void save()}>{tx("保存模板", "Save template")}</Button></Space>
			</Flex>
			{isHtml(editor.draft) ? <HtmlTemplateEditor draft={editor.draft} disabled={busy} onChange={edit} /> : <MarkdownTemplateEditor draft={editor.draft} disabled={busy} onChange={edit} />}
		</> : <>
			<Flex justify="space-between" align="center" gap={12} wrap><Input.Search aria-label={tx("搜索模板", "Search templates")} placeholder={tx("搜索模板名称", "Search template names")} allowClear style={{ width: 260 }} onChange={(event) => setSearch(event.target.value)} /><Space><Button icon={<ReloadOutlined />} aria-label={tx("刷新模板", "Refresh templates")} onClick={() => setRevision((value) => value + 1)} /><Button type="primary" icon={<PlusOutlined />} disabled={busy} onClick={() => void open()}>{html ? tx("新建 HTML 模板", "New HTML template") : tx("新建模板", "New template")}</Button></Space></Flex>
			<Table<ReportTemplateSummary> rowKey="id" loading={loading || busy} dataSource={data?.items.filter((item) => item.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())) ?? []} pagination={{ pageSize: 20, showSizeChanger: false }} scroll={{ x: 600 }} locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={tx("没有名称匹配的模板。", "No template name matches.")} /> }} columns={[
				{ title: tx("模板名称", "Template name"), dataIndex: "name", render: (_, template) => <Space size={6}><Button type="link" className="report-title-button" title={template.builtin ? tx("内置模板只能查看；要改动请复制一份", "Built-in templates are read-only; copy one to change it") : undefined} onClick={() => void open(template.id, template.builtin)}>{template.name}</Button>{template.builtin ? <Tag variant="filled">{tx("内置", "Built-in")}</Tag> : null}</Space> },
				{ title: tx("更新时间", "Updated"), dataIndex: "updatedAt", width: 200, render: (at: string) => new Date(at).toLocaleString() },
				{ title: tx("操作", "Actions"), width: 180, render: (_, template) => <Space>
					{template.builtin ? null : <Button size="small" onClick={() => void open(template.id)}>{tx("编辑", "Edit")}</Button>}
					<Button size="small" icon={<CopyOutlined />} aria-label={tx("复制模板", "Copy template")} onClick={() => void open(template.id, true)} />
					{template.builtin ? null : <Button size="small" danger icon={<DeleteOutlined />} aria-label={tx("删除模板", "Delete template")} onClick={() => remove(template)} />}
				</Space> },
			]} />
		</>}
	</div>;
}
