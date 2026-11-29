/**
 * The HTML template's operator fields, filled in by the operator: what the agent
 * cannot know, such as a report number or a classification.
 */

import { SaveOutlined } from "@ant-design/icons";
import { Alert, Button, Input, Typography } from "antd";
import type { HtmlTemplateField } from "../../../src/report-types.ts";
import { getLanguage } from "../i18n.ts";
import "./ReportCenterPage.css";

const tx = (zh: string, en: string) => getLanguage() === "en" ? en : zh;

export function ReportFieldsForm({ fields, values, onChange, onSave, saving, dirty, error }: {
	fields: readonly HtmlTemplateField[];
	values: Readonly<Record<string, string>>;
	onChange: (name: string, value: string) => void;
	onSave: () => void;
	saving: boolean;
	dirty: boolean;
	error: string | null;
}) {
	return <section className="report-info" aria-label={tx("报告信息", "Report information")}>
		<div className="report-info__head">
			<Typography.Text strong>{tx("报告信息", "Report information")}</Typography.Text>
			<Button type="primary" size="small" icon={<SaveOutlined />} loading={saving} disabled={!dirty} onClick={onSave}>{tx("保存报告信息", "Save")}</Button>
			<Typography.Text type="secondary">{tx("由操作员填写的字段，保存后写入 HTML 报告。Agent 上报的字段不在这里修改。", "Filled in by the operator and saved into the HTML report. Fields the agent reported are not changed here.")}</Typography.Text>
		</div>
		{error ? <Alert type="error" showIcon title={error} /> : null}
		<div className="report-info__grid">
			{fields.map((field) => <div key={field.name} className="report-info__item">
				<label htmlFor={`report-info-${field.name}`}>{field.label}</label>
				{field.description ? <Typography.Text type="secondary" className="report-info__hint">{field.description}</Typography.Text> : null}
				{field.format === "markdown"
					? <Input.TextArea id={`report-info-${field.name}`} value={values[field.name] ?? ""} autoSize={{ minRows: 2, maxRows: 8 }} onChange={(event) => onChange(field.name, event.target.value)} />
					: <Input id={`report-info-${field.name}`} value={values[field.name] ?? ""} onChange={(event) => onChange(field.name, event.target.value)} />}
			</div>)}
		</div>
	</section>;
}
