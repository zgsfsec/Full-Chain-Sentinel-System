import { BuildOutlined, ContainerOutlined, MessageOutlined } from "@ant-design/icons";
import type { TableColumnsType } from "antd";
import { Badge, Button, Card, Progress, Skeleton, Table, Tag, Typography } from "antd";
import { getLanguage, t } from "../i18n.ts";
import { ProjectEgressIp } from "../shell/ProjectEgressIp.tsx";
import { ProjectSwitcher } from "../shell/ProjectSwitcher.tsx";
import type {
	SentinelEngine,
	SentinelGateDecision,
	SentinelMode,
	SentinelPageId,
	SentinelProjectInfo,
	SentinelProxyConfigView,
	SentinelVulnStats,
	SentinelVulnSummary,
	SessionInfoView,
} from "../types.ts";
import {
	SENTINEL_GATE_DECISION_LABELS,
	SENTINEL_MODE_LABELS,
	SENTINEL_VULN_SEVERITIES,
	SENTINEL_VULN_SEVERITY_LABELS,
} from "../types.ts";
import { type MetricItem, MetricStrip } from "../ui/MetricStrip.tsx";
import { Page } from "../ui/Page.tsx";
import { approvalLabel, DECISION_COLORS } from "./GateAuditPage.tsx";
import { ReviewChip, SEVERITY_COLORS } from "./VulnPage.tsx";
import "./dashboard.css";

const { Text } = Typography;
const tx = (zh: string, en: string) => (getLanguage() === "en" ? en : zh);

/** How many rows each of the two streams shows; the pages behind them hold the rest. */
const STREAM_LIMIT = 10;

/** The mode tag's colour, one per execution mode. */
const MODE_COLORS: Record<SentinelMode, string> = {
	review: "default",
	ai: "purple",
	auto: "blue",
	"rule-block": "gold",
	"rule-ai": "gold",
	"rule-ask": "gold",
};

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

/** Today and yesterday read as a clock; anything older carries its date. */
function formatWhen(value: string | number): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return "—";
	const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
	const now = new Date();
	if (date.toDateString() === now.toDateString()) return clock;
	const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
	if (date.toDateString() === yesterday.toDateString()) return `${tx("昨天", "Yesterday")} ${clock}`;
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

/**
 * The two streams are tables, so every cell is one line: the text is cut off and
 * the full value lives in the title (see 「One line per table cell」 in app.css).
 * Fixed column widths plus `tableLayout="fixed"` are what make the ellipsis work.
 */
const vulnColumns: TableColumnsType<SentinelVulnSummary> = [
	{
		title: t("编号"),
		dataIndex: "label",
		key: "label",
		width: 96,
		render: (value: string) => (
			<span className="dashboard__cell dashboard__mono" title={value}>
				{value}
			</span>
		),
	},
	{
		title: t("标题"),
		dataIndex: "title",
		key: "title",
		width: 320,
		ellipsis: { showTitle: true },
		render: (value: string, row: SentinelVulnSummary) => {
			const detail = [row.target, row.category, formatWhen(row.createdAt)].filter(Boolean).join(" · ");
			return (
				<span className="dashboard__cell" title={`${value}｜${detail}`}>
					{value}
					<Text type="secondary">{` · ${detail}`}</Text>
				</span>
			);
		},
	},
	{
		title: tx("严重度", "Severity"),
		key: "severity",
		width: 104,
		render: (_, row) => (
			<Tag color={SEVERITY_COLORS[row.severity]} variant="filled">
				{SENTINEL_VULN_SEVERITY_LABELS[row.severity]} {row.cvss.toFixed(1)}
			</Tag>
		),
	},
	{
		title: t("评审"),
		key: "review",
		width: 88,
		render: (_, row) => <ReviewChip review={row.review} />,
	},
];

const commandColumns: TableColumnsType<SentinelGateDecision> = [
	{
		title: t("时间"),
		key: "at",
		width: 96,
		render: (_, row) => <span className="dashboard__cell">{formatWhen(row.at)}</span>,
	},
	{
		title: t("命令"),
		dataIndex: "command",
		key: "command",
		width: 300,
		ellipsis: { showTitle: true },
		render: (value: string) => (
			<span className="dashboard__cell dashboard__mono" title={value}>
				{value}
			</span>
		),
	},
	{
		title: t("方式"),
		key: "approval",
		width: 96,
		render: (_, row) => <Tag variant="filled">{approvalLabel(row)}</Tag>,
	},
	{
		/* The verdict and the reason share a column: a red tag, then why it was blocked. */
		title: t("判定"),
		key: "decision",
		width: 160,
		render: (_, row) => {
			const reason = row.reason ?? (row.decision === "failed" ? row.error : undefined);
			return (
				<div className="dashboard__verdict">
					<Tag color={DECISION_COLORS[row.decision]} variant="filled">
						{SENTINEL_GATE_DECISION_LABELS[row.decision]}
					</Tag>
					{reason ? (
						<Text
							type={row.decision === "block" ? "danger" : "secondary"}
							className="dashboard__cell dashboard__verdict-reason"
							title={tx(`原因：${reason}`, `Reason: ${reason}`)}
						>
							{reason}
						</Text>
					) : null}
				</div>
			);
		},
	},
];

