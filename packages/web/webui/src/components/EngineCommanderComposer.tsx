import { CloseOutlined, LoadingOutlined, PaperClipOutlined } from "@ant-design/icons";
import type { UploadFile } from "antd";
import { Button, Input, Tooltip, Typography } from "antd";
import { useState } from "react";
import { getLanguage, t } from "../i18n.ts";
import type { SentinelEngine, SentinelProjectInfo } from "../types.ts";
import { attachmentManifest, MAX_UPLOAD_BYTES, staleUploads, type UploadedFile } from "../uploads.ts";
import { EngineTargetFiles } from "./EngineTargetFiles.tsx";

/** File paths travel in the steering message and persist in the commander log. */
export function CommanderComposer({
	status,
	project,
	onSubmit,
}: {
	status: SentinelEngine["status"];
	project: SentinelProjectInfo | null;
	onSubmit(text: string): void;
}) {
	const [draft, setDraft] = useState("");
	const [files, setFiles] = useState<UploadFile<UploadedFile>[]>([]);
	const canChat = status === "running" || status === "completed";
	const canAttach = canChat && project !== null;
	const attachments = files.flatMap((file) => (file.status === "done" && file.response ? [file.response] : []));
	const blocked =
		files.some((file) => file.status !== "done" || !file.response) ||
		staleUploads(attachments, project?.id ?? null).length > 0 ||
		(files.length > 0 && !canAttach);
	const canSend = canChat && !blocked && (draft.trim() !== "" || attachments.length > 0);
	const sendDraft = (): void => {
		if (!canSend) return;
		onSubmit(
			[
				draft.trim(),
				attachments.length > 0
					? getLanguage() === "en"
						? "You cannot read attachments yourself: publish an attachment-analysis assignment to an executor with swarm_assign, put the member-readable path /work/uploads/<file name> into its objective, and ask for a content summary and follow-up leads."
						: "你无法直接读取附件：请用 swarm_assign 给执行者发布附件分析分工，把成员可读的路径 /work/uploads/<文件名> 写进分工目标，并要求返回内容摘要与后续线索。"
					: "",
				attachmentManifest(attachments),
			]
				.filter(Boolean)
				.join("\n\n"),
		);
		setDraft("");
		setFiles([]);
	};
	const attachHint = !canChat
		? getLanguage() === "en"
			? "Resume the engagement before attaching files."
			: "请继续工程后上传附件。"
		: !project
			? t("请先选择项目")
			: getLanguage() === "en"
				? `Files are stored in the project work directory; the coordinator puts the member-readable path /work/uploads/<file name> into an assignment. Up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB each.`
				: `附件存入项目工作目录，协调者会把成员可读的路径 /work/uploads/<文件名> 写进分工；单文件不超过 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB。`;

	return (
		<div className="engine-commander__composer">
			{files.length > 0 ? (
				<ul className="engine-commander__attachments" aria-label={getLanguage() === "en" ? "Attachments" : "附件"}>
					{files.map((file) => (
						<li key={file.uid} className={file.status === "error" ? "is-error" : ""}>
							{file.status === "uploading" ? <LoadingOutlined /> : <PaperClipOutlined />}
							<span className="engine-commander__filename" title={file.name}>
								{file.name}
							</span>
							<span
								className="engine-commander__upload-state"
								title={file.status === "error" && file.error instanceof Error ? file.error.message : undefined}
							>
								{file.status === "uploading"
									? `${Math.round(file.percent ?? 0)}%`
									: file.status === "error"
										? t("上传失败")
										: t("已上传")}
							</span>
							<Button
								size="small"
								type="text"
								icon={<CloseOutlined />}
								aria-label={getLanguage() === "en" ? `Remove ${file.name}` : `移除 ${file.name}`}
								onClick={() => setFiles((previous) => previous.filter((item) => item.uid !== file.uid))}
							/>
						</li>
					))}
				</ul>
			) : null}
			{/* One bar, so the workspace keeps its height for the board: the text grows inside it. */}
			<div className="engine-commander__bar">
				<Tooltip title={attachHint}>
					<div className="engine-commander__attach">
						<EngineTargetFiles compact project={project} files={files} onChange={setFiles} disabled={!canAttach} />
					</div>
				</Tooltip>
				<Input.TextArea
					autoSize={{ minRows: 1, maxRows: 6 }}
					variant="borderless"
					aria-label={t("给协调者的指令")}
					value={draft}
					disabled={!canChat}
					placeholder={
						status === "running"
							? t("向协调者补充目标或调整方向…")
							: status === "completed"
								? getLanguage() === "en"
									? "Ask about the report or request more work…"
									: "追问报告细节，或告诉协调者继续做什么…"
								: t("工程未运行，暂时不能对话")
					}
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={(event) => {
						if (
							event.key === "Enter" &&
							!event.shiftKey &&
							!event.nativeEvent.isComposing &&
							event.keyCode !== 229
						) {
							event.preventDefault();
							sendDraft();
						}
					}}
				/>
				<Button size="small" type="primary" disabled={!canSend} onClick={sendDraft}>
					{t("发送")}
				</Button>
			</div>
			<Typography.Text type="secondary" className="engine-commander__hint">
				{t("Enter 发送 · Shift+Enter 换行")}
			</Typography.Text>
			{files.some((file) => file.status === "error") ? (
				<div className="engine-commander__upload-hint" role="alert">
					{getLanguage() === "en"
						? "Remove failed files and upload them again before sending."
						: "请移除上传失败的附件并重新上传后再发送。"}
				</div>
			) : null}
			{files.length > 0 && !canAttach ? (
				<div className="engine-commander__upload-hint" role="status">
					{getLanguage() === "en"
						? "Resume the engagement and select its project to send attachments."
						: "请继续工程并选择所属项目后发送附件。"}
				</div>
			) : null}
		</div>
	);
}
