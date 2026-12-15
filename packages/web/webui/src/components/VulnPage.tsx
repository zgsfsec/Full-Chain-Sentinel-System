/**
 * The vulnerability hub.
 *
 * The agent submits findings while it works; this page is where the operator
 * reads them. It is deliberately read-mostly: a record's content comes from the
 * submission and cannot be rewritten here, because the value of the hub is that
 * it shows what was claimed and what was verified, separately. What the operator
 * changes is the review outcome — status, severity, CVSS and a note — and that
 * lands in the record's timeline.
 *
 * A retest is the one thing here that starts work: it opens a new conversation
 * that re-runs the selected records' POCs and reports what it found on their
 * timelines. The status stays the operator's to change once it is done.
 *
 * Deleting moves a record to the project's recycle bin instead of erasing it.
 * The same page lists the bin: a recycled record is read-only there, until the
 * operator puts it back or erases it for good.
 */

import {
	CodeOutlined,
	CopyOutlined,
	DeleteOutlined,
	DownloadOutlined,
	ExperimentOutlined,
	FilterOutlined,
	ReloadOutlined,
	RightOutlined,
	SearchOutlined,
	UndoOutlined,
} from "@ant-design/icons";
import { ProTable } from "@ant-design/pro-components";
import type { ProColumns } from "@ant-design/pro-components";
import {
	Alert,
	Badge,
	Button,
	Card,
	Descriptions,
	Drawer,
	Empty,
	Input,
	Modal,
	Popover,
	Select,
	Skeleton,
	Space,
	Tabs,
	Tag,
	Timeline,
	Tooltip,
	Typography,
} from "antd";
import type { DescriptionsProps } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { sourceLabelName } from "../../../src/agent-source.ts";
import { getLanguage, t } from "../i18n.ts";
import type {
	SentinelEngine,
	SentinelFilePreview,
	SentinelVulnEvidence,
	SentinelVulnerability,
	SentinelVulnFilters,
	SentinelVulnReview,
	SentinelVulnSeverity,
	SentinelVulnStats,
	SentinelVulnStatus,
	SentinelVulnSummary,
	SentinelVulnUpdate,
	SessionInfoView,
} from "../types.ts";
import { SENTINEL_VULN_SEVERITIES, SENTINEL_VULN_SEVERITY_LABELS, SENTINEL_VULN_STATUS_LABELS } from "../types.ts";
import { pocRunElapsed, pocRunDuration, type VulnPocRunView } from "../vuln-poc-runs.ts";
import { Page, Section } from "../ui/Page.tsx";
import { ResizableTitle, useResizableColumns } from "../ui/resizable-columns.tsx";
import "./vuln-detail-tabs.css";
import "./vulnerability-assets.css";
import "./vuln-poc-run.css";

const { Text } = Typography;

/** Tag colours per level; the landing page's severity column uses the same map. */
export const SEVERITY_COLORS: Record<SentinelVulnSeverity, string> = {
	critical: "red",
	high: "volcano",
	medium: "gold",
	low: "blue",
	info: "default",
};

/** The selection column's width. It is not resizable, but it counts towards the table's width. */
const SELECTION_COLUMN_WIDTH = 44;

/** The header cells carry the column edges; see ui/resizable-columns.tsx. */
const VULN_TABLE_COMPONENTS = { header: { cell: ResizableTitle } };

const STATUS_COLORS: Record<SentinelVulnStatus, string> = {
	confirmed: "green",
	false_positive: "default",
	fixed: "blue",
};

const STATUSES: readonly SentinelVulnStatus[] = ["confirmed", "false_positive", "fixed"];

/** How long a typed condition waits after the last keystroke before it asks the server for matches. */
const TEXT_FILTER_DEBOUNCE_MS = 300;

function formatVulnNumber(number: number): string {
	return String(number).padStart(4, "0");
}

function formatWhen(value: string): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	const sameYear = date.getFullYear() === new Date().getFullYear();
	const datePart = sameYear
		? `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
		: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
	return `${datePart} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Small state chip next to the severity: the reviewer's calibration status. */
export function ReviewChip({ review }: { review?: SentinelVulnReview }) {
	if (!review || review.state === "skipped") return <Tag variant="filled">{t("未评审")}</Tag>;
	if (review.state === "running") return <Tag color="processing" variant="filled">{t("评审中")}</Tag>;
	if (review.state === "queued") {
		return (
			<Tooltip title={t("评审 LLM 排队中")}>
				<Tag variant="filled">{t("排队中")}</Tag>
			</Tooltip>
		);
	}
	if (review.state === "failed") {
		return (
			<Tooltip title={t("评审失败：{error}", { error: review.error ?? "" })}>
				<Tag color="error" variant="filled">
					{t("评审失败")}
				</Tag>
			</Tooltip>
		);
	}
	if (review.verdict === "dubious") {
		return (
			<Tooltip title={t("评审存疑：{reason}", { reason: review.reason ?? "" })}>
				<Tag color="warning" variant="filled">
					{t("⚠存疑")}
				</Tag>
			</Tooltip>
		);
	}
	return (
		<Tooltip title={t("已评审（{model}）：{reason}", { model: review.model ?? "", reason: review.reason ?? "" })}>
			<Tag color="success" variant="filled">
				{t("✓评")}
			</Tag>
		</Tooltip>
	);
}

function severityClass(severity: SentinelVulnSeverity): string {
	return `vuln-sev vuln-sev-${severity}`;
}

/**
 * Whether the level on the record is still the agent's own guess.
 *
 * A record the reviewer has ruled on carries a calibrated number. One whose
 * review failed — or has not come back yet — carries what the agent claimed,
 * and the console labels it 「自评」 instead of presenting it as a verdict.
 */
function isAgentRating(review?: SentinelVulnReview): boolean {
	if (!review) return false;
	return review.verdict === undefined;
}

/** The severity bucket a CVSS base score maps to; used for the mismatch hint. */
function severityForScore(score: number): SentinelVulnSeverity {
	if (score >= 9) return "critical";
	if (score >= 7) return "high";
	if (score >= 4) return "medium";
	if (score > 0) return "low";
	return "info";
}

/** Copy button used by the packet and evidence blocks. */
export function CopyButton({ text, label = t("复制") }: { text: string; label?: string }) {
	const [copied, setCopied] = useState(false);
	return (
		<Button
			type="text"
			size="small"
			icon={<CopyOutlined />}
			onClick={() => {
				void navigator.clipboard
					.writeText(text)
					.then(() => {
						setCopied(true);
						window.setTimeout(() => setCopied(false), 1500);
					})
					.catch(() => {});
			}}
		>
			{copied ? t("已复制") : label}
		</Button>
	);
}

function vulnSource(source: string): string {
	if (source === "主代理") return t("主代理");
	if (source === "子代理") return t("子代理来源");
	if (source.startsWith("子代理 ")) return `${t("子代理来源")} ${source.slice(4)}`;
	const agent = sourceLabelName(source);
	if (agent) return t(agent.kind === "member" ? "工程成员「{name}」" : "工程任务「{name}」", { name: agent.name });
	return source;
}

