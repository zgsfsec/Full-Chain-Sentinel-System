import { type AgentToolResult, defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { submitReport } from "./report-content.ts";
import type { AnyReportTemplateSnapshot, ReportProvenance } from "./report-types.ts";
import type { ReportStore } from "./reports.ts";

export function createReportTool(options: {
	enabled: () => boolean;
	store: ReportStore;
	provenance: () => ReportProvenance | undefined;
	workDir: string;
	container?: string;
	/** Project directory inside the container (/work/<hash>, or /work for legacy). */
	containerRoot?: string;
	/** The project runs directly on the host, so report paths are host paths. */
	local?: boolean;
	/** The template frozen on the conversation's branch; an HTML one also names the fields `fields` may hold. */
	template: () => AnyReportTemplateSnapshot | null | undefined;
}): ToolDefinition {
	const local = options.local === true;
	return defineTool({
		name: "report_submit",
		label: "Submit report",
		defaultActive: false,
		description: local
			? "Archive the completed report with local images, linked files, and the associated session/task vulnerability evidence for ZIP download. The report is written in Markdown: a whole document for a Markdown report, or the chapters and fields the template names for an HTML report, which the console lays out as a web page. Provide either markdown (relative files use the project work directory) or path (relative files use the Markdown file's directory). Use attachments for additional scripts, raw requests/responses and evidence files. This is the local executor: paths are host paths and are not restricted to the project directory. Does not terminate the task."
			: "Archive the completed report with local images, linked files, and the associated session/task vulnerability evidence for ZIP download. The report is written in Markdown: a whole document for a Markdown report, or the chapters and fields the template names for an HTML report, which the console lays out as a web page. Provide either markdown (relative files use /work) or path (relative files use the Markdown file's directory). Use attachments for additional scripts, raw requests/responses and evidence files. Accepts only project-local paths. Does not terminate the task.",
		promptSnippet: "Submit the completed task's Markdown report and images to the project's report center",
		promptGuidelines: [
			"Before ending a substantive assessment or autonomous goal, proactively submit a Markdown report with report_submit. Ordinary questions and short explanations do not need reports; do not submit a report for every intermediate round.",
			"When the system prompt lists report fields, pass them in fields by field name: fill a required one from what you actually know, and leave an optional one out rather than guess. A required field that is missing refuses the report.",
			"Report the actual scope, methods, evidence, outcomes, vulnerability hub references, limitations and recommendations. Zero confirmed findings is a valid outcome; never invent evidence or convert unfinished work into a success.",
			"Submit validated findings to the vulnerability hub first. Then submit the final report before goal_complete or the final answer. Report submission does not itself end a goal or task.",
			local
				? "Use standard Markdown image syntax for evidence images. Local files and base64 data images are archived. Download remote images to local files first; do not include external image URLs. Correct missing images and retry if submission fails."
				: "Use standard Markdown image syntax for evidence images. Local files and base64 data images are archived. Download remote images into the project first; do not include external image URLs. Correct missing images and retry if submission fails.",
			"Save raw requests and responses verbatim and include reproduction scripts as local Markdown links or attachments. Associated vulnerability hub packets, command outputs and evidence files are collected automatically. Missing attachments are listed in manifest.json; never invent missing responses.",
		],
		parameters: Type.Object({
			title: Type.String({
				minLength: 1,
				maxLength: 120,
				description: "One-line report title identifying the task and target.",
			}),
			markdown: Type.Optional(
				Type.String({
					minLength: 1,
					description: "The complete Markdown body, including standard image references. Exclusive with path.",
				}),
			),
			path: Type.Optional(
				Type.String({
					minLength: 1,
					description: local
						? "Existing Markdown file on the host, e.g. /home/operator/reports/final.md or reports/final.md relative to the project work directory. Exclusive with markdown."
						: "Existing Markdown file in this project's work directory, e.g. /work/reports/final.md. Exclusive with markdown.",
				}),
			),
			attachments: Type.Optional(
				Type.Array(Type.String({ minLength: 1 }), {
					maxItems: 256,
					description: local
						? "Additional evidence/script/request/response files to snapshot in the report ZIP. Relative paths follow the Markdown file's directory, or the project work directory when using markdown. Host paths outside the project are accepted."
						: "Additional project-local evidence/script/request/response files to snapshot in the report ZIP. Relative paths follow the Markdown file's directory, or /work when using markdown.",
				}),
			),
			fields: Type.Optional(
				Type.Record(Type.String(), Type.String(), {
					description:
						"Values for the report's fields, by field name. Only for an HTML report, and only the fields the system prompt lists; a required one that is missing refuses the report.",
				}),
			),
		}),
		async execute(
			toolCallId,
			params,
		): Promise<AgentToolResult<{ ok: boolean; id?: string; imageCount?: number; error?: string }>> {
			try {
				if (!options.enabled()) throw new Error("请先在当前对话启用报告中心");
				const provenance = options.provenance();
				if (!provenance) throw new Error("尚未选择项目，无法提交报告。");
				const report = await submitReport({
					store: options.store,
					workDir: options.workDir,
					container: options.container,
					containerRoot: options.containerRoot,
					local: options.local,
					provenance,
					key: `${provenance.sessionId ?? "session"}:${toolCallId}`,
					...params,
					template: options.template(),
				});
				return {
					content: [
						{
							type: "text",
							text: `报告已归档到报告中心：${report.title}（编号 ${report.id}，${report.imageCount} 张图片）。现在可以正常结束任务；自主目标仍需按实际结果调用 goal_complete。`,
						},
					],
					details: { ok: true, id: report.id, imageCount: report.imageCount },
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					content: [{ type: "text", text: `报告提交失败：${message}` }],
					details: { ok: false, error: message },
					isError: true,
				};
			}
		},
	});
}
