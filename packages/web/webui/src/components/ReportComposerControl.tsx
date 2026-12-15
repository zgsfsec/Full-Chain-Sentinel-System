import { DownOutlined, FileTextOutlined } from "@ant-design/icons";
import { Button, Popover, Space, Typography } from "antd";
import { useState } from "react";
import { getLanguage } from "../i18n.ts";
import {
	type ReportTemplateChoice,
	ReportTemplatePicker,
	type ReportTemplateRef,
	reportKindLabel,
	reportKindOf,
} from "./ReportTemplateSelect.tsx";
import "./ReportComposerControl.css";

const tx = (zh: string, en: string) => (getLanguage() === "en" ? en : zh);

export function ReportComposerControl({
	projectId,
	enabled,
	readOnly,
	streaming,
	blocked,
	template,
	onChange,
}: {
	projectId: string | null;
	enabled: boolean;
	readOnly: boolean;
	streaming: boolean;
	blocked: boolean;
	/** The template this conversation froze, which says what kind of report it writes; null while none is chosen. */
	template?: ReportTemplateRef | null;
	/**
	 * Turning reports on takes a template, and none is chosen by default:
	 * `templateId` names one, of either kind. While reports are on it replaces the frozen one.
	 */
	onChange: (enabled: boolean, templateId?: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const kind = reportKindOf(template);
	const templateName = template?.name ?? tx("尚未选择模板", "no template chosen");
	const title = !projectId
		? tx("请先选择项目", "Select a project first")
		: readOnly
			? tx(
					"工程成员的会话不单独提交报告，结论由协调者汇总进工程总报告",
					"Member conversations write no report; the coordinator folds their conclusions into the engagement's final report",
				)
			: !enabled
				? tx(
						"选择报告类型和模板，启用当前对话的报告提交",
						"Choose the report type and template to enable reports for this conversation",
					)
				: kind
					? tx(
							`已启用报告 · ${reportKindLabel(kind)} · ${templateName}；点击关闭`,
							`Reports enabled · ${reportKindLabel(kind)} · ${templateName}. Click to disable.`,
						)
					: // A conversation from before templates were required: reports are on, but nothing can be submitted yet.
						tx(
							"已启用报告，但尚未选择报告类型和模板，选择后才能提交；点右侧按钮选择",
							"Reports are enabled, but no report type and template is chosen, so nothing can be submitted. Pick one with the button beside.",
						);
	const locked = streaming || blocked;
	const frozen: ReportTemplateChoice | undefined = template && kind ? { kind, templateId: template.id } : undefined;
	// Naming a template is what turns reports on, and what replaces the template while they are on.
	const pick = (next: ReportTemplateChoice | undefined) => {
		if (!next) return;
		onChange(true, next.templateId);
		setOpen(false);
	};
	const hint = !enabled
		? tx(
				"先选报告类型，再选该类型的模板；选定后报告提交随即启用。",
				"Pick the report type, then a template of that type; reports turn on with it.",
			)
		: kind
			? tx(
					`报告按所选模板撰写（${reportKindLabel(kind)}）。可以在这里更换。`,
					`Reports follow the chosen template (${reportKindLabel(kind)}). Change it here.`,
				)
			: tx(
					"这份对话启用了报告，但还没有选择报告类型和模板；选择后才能提交报告。",
					"Reports are on for this conversation, but no report type and template is chosen. Pick one before a report can be submitted.",
				);
	return (
		<Space.Compact className={`report-composer-control${enabled ? " is-enabled" : ""}`}>
			<Button
				size="small"
				icon={<FileTextOutlined />}
				aria-pressed={enabled}
				disabled={!projectId || readOnly}
				title={title}
				onClick={() => {
					if (enabled) {
						setOpen(false);
						onChange(false);
					} else setOpen(true);
				}}
			>
				{tx("报告中心", "Reports")}
				{enabled ? <span className="report-composer-control__status" aria-hidden="true" /> : null}
			</Button>
			{!readOnly && projectId ? (
				<Popover
					trigger="click"
					placement="topRight"
					open={open}
					onOpenChange={setOpen}
					content={
						<div className="report-composer-settings">
							<div className="report-composer-settings__heading">
								<Typography.Text strong>{tx("报告类型与模板", "Report type and template")}</Typography.Text>
								<Typography.Text type="secondary">
									{tx("决定报告是什么、写什么", "What the report is and says")}
								</Typography.Text>
							</div>
							<ReportTemplatePicker value={frozen} disabled={locked} onChange={pick} />
							<Typography.Text type="secondary" className="report-composer-settings__hint">
								{streaming
									? tx(
											"会话运行中，结束后才能选择或更换模板。",
											"The conversation is running; choose or change the template after it ends.",
										)
									: hint}
							</Typography.Text>
						</div>
					}
				>
					<Button
						size="small"
						className="report-composer-control__settings"
						icon={<DownOutlined />}
						aria-label={tx("报告类型与模板设置", "Report type and template settings")}
						aria-expanded={open}
						title={tx(`报告模板：${templateName}`, `Report template: ${templateName}`)}
					/>
				</Popover>
			) : null}
		</Space.Compact>
	);
}