/** The delete confirmation's content, exported so it can be rendered on its own. */
export function VulnDeleteBody({
	pending,
	preview,
	mode = "recycle",
}: {
	pending: string[] | null;
	preview: { count: number; evidence: number; notes: number } | null;
	/** recycle moves the records to the recycle bin; purge erases records already in it. */
	mode?: "recycle" | "purge";
}) {
	const count = preview?.count ?? pending?.length ?? 0;
	return (
		<div className="vulnhub-delete">
			<Text>
				{mode === "purge"
					? t("将彻底删除 {count} 条漏洞记录，删除后无法恢复。", { count })
					: t("将把 {count} 条漏洞记录移入回收站。", { count })}
			</Text>
			{preview ? (
				<ul>
					<li>{t("{count} 条证据", { count: preview.evidence })}</li>
					<li>{t("{count} 条复核备注", { count: preview.notes })}</li>
				</ul>
			) : (
				<Text type="secondary">{t("正在统计影响…")}</Text>
			)}
			<Text type="secondary">
				{mode === "purge"
					? t("记录里的证据引用与备注会一并删除；容器里的原文件不受影响。")
					: t("证据与备注随记录一起保留。在回收站里可以恢复，或彻底删除。")}
			</Text>
		</div>
	);
}

/** What a retest does, shown by the confirmation every entry point shares. */
export function VulnRetestBody({ pending }: { pending: string[] | null }) {
	const count = pending?.length ?? 0;
	return (
		<div className="vulnhub-delete">
			<Text>{t("将开启一个新对话，自动复测 {count} 条漏洞。", { count })}</Text>
			<Text type="secondary">
				{t("复测结论会写入每条漏洞的时间线；漏洞状态由你在复测完成后手动更改。")}
			</Text>
		</div>
	);
}

/**
 * The retest confirmation. The console owns it, so a row, a selection and the
 * detail drawer all ask the same question before a conversation is opened.
 */
export function VulnRetestConfirm({
	pending,
	onConfirm,
	onCancel,
}: {
	/** Ids awaiting the confirmation, null when no dialog is open. */
	pending: string[] | null;
	onConfirm: (ids: string[]) => void;
	onCancel: () => void;
}) {
	return (
		<Modal
			open={pending !== null}
			getContainer={false}
			title={t("复测漏洞")}
			okText={t("开始复测")}
			cancelText={t("取消")}
			onOk={() => {
				if (pending) onConfirm(pending);
			}}
			onCancel={onCancel}
			destroyOnHidden
		>
				<VulnRetestBody pending={pending} />
			</Modal>
		);
}

/** The current time, read once a second while `live`: a running POC's clock ticks on it. */
export function useNow(live: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!live) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [live]);
	return now;
}

/**
 * The state of a POC run in one line: the first thing the eye needs.
 *
 * It states what happened — the exit code, or that the run was stopped — and
 * reads no verdict into it. Whether the output matches the record's success
 * criteria is the operator's call, the way the rating is everywhere else here.
 */
export function PocRunStatus({ view, now }: { view: VulnPocRunView; now: number }) {
	if (!view.exit) {
		return <Badge status="processing" text={t("运行中 · {clock}", { clock: pocRunElapsed(now - view.info.startedAt) })} />;
	}
	const { exit } = view;
	const duration = pocRunDuration(exit.durationMs);
	if (exit.stopped) return <Badge status="default" text={t("已停止 · 运行了 {duration}", { duration })} />;
	if (exit.code === 0) return <Badge status="success" text={t("已结束 · 退出码 0 · {duration}", { duration })} />;
	if (exit.code === null) return <Badge status="error" text={t("已结束 · 没有退出码 · {duration}", { duration })} />;
	return <Badge status="error" text={t("已结束 · 退出码 {code} · {duration}", { code: exit.code, duration })} />;
}

/** What the last run of the record came to, left in the section once the terminal overlay is closed. */
function PocLastRun({
	last,
	onViewOutput,
	onRerun,
}: {
	last: VulnPocRunView;
	onViewOutput: () => void;
	onRerun: () => void;
}) {
	const now = useNow(!last.exit);
	return (
		<div className="poc-run-last">
			<Text strong>{t("上次运行")}</Text>
			<PocRunStatus view={last} now={now} />
			<span className="poc-run-last__gap" />
			<Button size="small" onClick={onViewOutput}>
				{t("查看输出")}
			</Button>
			{/* One run of a record at a time: a second start is offered once this one is over. */}
			{last.exit ? (
				<Button size="small" onClick={onRerun}>
					{t("重新运行")}
				</Button>
			) : null}
		</div>
	);
}