export interface DashboardPageProps {
	project: SentinelProjectInfo | null;
	/** Every project: the page title is the switcher, so this page is where a project changes. */
	projects: SentinelProjectInfo[];
	proxyConfig: SentinelProxyConfigView;
	/** A run owns the container; creating or switching stays allowed but is explained. */
	busy: boolean;
	mode: SentinelMode;
	connected: boolean;
	sessions: SessionInfoView[];
	runningSessions: string[];
	engines: SentinelEngine[];
	pendingApprovals: number;
	vulnStats: SentinelVulnStats;
	/** The project's findings, newest first; the page shows the first ten. */
	vulns: SentinelVulnSummary[];
	/** The project's latest judgments, newest first, AI and automatic together. */
	gateDecisions: SentinelGateDecision[];
	loading: boolean;
	onNavigate: (page: SentinelPageId) => void;
	onOpenSession: (path: string) => void;
	onSwitchProject: (id: string) => void;
	onCreateProject: (name: string, proxyId?: string | null, proxyNode?: string) => Promise<string | null>;
	onManageProjects: () => void;
}

export function DashboardPage({
	project,
	projects,
	proxyConfig,
	busy,
	mode,
	connected,
	sessions,
	runningSessions,
	engines,
	pendingApprovals,
	vulnStats,
	vulns,
	gateDecisions,
	loading,
	onNavigate,
	onOpenSession,
	onSwitchProject,
	onCreateProject,
	onManageProjects,
}: DashboardPageProps) {
	const projectEngines = engines.filter((engine) => engine.projectId === project?.id);
	const runningTasks = projectEngines.flatMap((engine) =>
		engine.tasks.filter((task) => task.status === "running").map((task) => ({ task, engine })),
	);
	const projectSessionIds = new Set(sessions.map((session) => session.id));
	const runningIds = new Set([
		...runningSessions.filter((id) => projectSessionIds.has(id)),
		...runningTasks.flatMap(({ task }) => (task.sessionId ? [task.sessionId] : [])),
	]);
	const runningCount = runningIds.size + runningTasks.filter(({ task }) => !task.sessionId).length;
	const recent = [...sessions].sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified)).slice(0, 6);
	const projectRunning = project?.state === "running";
	const summary = !project
		? tx(
				"选择或创建项目，开始管理测试任务与证据。",
				"Select or create a project to manage testing tasks and evidence.",
			)
		: !projectRunning
			? tx(
					"项目容器尚未运行，前往项目页启动后继续测试。",
					"Start the project container on the Projects page to continue testing.",
				)
			: pendingApprovals > 0
				? tx(
						"有命令正在等待审批，进入对话查看并处理。",
						"Commands are waiting for approval. Open conversations to review them.",
					)
				: runningCount > 0
					? tx(
							"测试任务正在运行，可继续查看进展与收集的证据。",
							"Testing is in progress. Follow the active tasks and collected evidence.",
						)
					: tx(
							"从一条测试指令开始，或继续最近的会话。",
							"Start with a testing instruction, or continue a recent conversation.",
						);

	const sessionById = new Map(sessions.map((session) => [session.id, session]));
	const taskSessionIds = new Set(runningTasks.flatMap(({ task }) => (task.sessionId ? [task.sessionId] : [])));
	/** What is running right now: engine tasks first, then conversations of their own. */
	const activeRows = [
		...runningTasks.map(({ task, engine }) => {
			const session = task.sessionId ? sessionById.get(task.sessionId) : undefined;
			const kind = tx("工程成员", "Engine member");
			return {
				key: `task:${task.id}`,
				name: task.title,
				meta: task.startedAt
					? `${kind} · ${formatWhen(task.startedAt)} ${tx("开始", "started")}`
					: `${kind} · ${engine.name}`,
				path: session?.path ?? null,
			};
		}),
		...sessions
			.filter((session) => runningIds.has(session.id) && !taskSessionIds.has(session.id))
			.map((session) => ({
				key: `session:${session.path}`,
				name: session.name || session.firstMessage.slice(0, 60) || t("未命名会话"),
				meta: `${t("对话")} · ${tx(`${session.messageCount} 条消息`, `${session.messageCount} messages`)}`,
				path: session.path,
			})),
	].slice(0, 6);

	const latestAt = Math.max(
		0,
		...sessions.map((session) => Date.parse(session.modified) || 0),
		...gateDecisions.map((decision) => decision.at),
		...vulns.map((vuln) => Date.parse(vuln.updatedAt) || 0),
	);
	const metricItems: MetricItem[] = [
		{ label: tx("运行中任务", "Running tasks"), value: loading ? "—" : runningCount },
		{
			label: tx("待审批", "Pending approvals"),
			value: loading ? "—" : pendingApprovals,
			...(pendingApprovals > 0 && !loading ? { tone: "warning" as const } : {}),
		},
		{ label: t("漏洞"), value: loading ? "—" : vulnStats.total },
		{ label: t("会话"), value: loading ? "—" : sessions.length },
	];

	return (
		<Page
			className="dashboard"
			title={
				project ? (
					<ProjectSwitcher
						projects={projects}
						activeProject={project}
						busy={busy}
						proxyConfig={proxyConfig}
						onSwitch={onSwitchProject}
						onCreate={onCreateProject}
						onManage={onManageProjects}
					/>
				) : (
					t("授权渗透测试工作台")
				)
			}
			description={loading ? tx("正在读取项目状态…", "Loading project status…") : summary}
			extra={
				<>
					<Button
						type="primary"
						icon={projectRunning ? <MessageOutlined /> : <ContainerOutlined />}
						disabled={loading}
						onClick={() => onNavigate(projectRunning ? "chat" : "projects")}
					>
						{projectRunning ? tx("进入对话", "Open conversations") : tx("管理项目", "Manage projects")}
					</Button>
					<Button icon={<BuildOutlined />} disabled={loading || !project} onClick={() => onNavigate("engine")}>
						{tx("查看工程", "View engines")}
					</Button>
				</>
			}
		>
			{project ? (
				<div className="dashboard__project-meta">
					{connected ? <Tag color={MODE_COLORS[mode]}>{SENTINEL_MODE_LABELS[mode]}</Tag> : null}
					<Badge
						status={loading ? "default" : projectRunning ? "success" : "warning"}
						text={
							loading
								? t("加载中…")
								: projectRunning
									? tx("容器运行中", "Container running")
									: tx("容器未运行", "Container stopped")
						}
					/>
					<code title={project.container || project.cwd}>{project.container || project.cwd}</code>
					<span className="dashboard__meta-sep" aria-hidden="true">
						·
					</span>
					<ProjectEgressIp key={project.id} projectId={project.id} connected={connected} />
				</div>
			) : null}

			<MetricStrip
				items={metricItems}
				note={latestAt > 0 ? tx(`更新于 ${formatWhen(latestAt)}`, `Updated ${formatWhen(latestAt)}`) : undefined}
			/>

			<div className="dashboard__cols dashboard__cols--3">
				<Card size="small" title={tx("运行状态", "Runtime")}>
					{loading ? (
						<Skeleton active paragraph={{ rows: 2 }} />
					) : (
						<div className="dashboard__fill">
							{activeRows.length > 0 ? (
								activeRows.map((row) => (
									<Button
										key={row.key}
										type="text"
										block
										className="dashboard__active-row"
										onClick={() => (row.path ? onOpenSession(row.path) : onNavigate("engine"))}
									>
										<Badge status="processing" />
										<span className="dashboard__active-body">
											<span className="dashboard__active-name" title={row.name}>
												{row.name}
											</span>
											<Text type="secondary" className="dashboard__active-meta">
												{row.meta}
											</Text>
										</span>
									</Button>
								))
							) : (
								<Text type="secondary">
									{runningCount > 0
										? tx(
												"工程成员正在运行，可前往工程查看详情。",
												"Engine members are running. Open engines for details.",
											)
										: tx("当前没有运行中的任务。", "No tasks are running.")}
								</Text>
							)}
							<div className="dashboard__card-foot">
								<Text type="secondary">
									{t("工程")} {projectEngines.length}
								</Text>
								<Button type="link" size="small" onClick={() => onNavigate("engine")}>
									{tx("查看工程", "View engines")}
								</Button>
							</div>
						</div>
					)}
				</Card>

				<Card size="small" title={tx("最近会话", "Recent conversations")}>
					{loading ? (
						<Skeleton active paragraph={{ rows: 4 }} />
					) : recent.length === 0 ? (
						<div className="dashboard__empty">
							<Text type="secondary">
								{tx(
									"在对话中输入目标和测试范围，执行过程与证据会保存在当前项目。",
									"Enter a target and testing scope in a conversation. Execution history and evidence are saved to this project.",
								)}
							</Text>
							<Button disabled={loading} onClick={() => onNavigate(projectRunning ? "chat" : "projects")}>
								{projectRunning ? tx("进入对话", "Open conversations") : tx("管理项目", "Manage projects")}
							</Button>
						</div>
					) : (
						<div className="dashboard__fill">
							{recent.map((session) => {
								const name = session.name || session.firstMessage.slice(0, 60) || t("未命名会话");
								const meta = `${session.engine?.engineName ?? t("对话")} · ${tx(
									`${session.messageCount} 条消息`,
									`${session.messageCount} messages`,
								)}`;
								const modified = new Date(session.modified);
								return (
									<button
										key={session.path}
										type="button"
										className="dashboard__session"
										onClick={() => onOpenSession(session.path)}
									>
										<span className="dashboard__session-name" title={name}>
											{name}
										</span>
										{runningIds.has(session.id) ? (
											<Tag color="processing" variant="filled">
												{tx("运行中", "Running")}
											</Tag>
										) : null}
										<Text type="secondary" className="dashboard__session-meta" title={meta}>
											{meta}
										</Text>
										<time
											className="dashboard__session-time"
											dateTime={Number.isNaN(modified.getTime()) ? undefined : modified.toISOString()}
										>
											{formatWhen(session.modified)}
										</time>
									</button>
								);
							})}
							<div className="dashboard__card-foot">
								<Text type="secondary">{t("共 {count} 个会话", { count: sessions.length })}</Text>
								<Button type="link" size="small" onClick={() => onNavigate("chat")}>
									{tx("查看全部", "View all")}
								</Button>
							</div>
						</div>
					)}
				</Card>

				<Card size="small" title={tx("漏洞分布", "Findings by severity")}>
					{loading ? (
						<Skeleton active paragraph={{ rows: 4 }} />
					) : (
						<div className="dashboard__fill">
							<div className="dashboard__severity">
								{SENTINEL_VULN_SEVERITIES.map((severity) => (
									<div key={severity} className="dashboard__severity-row">
										<Tag color={SEVERITY_COLORS[severity]} variant="filled">
											{SENTINEL_VULN_SEVERITY_LABELS[severity]}
										</Tag>
										<Progress
											percent={
												vulnStats.total ? (vulnStats.bySeverity[severity] / vulnStats.total) * 100 : 0
											}
											showInfo={false}
											size="small"
										/>
										<Text type="secondary" className="dashboard__severity-count">
											{vulnStats.bySeverity[severity]}
										</Text>
									</div>
								))}
							</div>
							{vulnStats.total === 0 ? (
								<Text type="secondary">
									{tx(
										"暂无漏洞记录，测试发现会在这里按等级汇总。",
										"No findings recorded yet. Testing results will appear here by severity.",
									)}
								</Text>
							) : null}
							<div className="dashboard__card-foot">
								<Text type="secondary">{t("共 {count} 个", { count: vulnStats.total })}</Text>
								<Text type="secondary">{t("已确认 {count}", { count: vulnStats.byStatus.confirmed })}</Text>
							</div>
						</div>
					)}
				</Card>
			</div>

			<div className="dashboard__cols dashboard__cols--2">
				<Card
					size="small"
					title={tx("Agent 提交的漏洞", "Agent-submitted findings")}
					extra={
						<Button type="link" size="small" onClick={() => onNavigate("vulns")}>
							{tx("查看全部", "View all")}
						</Button>
					}
				>
					<Table
						rowKey="id"
						size="small"
						tableLayout="fixed"
						loading={loading}
						columns={vulnColumns}
						dataSource={vulns.slice(0, STREAM_LIMIT)}
						pagination={false}
						scroll={{ x: 608 }}
						locale={{ emptyText: tx("暂无漏洞记录", "No findings yet") }}
					/>
				</Card>
				<Card
					size="small"
					title={tx("审批命令", "Command approvals")}
					extra={
						<Button type="link" size="small" onClick={() => onNavigate("gates")}>
							{tx("查看全部", "View all")}
						</Button>
					}
				>
					<Table
						rowKey="id"
						size="small"
						tableLayout="fixed"
						loading={loading}
						columns={commandColumns}
						dataSource={gateDecisions.slice(0, STREAM_LIMIT)}
						pagination={false}
						scroll={{ x: 652 }}
						locale={{ emptyText: tx("暂无审批命令", "No judged commands yet") }}
					/>
				</Card>
			</div>
		</Page>
	);
}
