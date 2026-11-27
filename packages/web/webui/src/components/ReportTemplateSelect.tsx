import { Alert, Button, Select, Space } from "antd";
import { useEffect, useState } from "react";
import type { ReportTemplateList, ReportTemplateSummary } from "../../../src/report-types.ts";
import { getLanguage } from "../i18n.ts";
import { reportTemplateRequest } from "../report-template-api.ts";

const tx = (zh: string, en: string) => getLanguage() === "en" ? en : zh;

export function ReportTemplateSelect({ projectId, value, onChange, disabled = false, inherit, snapshot, refreshToken = 0 }: {
	projectId: string;
	/** The selected template's id; undefined follows the default that `inherit` names. */
	value: string | undefined;
	onChange: (id: string | undefined) => void;
	disabled?: boolean;
	/**
	 * Offer a first entry that follows a default instead of a fixed template:
	 * `project` follows the project default and then the global default (a new
	 * engine); `global` follows the global default (the project default itself,
	 * where following it is how a project gives up its own).
	 */
	inherit?: "project" | "global";
	/** The copy frozen on a conversation or engine, kept selectable after the template is edited or deleted. */
	snapshot?: Pick<ReportTemplateSummary, "id" | "name" | "revision"> | null;
	refreshToken?: number;
}) {
	const [data, setData] = useState<ReportTemplateList | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [retry, setRetry] = useState(0);
	useEffect(() => {
		const controller = new AbortController();
		void reportTemplateRequest<ReportTemplateList>(`?projectId=${encodeURIComponent(projectId)}`, { signal: controller.signal })
			.then((next) => { if (!controller.signal.aborted) { setData(next); setError(null); } })
			.catch((failure: unknown) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure)); });
		return () => controller.abort();
	}, [projectId, refreshToken, retry]);
	const items = data?.items ?? [];
	const nameOf = (id: string | null | undefined) => items.find((item) => item.id === id)?.name;
	const globalDefault = tx(`全局默认：${nameOf(data?.globalDefaultId)}`, `Global default: ${nameOf(data?.globalDefaultId)}`);
	const inheritLabel = inherit === "global" || !data?.defaultTemplateId
		? globalDefault
		: tx(`项目默认：${nameOf(data.defaultTemplateId)}`, `Project default: ${nameOf(data.defaultTemplateId)}`);
	const options = [
		...(inherit ? [{ value: "inherit", label: inheritLabel }] : []),
		...(snapshot && value === snapshot.id ? [{ value: snapshot.id, label: tx(`${snapshot.name}（当前快照）`, `${snapshot.name} (saved copy)`) }] : []),
		...items.filter((item) => item.id !== snapshot?.id || value !== snapshot.id).map((item) => ({ value: item.id, label: item.name })),
	];
	return <Space orientation="vertical" size={4} style={{ maxWidth: "100%" }}>
		<Select aria-label={tx("报告模板", "Report template")} style={{ width: 280, maxWidth: "100%" }} value={inherit && value === undefined ? "inherit" : value}
			placeholder={tx("选择模板", "Select a template")} disabled={disabled || !data} loading={!data && !error} options={options} showSearch={{ optionFilterProp: "label" }}
			onOpenChange={(open) => { if (open) setRetry((current) => current + 1); }}
			onChange={(id: string) => onChange(id === "inherit" ? undefined : id)} />
		{error ? <Alert type="error" title={error} action={<Button size="small" onClick={() => setRetry((current) => current + 1)}>{tx("重试", "Retry")}</Button>} /> : null}
	</Space>;
}