export function VulnPage({
	items,
	stats,
	filters,
	projectName,
	projectId,
	engines,
	sessions,
	hasProject,
	deletePending,
	deletePreview,
	deleteMode,
	page,
	pageSize,
	total,
	filterIds,
	onPageChange,
	onRequestFilterIds,
	onFiltersChange,
	onOpen,
	onOpenSession,
	onExport,
	onRetryReview,
	onReviewAllConfirmed,
	onRequestDelete,
	onConfirmDelete,
	onCancelDelete,
	onRestore,
	onRequestPurge,
	onRequestRetest,
	retest,
	onOpenRetestSession,
	onDismissRetest,
}: {
	/** The page of findings the server answered for the filters and the page; the list is never read whole. */
	items: SentinelVulnSummary[];
	stats: SentinelVulnStats;
	filters: SentinelVulnFilters;
	projectName: string | null;
	/** Active project, so the engine dropdown lists this project's engines only. */
	projectId: string | null;
	/** All engines of the project, finished ones included: findings are historical. */
	engines: SentinelEngine[];
	/** All sessions of the project, for the session dropdown. */
	sessions: SessionInfoView[];
	hasProject: boolean;
	/** Ids awaiting the delete confirmation, null when no dialog is open. */
	deletePending: string[] | null;
	/** What that deletion would take with it, once the server answered. */
	deletePreview: { count: number; evidence: number; notes: number } | null;
	/** Whether the open confirmation moves live records to the recycle bin, or erases recycled ones. */
	deleteMode: "recycle" | "purge";
	/** The page on screen, how many rows a page holds, and how many findings match the filter. */
	page: number;
	pageSize: number;
	total: number;
	/** The id of every finding under the filter, once the operator asked to select the whole result. */
	filterIds: string[] | null;
	onPageChange: (page: number, pageSize: number) => void;
	onRequestFilterIds: () => void;
	onFiltersChange: (filters: SentinelVulnFilters) => void;
	onOpen: (id: string) => void;
	/** Switch to the chat page and load the session that reported a finding. */
	onOpenSession: (sessionId: string) => void;
	onExport: (filters: SentinelVulnFilters) => void;
	onRetryReview: (id: string, force: boolean) => void;
	onReviewAllConfirmed: () => void;
	onRequestDelete: (ids: string[]) => void;
	onConfirmDelete: (ids: string[]) => void;
	onCancelDelete: () => void;
	/** Put records back from the recycle bin. */
	onRestore: (ids: string[]) => void;
	/** Ask what erasing these recycled records for good would take, for the dialog. */
	onRequestPurge: (ids: string[]) => void;
	/** Ask to retest these findings; the console confirms before anything starts. */
	onRequestRetest: (ids: string[]) => void;
	/** The retest conversation that was started and has not been dismissed; null when there is none. */
	retest: { sessionPath: string; count: number } | null;
	/** Switch to the chat page and load the retest conversation. */
	onOpenRetestSession: (path: string) => void;
	onDismissRetest: () => void;
}) {
	const [search, setSearch] = useState(filters.search ?? "");
	const [target, setTarget] = useState(filters.target ?? "");
	/** The condition panel is closed by default: the chips already say what is on. */
	const [filterOpen, setFilterOpen] = useState(false);
	/** Rows selected for export or batch deletion. */
	const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
	/** Whether the page lists the project's recycle bin rather than its findings. */
	const inRecycleBin = filters.deleted === true;
	/** The filters and handler a query started earlier must use: the ones on screen when it lands. */
	const latest = useRef({ filters, onFiltersChange });
	useEffect(() => {
		latest.current = { filters, onFiltersChange };
	});

	/**
	 * Ask for the findings one typed condition describes, unless the list already shows them.
	 * It reads the newest filters, so a condition set while the operator was still typing
	 * survives the query.
	 */
	const applyTextFilter = useCallback((key: "search" | "target", value: string): void => {
		const next = value.trim() || undefined;
		const current = latest.current;
		if (next === (current.filters[key]?.trim() || undefined)) return;
		current.onFiltersChange({ ...current.filters, [key]: next });
	}, []);

	// Keep the inputs in step when the page is opened fresh or filters are reset. A phrase
	// that already means the applied filter stays as typed, so a pause never rewrites a box.
	useEffect(() => {
		setSearch((current) => (current.trim() === (filters.search ?? "") ? current : (filters.search ?? "")));
	}, [filters.search]);
	useEffect(() => {
		setTarget((current) => (current.trim() === (filters.target ?? "") ? current : (filters.target ?? "")));
	}, [filters.target]);
	// Both typed conditions apply as they are typed: the list answers a pause after the last
	// keystroke, so Enter is a shortcut rather than the only way to see results. An emptied box
	// is a decision rather than a pause, so it takes effect at once.
	useEffect(() => {
		const timer = window.setTimeout(
			() => applyTextFilter("search", search),
			search.trim() === "" ? 0 : TEXT_FILTER_DEBOUNCE_MS,
		);
		return () => window.clearTimeout(timer);
	}, [search, applyTextFilter]);
	useEffect(() => {
		const timer = window.setTimeout(
			() => applyTextFilter("target", target),
			target.trim() === "" ? 0 : TEXT_FILTER_DEBOUNCE_MS,
		);
		return () => window.clearTimeout(timer);
	}, [target, applyTextFilter]);
	// The ticks outlive the page: a row ticked on another page is still ticked. A record
	// deleted elsewhere may stay in the set; the server counts and deletes only what exists.
	useEffect(() => {
		if (filterIds) setSelected(new Set(filterIds));
	}, [filterIds]);
	// A row ticked among the findings is not a tick on one of the recycle bin's records.
	useEffect(() => {
		setSelected(new Set());
	}, [inRecycleBin]);

	const projectEngines = engines.filter((engine) => engine.projectId === projectId);
	const activeEngine = projectEngines.find((engine) => engine.id === filters.engineId);
	/** Ticked rows, on this page or any other. */
	const selectedIds = [...selected];
	/** Every finding under the filter is ticked, as far as the ids the server last listed go. */
	const allSelected = filterIds !== null && filterIds.length > 0 && filterIds.every((id) => selected.has(id));
	// Every session of the project is offered, named when it has a name and
	// identified by its first message otherwise.
	const sessionOptions = sessions.map((session) => ({
		id: session.id,
		name: session.name?.trim() || session.firstMessage.slice(0, 40) || t("未命名会话"),
	}));
	/** A record can outlive its session; the snapshot keeps the option readable. */
	const sessionLabelFor = (id: string): string =>
		items.find((item) => item.id && item.sessionId === id)?.sessionName?.trim() || t("已删除的会话");

	/**
	 * The conditions the panel can set, as removable chips. Search and 存疑 are not
	 * here on purpose: each already has a visible control of its own.
	 */
	const chips: { key: string; label: string; value: string; clear: () => void }[] = [];
	if (filters.target) {
		chips.push({
			key: "target",
			label: t("目标"),
			value: filters.target,
			clear: () => onFiltersChange({ ...filters, target: undefined }),
		});
	}
	if (filters.sessionId) {
		chips.push({
			key: "session",
			label: t("会话"),
			value: sessionLabelFor(filters.sessionId),
			clear: () => onFiltersChange({ ...filters, sessionId: undefined }),
		});
	}
	if (filters.engineId) {
		chips.push({
			key: "engine",
			label: t("工程"),
			value: activeEngine?.name ?? filters.engineId,
			// A task belongs to an engine, so dropping the engine drops its task too.
			clear: () => onFiltersChange({ ...filters, engineId: undefined, taskId: undefined }),
		});
	}
		if (filters.taskId) {
			const member = activeEngine?.members.find((item) => item.id === filters.taskId);
			const task = activeEngine?.tasks.find((item) => item.id === filters.taskId);
			chips.push({
				key: "task",
				label: activeEngine?.architecture === "swarm" ? "成员" : t("任务"),
				value: member ? `@${member.name}` : (task?.title ?? filters.taskId),
				clear: () => onFiltersChange({ ...filters, taskId: undefined }),
			});
		}
	for (const severity of filters.severity ?? []) {
		chips.push({
			key: `severity:${severity}`,
			label: t("等级"),
			value: SENTINEL_VULN_SEVERITY_LABELS[severity],
			clear: () => {
				const remaining = filters.severity?.filter((value) => value !== severity);
				onFiltersChange({ ...filters, severity: remaining?.length ? remaining : undefined });
			},
		});
	}
	if (filters.status) {
		chips.push({
			key: "status",
			label: t("状态"),
			value: SENTINEL_VULN_STATUS_LABELS[filters.status],
			clear: () => onFiltersChange({ ...filters, status: undefined }),
		});
	}

	const clearAll = (): void => {
		setSearch("");
		setTarget("");
		onFiltersChange({});
	};

	const clearSelection = (): void => setSelected(new Set());

	// Each column's `width` is the width it starts from. The operator can drag the edges apart;
	// the widths that result are kept in this browser.
	const baseColumns: ProColumns<SentinelVulnSummary>[] = [
		{
			title: t("编号"),
			dataIndex: "number",
			key: "number",
			width: 96,
			render: (_, item) => <Text className="table-mono">{formatVulnNumber(item.number)}</Text>,
		},
		{
			title: t("标题"),
			dataIndex: "title",
			key: "title",
			width: 280,
			ellipsis: { showTitle: true },
		},
		{
			title: t("目标"),
			dataIndex: "target",
			key: "target",
			width: 220,
			ellipsis: true,
			render: (_, item) => (
				<Text className="table-mono" title={item.target}>
					{item.target}
				</Text>
			),
		},
		{
			title: t("关联资产"),
			dataIndex: "assetLabel",
			key: "asset",
			width: 180,
			render: (_, item) =>
				item.assetLabel ? (
					<Tag className="vulnhub-asset-label" variant="filled">{item.assetLabel}</Tag>
				) : (
					<Text type="secondary">—</Text>
				),
		},
		{
			title: t("等级"),
			dataIndex: "severity",
			key: "severity",
			width: 124,
			render: (_, item) => (
				<Space size={4} className="vulnhub-severity">
					<Tag color={SEVERITY_COLORS[item.severity]} variant="filled">
						{SENTINEL_VULN_SEVERITY_LABELS[item.severity]}
					</Tag>
					<Text type="secondary" className="vulnhub-cvss" title={isAgentRating(item.review) ? t("Agent 自评") : undefined}>
						{isAgentRating(item.review) ? `${t("自评")} ` : ""}
						{item.cvss.toFixed(1)}
					</Text>
					{item.severityMismatch ? (
						<Tooltip title={t("等级与 CVSS 分数不一致")}>
							<Text type="warning" className="vulnhub-mismatch">
								!
							</Text>
						</Tooltip>
					) : null}
				</Space>
			),
		},
		{
			title: t("状态"),
			dataIndex: "status",
			key: "status",
			width: 132,
			render: (_, item) => (
				<Space size={4} className="vulnhub-status">
					<Tag color={STATUS_COLORS[item.status]} variant="filled">
						{SENTINEL_VULN_STATUS_LABELS[item.status]}
					</Tag>
					<ReviewChip review={item.review} />
				</Space>
			),
		},
		// Only the recycle bin says when a record was moved there, by whom, and why.
		...(inRecycleBin
			? [
					{
						title: t("删除信息"),
						key: "deleted",
						width: 220,
						ellipsis: true,
						render: (_: unknown, item: SentinelVulnSummary) => (
							<Text type="secondary" title={item.deleteReason}>
								{[vulnSource(item.deletedBy ?? ""), item.deletedAt ? formatWhen(item.deletedAt) : "", item.deleteReason]
									.filter(Boolean)
									.join(" · ")}
							</Text>
						),
					},
				]
			: []),
		{
			title: t("来源"),
			dataIndex: "source",
			key: "source",
			width: 120,
			ellipsis: { showTitle: true },
			render: (_, item) => <Text type="secondary">{vulnSource(item.source)}</Text>,
		},
		{
			title: t("提交时间"),
			dataIndex: "createdAt",
			key: "createdAt",
			width: 100,
			render: (_, item) => <Text type="secondary">{formatWhen(item.createdAt)}</Text>,
		},
		{
			title: t("操作"),
			key: "actions",
			width: 132,
			render: (_, item) => {
				const hasSession = Boolean(item.sessionId && sessions.some((session) => session.id === item.sessionId));
				const reason = item.sessionId
					? hasSession
						? t("打开对应对话")
						: t("对应会话已删除")
					: t("该漏洞没有关联会话");
				return (
					<Space size={0}>
						<Tooltip title={reason}>
							<Button
								type="text"
								size="small"
								icon={<RightOutlined />}
								disabled={!hasSession}
								aria-label={reason}
								onClick={(event) => {
									event.stopPropagation();
									if (item.sessionId) onOpenSession(item.sessionId);
								}}
							/>
						</Tooltip>
						{inRecycleBin ? (
							<Button
								type="link"
								size="small"
								icon={<UndoOutlined />}
								onClick={(event) => {
									event.stopPropagation();
									onRestore([item.id]);
								}}
							>
								{t("还原")}
							</Button>
						) : (
							<Button
								type="link"
								size="small"
								onClick={(event) => {
									event.stopPropagation();
									onRequestRetest([item.id]);
								}}
							>
								{t("复测")}
							</Button>
						)}
						<Button
							type="link"
							size="small"
							onClick={(event) => {
								event.stopPropagation();
								onOpen(item.id);
							}}
						>
							{t("查看")}
						</Button>
					</Space>
				);
			},
		},
	];
		const resizable = useResizableColumns("vulns", baseColumns);
		const columns: ProColumns<SentinelVulnSummary>[] = inRecycleBin
			? resizable.columns.map((column) => (column.key === "actions" ? { ...column, width: 124 } : column))
			: resizable.columns;
		// A retest is about the live findings; the recycle bin has nothing to retest.
		const startedRetest = retest && !inRecycleBin ? retest : null;

	if (!hasProject) {
		return (
			<Page title={t("漏洞中枢")} description={t("漏洞记录按项目隔离")}>
				<Empty
					image={Empty.PRESENTED_IMAGE_SIMPLE}
					description={
						<>
							<div>{t("尚未选择项目")}</div>
							<div className="vulnhub-empty-hint">{t("请先在侧栏顶部选择或创建一个项目")}</div>
						</>
					}
				/>
			</Page>
		);
	}

	const filterPanel = (
		<div className="vulnhub-filters">
			<label className="vulnhub-filters__field">
				<span>{t("目标（主机 / URL / IP:port）")}</span>
				<Input
					size="small"
					value={target}
					placeholder={t("10.0.0.5、https://…")}
					onChange={(event) => setTarget(event.target.value)}
					onPressEnter={() => applyTextFilter("target", target)}
				/>
			</label>
			<label className="vulnhub-filters__field">
				<span>{t("会话（只列本项目）")}</span>
				<Select
					size="small"
					value={filters.sessionId ?? ""}
					onChange={(value) => onFiltersChange({ ...filters, sessionId: value || undefined })}
					options={[
						{ value: "", label: t("不限会话") },
						...(filters.sessionId && !sessionOptions.some((option) => option.id === filters.sessionId)
							? [{ value: filters.sessionId, label: sessionLabelFor(filters.sessionId) }]
							: []),
						...sessionOptions.map((option) => ({ value: option.id, label: option.name })),
					]}
				/>
			</label>
			<label className="vulnhub-filters__field">
				<span>{t("工程（只列本项目，含已结束）")}</span>
				<Select
					size="small"
					value={filters.engineId ?? ""}
					// The task belongs to an engine, so switching engines clears it.
					onChange={(value) =>
						onFiltersChange({ ...filters, engineId: value || undefined, taskId: undefined })
					}
					options={[
						{ value: "", label: t("不限工程") },
						...projectEngines.map((engine) => ({ value: engine.id, label: engine.name })),
					]}
				/>
			</label>
			<label className="vulnhub-filters__field">
				<span>{t("任务（先选工程）")}</span>
					<Select
						size="small"
						value={filters.taskId ?? ""}
						disabled={!filters.engineId}
						onChange={(value) => onFiltersChange({ ...filters, taskId: value || undefined })}
						options={[
							{ value: "", label: filters.engineId ? t("不限任务") : t("先选工程") },
							...(activeEngine?.architecture === "swarm"
								? activeEngine.members
										.filter((member) => member.role !== "coordinator")
										.map((member) => ({ value: member.id, label: `@${member.name}` }))
								: (activeEngine?.tasks ?? []).map((task) => ({ value: task.id, label: task.title }))),
						]}
					/>
			</label>
			<label className="vulnhub-filters__field">
				<span>{t("等级")}</span>
				<Select
					size="small"
					mode="multiple"
					allowClear
					maxTagCount="responsive"
					aria-label={t("等级")}
					placeholder={t("全部等级")}
					value={filters.severity ?? []}
					onChange={(value: SentinelVulnSeverity[]) =>
						onFiltersChange({ ...filters, severity: value.length ? value : undefined })
					}
					options={SENTINEL_VULN_SEVERITIES.map((severity) => ({
						value: severity,
						label: SENTINEL_VULN_SEVERITY_LABELS[severity],
					}))}
				/>
			</label>
			<label className="vulnhub-filters__field">
				<span>{t("状态")}</span>
				<Select
					size="small"
					value={filters.status ?? ""}
					onChange={(value) =>
						onFiltersChange({ ...filters, status: (value || undefined) as SentinelVulnStatus | undefined })
					}
					options={[
						{ value: "", label: t("全部状态") },
						...STATUSES.map((status) => ({ value: status, label: SENTINEL_VULN_STATUS_LABELS[status] })),
					]}
				/>
			</label>
			<div className="vulnhub-filters__foot">
				<Button size="small" onClick={clearAll}>
					{t("清空全部")}
				</Button>
				<Button size="small" type="primary" onClick={() => setFilterOpen(false)}>
					{t("完成")}
				</Button>
			</div>
		</div>
	);


	return (
		<Page
			title={t("漏洞中枢")}
			description={
				inRecycleBin ? (
					t("回收站 · {total} 条", { total })
				) : (
					<>
						{projectName ? `${projectName} · ` : ""}
						{t("{total} 条 · 已确认 {confirmed}", { total: stats.total, confirmed: stats.byStatus.confirmed })}
					</>
				)
			}
			extra={
				<Space wrap>
					{inRecycleBin ? null : (
						<Button
							icon={<ReloadOutlined />}
							disabled={stats.byStatus.confirmed === 0}
							title={t(
								"把本项目所有「已确认」记录重新交给评审 LLM：按 CVSS 3.1 指标重算等级与分数（会覆盖这些记录现有的等级，时间线里会记录）",
							)}
							onClick={onReviewAllConfirmed}
						>
							{t("重新评审已确认")}
						</Button>
					)}
					<Button
						type={inRecycleBin ? "primary" : "default"}
						icon={inRecycleBin ? <UndoOutlined /> : <DeleteOutlined />}
						title={t("删除的记录移入回收站：可以恢复，或彻底删除")}
						onClick={() => onFiltersChange({ ...filters, deleted: inRecycleBin ? undefined : true })}
					>
						{inRecycleBin ? t("返回漏洞列表") : t("回收站 ({count})", { count: stats.recycled })}
					</Button>
					<Button
						type="primary"
						icon={<DownloadOutlined />}
						onClick={() => onExport(selectedIds.length > 0 ? { ...filters, ids: selectedIds } : filters)}
					>
						{selectedIds.length > 0
							? `${getLanguage() === "en" ? "Export selected" : "导出选中"} (${selectedIds.length})`
							: t("导出 Markdown")}
					</Button>
				</Space>
			}
		>
			{inRecycleBin ? (
				<Alert
					type="info"
					showIcon
					className="ui-page__alert"
					title={t("这里的记录已从列表、统计和报告里移除，证据与备注都还在。恢复后回到原状态；彻底删除后无法找回。")}
				/>
			) : (
				<div className="vulnhub-stats">
					{SENTINEL_VULN_SEVERITIES.map((severity) => (
						<Tag key={severity} color={SEVERITY_COLORS[severity]} variant="filled">
							{SENTINEL_VULN_SEVERITY_LABELS[severity]} {stats.bySeverity[severity]}
						</Tag>
					))}
					<Text type="secondary" className="vulnhub-status-counts">
						{t("已确认 {count}", { count: stats.byStatus.confirmed })} ·{" "}
						{t("误报 {count}", { count: stats.byStatus.false_positive })} ·{" "}
						{t("已修复 {count}", { count: stats.byStatus.fixed })}
					</Text>
				</div>
			)}

			{startedRetest ? (
				<Alert
					type="success"
					showIcon
					className="ui-page__alert"
					title={t("复测已启动：{count} 条漏洞正在新对话里自动复测。", { count: startedRetest.count })}
					action={
						<Space size={8}>
							<Button size="small" type="primary" onClick={() => onOpenRetestSession(startedRetest.sessionPath)}>
								{t("打开复测对话")}
							</Button>
							<Button size="small" onClick={onDismissRetest}>
								{t("知道了")}
							</Button>
						</Space>
					}
				/>
			) : null}

			{selectedIds.length > 0 ? (
				<Alert
					type="info"
					showIcon
					className="ui-page__alert"
					title={t("已选择 {count} 条", { count: selectedIds.length })}
					action={
						<Space size={8}>
							<Button size="small" onClick={clearSelection}>
								{t("取消选择")}
							</Button>
							{inRecycleBin ? (
								<Button size="small" icon={<UndoOutlined />} onClick={() => onRestore(selectedIds)}>
									{t("还原选中")}
								</Button>
							) : (
								<Button size="small" icon={<ExperimentOutlined />} onClick={() => onRequestRetest(selectedIds)}>
									{t("复测选中")}
								</Button>
							)}
							<Button
								size="small"
								danger
								icon={<DeleteOutlined />}
								onClick={() => (inRecycleBin ? onRequestPurge(selectedIds) : onRequestDelete(selectedIds))}
							>
								{inRecycleBin ? t("彻底删除选中") : t("删除选中")}
							</Button>
						</Space>
					}
				/>
			) : null}

			<ProTable<SentinelVulnSummary>
				className="vulnhub-table"
				rowKey="id"
				size="small"
				columns={columns}
				dataSource={items}
				search={false}
				options={false}
				// Paged on the server: the page asks for what it shows, so a project with
				// thousands of findings is never read whole.
				pagination={{
					current: page,
					pageSize,
					total,
					showSizeChanger: true,
					pageSizeOptions: [20, 50, 100, 200],
					showTotal: (count) => t("共 {total} 条", { total: count }),
					onChange: onPageChange,
				}}
				// Fixed, so each column gets exactly the width it was given.
				tableLayout="fixed"
				// As wide as its columns add up to: it scrolls sideways only past the page's width.
				// In the recycle bin the actions column is wider, for the restore button.
				scroll={{ x: resizable.total + SELECTION_COLUMN_WIDTH + (inRecycleBin ? 48 : 0) }}
				components={VULN_TABLE_COMPONENTS}
				rowSelection={{
					selectedRowKeys: selectedIds,
					onChange: (keys) => setSelected(new Set(keys as string[])),
					columnWidth: SELECTION_COLUMN_WIDTH,
				}}
				toolbar={{
					title: (
						<div className="vulnhub-toolbar">
							<Input
								allowClear
								className="vulnhub-toolbar__search"
								prefix={<SearchOutlined />}
								value={search}
								placeholder={t("搜索编号 / 标题 / 类型 / 描述 / 来源")}
								onChange={(event) => setSearch(event.target.value)}
								onPressEnter={() => applyTextFilter("search", search)}
							/>
							<Popover
								open={filterOpen}
								onOpenChange={setFilterOpen}
								trigger="click"
								placement="bottomLeft"
								content={filterPanel}
							>
								<Badge count={chips.length} size="small">
									<Button icon={<FilterOutlined />} title={t("目标、会话、工程、任务、等级与状态都在这里设置")}>
										{t("筛选")}
									</Button>
								</Badge>
							</Popover>
							<Button
								type={filters.dubious ? "primary" : "default"}
								title={t("只看评审 LLM 标记为「存疑」的记录：证据不足以支撑结论")}
								onClick={() => onFiltersChange({ ...filters, dubious: filters.dubious ? undefined : true })}
							>
								{t("⚠ 存疑")}
							</Button>
							<Button
								type="link"
								disabled={total === 0}
								title={t("选中当前筛选结果里的全部记录")}
								onClick={() => (allSelected ? setSelected(new Set()) : onRequestFilterIds())}
							>
								{allSelected ? t("取消全选") : t("全选筛选结果")}
							</Button>
								{resizable.customized ? (
									<Button type="link" title={t("所有列回到默认宽度")} onClick={resizable.reset}>
										{t("重置列宽")}
									</Button>
								) : null}
							{chips.map((chip) => (
								<Tag key={chip.key} closable onClose={chip.clear} className="vulnhub-chip">
									{chip.label}：{chip.value}
								</Tag>
							))}
						</div>
					),
				}}
				onRow={(record) => ({
					onClick: (event) => {
						const target = event.target as HTMLElement;
						if (target.closest("button, a, .ant-checkbox-wrapper, .ant-table-selection-column")) return;
						onOpen(record.id);
					},
					style: { cursor: "pointer" },
				})}
				locale={{
					emptyText: (
						<Empty
							image={Empty.PRESENTED_IMAGE_SIMPLE}
								description={
									<>
										<div>
											{inRecycleBin
												? t("回收站是空的")
												: stats.total === 0
													? t("还没有漏洞记录")
													: t("没有符合条件的记录")}
										</div>
										<div className="vulnhub-empty-hint">
											{inRecycleBin
												? t("删除的漏洞记录会移到这里，可以恢复或彻底删除。")
												: stats.total === 0
													? t(
															"代理用 vuln_submit 提交漏洞后会出现在这里（需要「设置 → 权限」中开启 vuln_submit）",
														)
													: t("调整搜索或筛选条件")}
										</div>
									</>
								}
						/>
					),
				}}
			/>

			<Modal
				open={deletePending !== null}
				getContainer={false}
				forceRender
				title={deleteMode === "purge" ? t("彻底删除漏洞记录") : t("删除漏洞记录")}
				okText={deleteMode === "purge" ? t("彻底删除") : t("确认删除")}
				cancelText={t("取消")}
				okButtonProps={{ danger: true, disabled: deletePreview === null || deletePreview.count === 0 }}
				onOk={() => {
					if (deletePending) onConfirmDelete(deletePending);
				}}
				onCancel={onCancelDelete}
				destroyOnHidden
			>
				<VulnDeleteBody pending={deletePending} preview={deletePreview} mode={deleteMode} />
			</Modal>
		</Page>
	);
}

