import { Alert, Button, Segmented, Select, Space } from "antd";
import { useEffect, useState } from "react";
import type {
	AnyReportTemplateSnapshot,
	ReportTemplateKind,
	ReportTemplateList,
	ReportTemplateSummary,
} from "../../../src/report-types.ts";
import { getLanguage } from "../i18n.ts";
import { htmlReportTemplateRequest, reportTemplateRequest } from "../report-template-api.ts";

const tx = (zh: string, en: string) => getLanguage() === "en" ? en : zh;

/**
 * A template as a conversation or an engine froze it: the frozen copy itself, or
 * what the snapshot shows of it, which says which kind it is.
 */
export type ReportTemplateRef =
	| AnyReportTemplateSnapshot
	| (Pick<ReportTemplateSummary, "id" | "name" | "revision"> & { kind?: ReportTemplateKind });

/** What a conversation or an engine writes its report against: the kind of report, and one template of that kind. */
export interface ReportTemplateChoice {
	kind: ReportTemplateKind;
	templateId: string;
}

/** The kind of a frozen template: an HTML one carries its page, a Markdown one its text. A view says which it is. */
export function reportKindOf(template: ReportTemplateRef | null | undefined): ReportTemplateKind | null {
	if (!template) return null;
	// A view says which kind it is; a frozen copy says it by its shape.
	if ("kind" in template && template.kind) return template.kind;
	return "html" in template ? "html" : "markdown";
}

export function reportKindLabel(kind: ReportTemplateKind): string {
	return kind === "html" ? tx("HTML 报告", "HTML report") : tx("Markdown 报告", "Markdown report");
}

/**
 * The templates of one kind. Nothing is selected by default and nothing follows a
 * project setting: a report's template is the one that was named for it.
 */
export function ReportTemplateSelect({ kind, value, onChange, disabled = false, snapshot, refreshToken = 0 }: {
	kind: ReportTemplateKind;
	/** The selected template's id; undefined until one is chosen. */
	value: string | undefined;
	onChange: (id: string | undefined) => void;
	disabled?: boolean;
	/** The copy frozen on a conversation or an engine, kept selectable after the template is edited or deleted. */
	snapshot?: ReportTemplateRef | null;
	refreshToken?: number;
}) {
	const [data, setData] = useState<ReportTemplateList | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [retry, setRetry] = useState(0);
	useEffect(() => {
		const controller = new AbortController();
		const request = kind === "html" ? htmlReportTemplateRequest : reportTemplateRequest;
		void request<ReportTemplateList>("", { signal: controller.signal })
			.then((next) => { if (!controller.signal.aborted) { setData(next); setError(null); } })
			.catch((failure: unknown) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure)); });
		return () => controller.abort();
	}, [kind, refreshToken, retry]);
	const items = data?.items ?? [];
	// The frozen copy goes by the name it was frozen under, where the template's own name may have moved on.
	const frozen = snapshot && value === snapshot.id ? snapshot : null;
	const options = [
		...(frozen ? [{ value: frozen.id, label: tx(`${frozen.name}（当前快照）`, `${frozen.name} (saved copy)`) }] : []),
		...items.filter((item) => item.id !== frozen?.id).map((item) => ({ value: item.id, label: item.name })),
	];
	const label = kind === "html" ? tx("HTML 模板", "HTML template") : tx("Markdown 模板", "Markdown template");
	return <Space orientation="vertical" size={4} style={{ width: "100%", maxWidth: "100%" }}>
		<Select aria-label={label} style={{ width: "100%" }} value={value} placeholder={tx("选择模板", "Select a template")}
			disabled={disabled || !data} loading={!data && !error} options={options} showSearch={{ optionFilterProp: "label" }}
			onOpenChange={(open) => { if (open) setRetry((current) => current + 1); }}
			onChange={(id: string) => onChange(id)} />
		{error ? <Alert type="error" title={error} action={<Button size="small" onClick={() => setRetry((current) => current + 1)}>{tx("重试", "Retry")}</Button>} /> : null}
	</Space>;
}

/**
 * A report is one kind of document, so its type and its template are chosen
 * together: the kind first, which narrows the list to templates of that kind.
 */
export function ReportTemplatePicker({ value, onChange, disabled = false, snapshot, refreshToken = 0 }: {
	value: ReportTemplateChoice | undefined;
	/** The choice once a template is named; undefined when the kind changes and nothing of that kind is named yet. */
	onChange: (next: ReportTemplateChoice | undefined) => void;
	disabled?: boolean;
	/** The template already frozen where this picks for, shown as chosen. */
	snapshot?: ReportTemplateRef | null;
	refreshToken?: number;
}) {
	const [picked, setPicked] = useState<ReportTemplateKind | undefined>(undefined);
	const frozenKind = reportKindOf(snapshot);
	// A kind clicked here outranks what is already chosen: the other list is what was asked for.
	const kind = picked ?? value?.kind ?? frozenKind;
	const switchKind = (next: ReportTemplateKind): void => {
		setPicked(next);
		if (next !== value?.kind) onChange(undefined);
	};
	return <Space orientation="vertical" size={8} style={{ width: "100%", maxWidth: "100%" }}>
		<Segmented block value={kind} disabled={disabled} aria-label={tx("报告类型", "Report type")} onChange={(next) => switchKind(next as ReportTemplateKind)}
			options={[{ value: "markdown", label: reportKindLabel("markdown") }, { value: "html", label: reportKindLabel("html") }]} />
		{kind ? <ReportTemplateSelect key={kind} kind={kind} value={value?.kind === kind ? value.templateId : undefined}
			snapshot={frozenKind === kind ? snapshot : null} disabled={disabled} refreshToken={refreshToken}
			onChange={(id) => { if (id !== undefined) onChange({ kind, templateId: id }); }} /> : null}
	</Space>;
}