/** One evidence entry: a command with its output, or a previewable container file. */
function EvidenceBlock({
	item,
	index,
	preview,
	onPreview,
}: {
	item: SentinelVulnEvidence;
	index: number;
	preview: SentinelFilePreview | null;
	onPreview: (path: string) => void;
}) {
	return (
		<article className="vulnhub-evidence">
			<header className="vulnhub-evidence__head">
				<Space size={8}>
					<Tag variant="filled">{index + 1}</Tag>
					<span>{item.note ?? (item.kind === "file" ? t("容器文件") : t("命令证据"))}</span>
				</Space>
				<Space size={4}>
					{item.command ? <CopyButton text={item.command} label={t("复制命令")} /> : null}
					{item.output ? <CopyButton text={item.output} label={t("复制输出")} /> : null}
				</Space>
			</header>
			<div className="vulnhub-evidence__body">
				{item.command ? <pre className="vulnhub-pre">{item.command}</pre> : null}
				{item.output ? <pre className="vulnhub-pre">{item.output}</pre> : null}
				{item.path ? (
					<Space size={8} className="vulnhub-evidence__file">
						<Text code title={item.path}>
							{item.path}
						</Text>
						<Button size="small" onClick={() => onPreview(item.path as string)}>
							{t("预览")}
						</Button>
					</Space>
				) : null}
				{preview && item.path && preview.path === item.path ? (
					<div className="vulnhub-preview">
						{preview.kind === "image" && preview.data ? (
							<img src={`data:${preview.mimeType ?? "image/png"};base64,${preview.data}`} alt={item.path} />
						) : preview.kind === "text" ? (
							<pre className="vulnhub-pre">
								{preview.text}
								{preview.truncated ? `\n${t("…（已截断）")}` : ""}
							</pre>
						) : (
							<Text type="secondary">
								{t("二进制文件（{size} 字节），请在「文件」弹窗中下载查看", { size: preview.size })}
							</Text>
						)}
					</div>
				) : null}
			</div>
		</article>
	);
}

/**
 * A part of the submission that was left empty. The heading stays, so every
 * record lists the same things under each tab.
 */
function Missing() {
	return <Text type="secondary">{t("未提供")}</Text>;
}

/** The detail's three tabs: what the finding is, how it is reproduced, and what else came with it. */
type VulnDetailTab = "info" | "repro" | "other";

export function VulnDetailBody({
	vuln,
	preview,
	provenance,
	onClose,
	onUpdate,
	onPreview,
	onRetryReview,
	onOpenAsset,
	onRestore,
	onRequestPurge,
	onRequestRetest,
	pocRun,
	focusPoc,
}: {
	vuln: SentinelVulnerability;
	/** Preview of a file referenced by this record's evidence, when one was requested. */
	preview: SentinelFilePreview | null;
	/** Human names for the stored 工程/任务/会话 ids, when they can still be resolved. */
	provenance: { engine?: string; task?: string; session?: string };
	onClose: () => void;
	onUpdate: (id: string, patch: SentinelVulnUpdate) => void;
	onPreview: (path: string) => void;
	onRetryReview: (id: string, force: boolean) => void;
	onOpenAsset: (id: string) => void;
	/** Put a recycled record back from the recycle bin. */
	onRestore: (id: string) => void;
	/** Ask what erasing a recycled record for good would take, for the dialog. */
	onRequestPurge: (id: string) => void;
	/** Ask to retest this record; the console confirms before anything starts. */
	onRequestRetest: (id: string) => void;
	/** The record's POC as the console can run it; left out where there is nothing to run. */
	pocRun?: {
		/** The newest run of this record the console has seen, finished or still going. */
		last: VulnPocRunView | null;
		/** Ask to run; the console confirms before anything starts. */
		onRun: () => void;
		/** Show the output of the last run in the terminal overlay. */
		onViewOutput: () => void;
	};
	/**
	 * Open on the reproduction tab and bring the POC section into view. A run
	 * takes the detail's place, so coming back lands on it.
	 */
	focusPoc?: boolean;
}) {
	const [severity, setSeverity] = useState<SentinelVulnSeverity>(vuln.severity);
	const [cvss, setCvss] = useState(String(vuln.cvss));
	const [note, setNote] = useState("");
	/** When the last immediate save landed, shown as a quiet confirmation. */
	const [savedAt, setSavedAt] = useState<Date | null>(null);
	/** A recycled record is read-only: it goes back before anything else can happen to it. */
	const recycled = Boolean(vuln.deletedAt);
	// That includes its POC: nothing is run from the recycle bin, and no earlier run
	// is reopened from there.
	const runnable = pocRun && !recycled ? pocRun : undefined;
	const pocRef = useRef<HTMLDivElement | null>(null);
	/**
	 * The tab on screen. A detail that comes back from the terminal overlay, where
	 * the record's POC ran, opens on the reproduction tab; the drawer mounts the
	 * body afresh each time it opens, so the first tab is read off `focusPoc` once.
	 */
	const [tab, setTab] = useState<VulnDetailTab>(focusPoc ? "repro" : "info");

	// The drawer reopens at its top, and the POC section sits under the packet card.
	// It is brought into view on the next frame, and once more after the drawer's
	// opening motion, which moves it.
	useEffect(() => {
		if (!focusPoc) return;
		const scrollToPoc = (): void => {
			const section = pocRef.current;
			const scroller = section?.closest<HTMLElement>(".ant-drawer-body");
			if (!section || !scroller) return;
			// The tab bar sticks to the top of the drawer: the section lands under it, not behind it.
			const bar = section.closest(".vulnhub-tabs")?.querySelector<HTMLElement>(".ant-tabs-nav");
			const barSpace = (bar?.offsetHeight ?? 0) + (bar ? Number.parseFloat(getComputedStyle(bar).marginBottom) : 0);
			scroller.scrollTop += section.getBoundingClientRect().top - scroller.getBoundingClientRect().top - barSpace - 12;
		};
		const frame = requestAnimationFrame(scrollToPoc);
		const timer = window.setTimeout(scrollToPoc, 380);
		return () => {
			cancelAnimationFrame(frame);
			window.clearTimeout(timer);
		};
	}, [focusPoc]);

	// A refreshed record (after an immediate save, or a submission from another
	// console) re-seeds the editors; keeping stale edits would fight the record.
	useEffect(() => {
		setSeverity(vuln.severity);
		setCvss(String(vuln.cvss));
		setNote("");
	}, [vuln.id, vuln.severity, vuln.cvss, vuln.updatedAt]);

	const parsedCvss = Number(cvss);
	const cvssValid = cvss.trim() !== "" && Number.isFinite(parsedCvss) && parsedCvss >= 0 && parsedCvss <= 10;

	// Every action below saves immediately: the server records one timeline
	// entry per change, so piecemeal updates make a readable audit trail
	// instead of one merged blob.
	const apply = (patch: SentinelVulnUpdate) => {
		onUpdate(vuln.id, patch);
		setSavedAt(new Date());
	};

	const transition = (next: SentinelVulnStatus) => {
		if (next === vuln.status) return;
		apply({ status: next });
	};

	/** Severity/CVSS commit on blur (Enter in the CVSS field commits too). */
	const commitRating = () => {
		if (!cvssValid) return;
		if (severity !== vuln.severity) apply({ severity });
		if (parsedCvss !== vuln.cvss) apply({ cvss: parsedCvss });
	};

	const submitNote = () => {
		const text = note.trim();
		if (!text) return;
		apply({ note: text });
	};

	const retryButton = recycled
		? null
		: vuln.review.state === "failed" ? (
			<Button size="small" onClick={() => onRetryReview(vuln.id, false)}>
				{t("重试评审")}
			</Button>
		) : (vuln.review.state === "queued" || vuln.review.state === "running") ? (
			<Button size="small" disabled>
				{t("评审中…")}
			</Button>
		) : (
			<Button
				size="small"
				title={t(
					"按 CVSS 3.1 指标重新计算等级与分数。这条如果已被手动改过等级，也会覆盖等级；状态保留，时间线里会记录",
				)}
				onClick={() => onRetryReview(vuln.id, true)}
			>
				{t("重新评审")}
			</Button>
		);

	const metaItems: DescriptionsProps["items"] = [
		{ key: "label", label: t("编号"), children: <Text code>{formatVulnNumber(vuln.number)}</Text> },
		{ key: "target", label: t("目标"), children: <Text code>{vuln.target}</Text> },
		...(vuln.assetId
			? [
					{
						key: "asset",
						label: t("关联资产"),
						children: (
							<Button className="vulnhub-asset-link" type="link" size="small" onClick={() => onOpenAsset(vuln.assetId as string)}>
								{vuln.assetLabel ?? vuln.assetId}
							</Button>
						),
					},
				]
			: []),
		{ key: "category", label: t("类型"), children: vuln.category ?? "—" },
		{ key: "source", label: t("来源"), children: vulnSource(vuln.source) },
		{ key: "created", label: t("提交时间"), children: formatWhen(vuln.createdAt) },
		...(vuln.engineId || vuln.taskId
			? [
					{
						key: "engine",
						label: t("工程 / 任务"),
						children: `${provenance.engine ?? vuln.engineId ?? ""}${provenance.task ? ` / ${provenance.task}` : ""}`,
					},
				]
			: []),
		...(vuln.sessionId
			? [
					{
						key: "session",
						label: t("会话"),
						children: provenance.session ?? vuln.sessionName ?? vuln.sessionId,
					},
				]
			: []),
		...(vuln.review.agentSeverity && vuln.review.agentCvss !== undefined ? [{ key: "agent-rating", label: t("Agent 原始评级"), children: `${SENTINEL_VULN_SEVERITY_LABELS[vuln.review.agentSeverity]} · CVSS ${vuln.review.agentCvss.toFixed(1)}` }] : []),
		{
			key: "review",
			label: t("评审"),
			children: (
				<Space size={6} wrap>
					<ReviewChip review={vuln.review} />
					{vuln.review.state === "done" && vuln.review.model ? (
						<Text type="secondary">{vuln.review.model}</Text>
					) : null}
					{vuln.review.at ? (
						<Text type="secondary">{new Date(vuln.review.at).toLocaleString("zh-CN", { hour12: false })}</Text>
					) : null}
					{retryButton}
				</Space>
			),
		},
		...(vuln.review.state === "done" && vuln.review.reason
			? [
					{
						key: "reason",
						label: t("评审意见"),
						span: 2,
						children: (
							<Text>
								{vuln.review.verdict === "dubious" ? t("⚠ 存疑：") : ""}
								{vuln.review.reason}
							</Text>
						),
					},
				]
			: []),
		...(vuln.review.state === "failed"
			? [
					{
						key: "review-error",
						label: t("评审失败原因"),
						span: 2,
						children: <Text type="danger">{vuln.review.error ?? t("未知错误")}</Text>,
					},
				]
			: []),
	];

	return (
		<div className="vulnhub-detail">
			<div className="vulnhub-detail__title">
					<span className="vulnhub-detail__name">{vuln.title}</span>
					<Space size={6} wrap className="vulnhub-detail__meta">
						<Tag color={SEVERITY_COLORS[vuln.severity]} variant="filled">
							{SENTINEL_VULN_SEVERITY_LABELS[vuln.severity]}
						</Tag>
						<Text type="secondary">
							{isAgentRating(vuln.review) ? `${t("自评")} CVSS ` : "CVSS "}
							{vuln.cvss.toFixed(1)}
						</Text>
						{vuln.cvssVector ? (
							<Text code className="vulnhub-vector" title={vuln.cvssVector}>
								{vuln.cvssVector}
							</Text>
						) : null}
						<Tag color={STATUS_COLORS[vuln.status]} variant="filled">
							{SENTINEL_VULN_STATUS_LABELS[vuln.status]}
						</Tag>
						{vuln.review?.verdict === "dubious" ? (
							<Tag color="warning" variant="filled">
								{t("评审存疑")}
							</Tag>
						) : null}
						{vuln.severityMismatch ? (
							<Tag color="warning" variant="filled">
								{t("等级与分数不一致")}
							</Tag>
						) : null}
			</Space>
		</div>
		{recycled ? (
			<Alert
				type="warning"
				showIcon
				className="ui-page__alert"
				title={t("{by} 于 {at} 把这条记录移入回收站。{reason}", {
					by: vulnSource(vuln.deletedBy ?? ""),
					at: vuln.deletedAt ? formatWhen(vuln.deletedAt) : "",
					reason: vuln.deleteReason ?? "",
				})}
			/>
		) : null}
		<Descriptions size="small" column={{ xs: 1, sm: 2 }} bordered items={metaItems} className="vulnhub-detail__desc" />

		<div className="vulnhub-actions">
			<Space size={8} wrap>
				{recycled ? (
					<>
						<Button type="primary" icon={<UndoOutlined />} onClick={() => onRestore(vuln.id)}>
							{t("还原")}
						</Button>
						<Button danger icon={<DeleteOutlined />} onClick={() => onRequestPurge(vuln.id)}>
							{t("彻底删除")}
						</Button>
					</>
				) : (
					<>
						{vuln.status !== "confirmed" ? <Button type="primary" onClick={() => transition("confirmed")}>{t("确认漏洞")}</Button> : null}
						{vuln.status !== "false_positive" ? <Button danger onClick={() => transition("false_positive")}>{t("标记误报")}</Button> : null}
						{vuln.status !== "fixed" ? <Button onClick={() => transition("fixed")}>{t("标记已修复")}</Button> : null}
						<Button icon={<ExperimentOutlined />} onClick={() => onRequestRetest(vuln.id)}>
							{t("复测")}
						</Button>
					</>
				)}
			</Space>
			{savedAt ? (
				<Text type="secondary" className="vulnhub-saved">
					{t("已保存 {time}", { time: savedAt.toLocaleTimeString("zh-CN", { hour12: false }) })}
				</Text>
			) : null}
		</div>

		{recycled ? null : (
			<>
				<div className="vulnhub-rating">
				<Text type="secondary">{t("等级")}</Text>
				<Select
					size="small"
					value={severity}
					onChange={(value) => setSeverity(value as SentinelVulnSeverity)}
					onBlur={commitRating}
					style={{ width: 112 }}
					options={SENTINEL_VULN_SEVERITIES.map((candidate) => ({
						value: candidate,
						label: SENTINEL_VULN_SEVERITY_LABELS[candidate],
					}))}
				/>
				<Text type="secondary">CVSS</Text>
				<Input
					size="small"
					className="vulnhub-cvss-input"
					aria-label="CVSS"
					status={cvssValid ? undefined : "error"}
					value={cvss}
					spellCheck={false}
					onChange={(event) => setCvss(event.target.value)}
					onBlur={commitRating}
					onPressEnter={commitRating}
				/>
				{!cvssValid ? <Text type="danger">{t("CVSS 需要 0.0-10.0")}</Text> : null}
				{cvssValid && severityForScore(parsedCvss) !== severity ? (
					<Text type="warning">
						{t("分数对应「{severity}」，与所选等级不一致", {
							severity: SENTINEL_VULN_SEVERITY_LABELS[severityForScore(parsedCvss)],
						})}
					</Text>
				) : null}
				</div>

				<Input
					className="vulnhub-note"
					value={note}
					placeholder={t("复核备注（回车提交，追加到时间线）…")}
					spellCheck={false}
					onChange={(event) => setNote(event.target.value)}
					onPressEnter={submitNote}
				/>
			</>
		)}

			{/* Every pane is rendered from the start rather than on its first view: they
			    are a few text blocks, and the detail then reads the same in a static
			    render, which is what the hub's tests look at. */}
			<Tabs
				className="vulnhub-tabs"
				activeKey={tab}
				onChange={(key) => setTab(key as VulnDetailTab)}
				items={[
					{
						key: "info",
						label: t("漏洞信息"),
						forceRender: true,
						children: (
							<>
								<Section title={t("漏洞详情")}>
									{vuln.description ? <pre className="vulnhub-pre">{vuln.description}</pre> : <Missing />}
								</Section>
								<Section title={t("复现步骤")}>
									{vuln.repro ? <pre className="vulnhub-pre">{vuln.repro}</pre> : <Missing />}
								</Section>
								<Section title={t("修复建议")}>
									{vuln.remediation ? <pre className="vulnhub-pre">{vuln.remediation}</pre> : <Missing />}
								</Section>
							</>
						),
					},
					{
						key: "repro",
						label: t("漏洞复现"),
						forceRender: true,
						children: (
							<>
								<Section
									title={t("原始数据包")}
									extra={vuln.packet ? <CopyButton text={vuln.packet} label={t("复制数据包")} /> : undefined}
								>
									{vuln.packet ? <pre className="vulnhub-pre">{vuln.packet}</pre> : <Missing />}
								</Section>
								{vuln.poc ? (
									<div ref={pocRef}>
										<Section
											title={t("一键复现 POC")}
											extra={
												<Space size={4}>
													<CopyButton text={vuln.poc.script} label={t("复制脚本")} />
													<Button
														icon={<DownloadOutlined />}
														onClick={() => {
															if (!vuln.poc) return;
															const url = URL.createObjectURL(
																new Blob([vuln.poc.script], { type: "text/plain;charset=utf-8" }),
															);
															const link = document.createElement("a");
															link.href = url;
															link.download = vuln.poc.filename;
															document.body.appendChild(link);
															link.click();
															link.remove();
															window.setTimeout(() => URL.revokeObjectURL(url), 1000);
														}}
													>
														{t("下载 POC")}
													</Button>
													{runnable ? (
														<Button type="primary" icon={<CodeOutlined />} onClick={runnable.onRun}>
															{t("在终端中运行")}
														</Button>
													) : null}
												</Space>
											}
										>
											{runnable?.last ? (
												<PocLastRun last={runnable.last} onViewOutput={runnable.onViewOutput} onRerun={runnable.onRun} />
											) : null}
											<div className="vulnhub-poc">
												<div className="vulnhub-poc__block">
													<Text code className="vulnhub-poc__label">{vuln.poc.filename}</Text>
													<pre className="vulnhub-pre">{vuln.poc.script}</pre>
												</div>
												<div className="vulnhub-poc__block">
													<Text className="vulnhub-poc__label">{t("执行命令")}</Text>
													<pre className="vulnhub-pre">{vuln.poc.command}</pre>
												</div>
												<div className="vulnhub-poc__block">
													<Text className="vulnhub-poc__label">{t("成功判定")}</Text>
													<pre className="vulnhub-pre">{vuln.poc.successCriteria}</pre>
												</div>
												{/* The agent's own output, as submitted. It is named for when it was
												    taken, so that it is not mistaken for what a run prints now. */}
												<div className="vulnhub-poc__block">
													<Text className="vulnhub-poc__label">{t("提交时输出")}</Text>
													<pre className="vulnhub-pre">{vuln.poc.output}</pre>
												</div>
											</div>
										</Section>
									</div>
								) : (
									<Alert type="info" showIcon title={t("历史记录未提供一键复现 POC")} />
								)}
							</>
						),
					},
					{
						key: "other",
						label: t("其他"),
						forceRender: true,
						children: (
							<>
								<Section title={t("证据")}>
									{vuln.evidence.length > 0 ? (
										<div className="vulnhub-evidence-list">
											{vuln.evidence.map((item, index) => (
												<EvidenceBlock
													key={`${item.kind}-${item.path ?? item.command ?? index}`}
													item={item}
													index={index}
													preview={preview}
													onPreview={onPreview}
												/>
											))}
										</div>
									) : (
										<Missing />
									)}
								</Section>
								<Section title={t("参考")}>
									{vuln.references && vuln.references.length > 0 ? (
										<ul className="vulnhub-refs">
											{vuln.references.map((reference) => (
												<li key={reference}>{reference}</li>
											))}
										</ul>
									) : (
										<Missing />
									)}
								</Section>
								<Section title={t("处理时间线")}>
									<Timeline
										items={vuln.notes.map((entry, index) => ({
											key: `${entry.at}-${index}`,
											children: (
												<div className="vulnhub-timeline__row">
													<Text type="secondary" className="vulnhub-timeline__at">
														{formatWhen(entry.at)}
													</Text>
													<Text strong>{entry.author}</Text>
													<Text>{entry.text}</Text>
												</div>
											),
										}))}
									/>
								</Section>
							</>
						),
					},
				]}
			/>
		</div>
	);
}

/** The detail surface: the same content inside the drawer the page opens. */
export function VulnDetail(props: Omit<Parameters<typeof VulnDetailBody>[0], "vuln"> & {
	vuln: SentinelVulnerability | null;
	loading: boolean;
	error: string | null;
	onRetry: () => void;
}) {
	return (
		<Drawer open size={780} title={t("漏洞详情")} onClose={props.onClose} destroyOnHidden className="vulnhub-drawer">
			{props.loading ? (
				<div role="status" aria-label={getLanguage() === "en" ? "Loading finding details" : "正在加载漏洞详情"}>
					<Skeleton active paragraph={{ rows: 8 }} />
				</div>
			) : props.error ? (
				<Alert type="error" showIcon title={props.error} action={<Button onClick={props.onRetry}>{t("重试")}</Button>} />
			) : props.vuln ? <VulnDetailBody {...props} vuln={props.vuln} key={props.vuln.id} /> : null}
		</Drawer>
	);
}
