/**
 * 工程模式页面：工程列表 → 工程看板。
 *
 * Visual language follows the console: light page cards with ws-panel headers,
 * data-table rows for the engine list and the task board, tag badges for
 * statuses, and dark blocks only for terminal output. Commander and tasks use separate full-width tabs,
 * with secondary configuration in drawers. Task details open in a modal.
 */

import {
	ApartmentOutlined,
	DownOutlined,
	FileTextOutlined,
	PlusOutlined,
	ReadOutlined,
	SettingOutlined,
	SplitCellsOutlined,
	WarningOutlined,
} from "@ant-design/icons";
import type { TableColumnType, TableColumnsType, UploadFile } from "antd";
import {
	Alert,
	Badge,
	Button,
	Card,
	Checkbox,
	Col,
	Collapse,
	Descriptions,
	Drawer,
	Dropdown,
	Empty,
	Form,
	Input,
	InputNumber,
	Modal,
	Popconfirm,
	Popover,
	Radio,
	Row,
	Segmented,
	Space,
	Steps,
	Switch,
	Table,
	Tabs,
	Tag,
	Tooltip,
	Typography,
} from "antd";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CredentialView } from "../../../src/credential-types.ts";
import type { SecurityCheckRuleSummary } from "../../../src/security-check-types.ts";
import { buildSplitCreateInputs, composeTeamBrief, engineTargetText, splitTaskLines } from "../engine-targets.ts";
import { optimizeTaskBrief } from "../engine-brief-api.ts";
import { getLanguage, t } from "../i18n.ts";
import { securityCheckRequest } from "../security-check-api.ts";
import type {
	SentinelDoctrineView,
	SentinelEngine,
	SentinelEngineCapabilities,
	SentinelEngineCreateInput,
	SentinelEngineGateMode,
	SentinelEngineGroup,
	SentinelEngineLimits,
	SentinelEngineSchedule,
	SentinelEngineScheduleAction,
	SentinelEngineScheduleInput,
	SentinelEngineTask,
	SentinelEngineTaskStatus,
	SentinelPresetView,
	SentinelProjectInfo,
	SentinelRuleMode,
	SentinelSubagentEvent,
	SentinelSwarmBoardSnapshot,
	SentinelSwarmLocalBoard,
	SentinelSwarmMember,
} from "../types.ts";
import { isRuleMode } from "../types.ts";
import { Page } from "../ui/Page.tsx";
import type { UploadedFile } from "../uploads.ts";
import { CommanderFeed } from "./EngineCommander.tsx";
import {
	EngineGroupBatchBar,
	EngineGroupDetail,
	engineGroupCounts,
	engineGroupPendingStart,
	engineGroupSelectionColumn,
	engineGroupStatusColor,
	engineGroupStatusLabel,
	useEngineGroupSelection,
} from "./EngineGroupView.tsx";
import { EngineTargetFiles } from "./EngineTargetFiles.tsx";
import { MarkdownText } from "./MessageView.tsx";
import {
	type ReportTemplateChoice,
	ReportTemplatePicker,
	reportKindLabel,
	reportKindOf,
} from "./ReportTemplateSelect.tsx";
import { SecurityCheckCredentials } from "./SecurityCheckCredentials.tsx";
import { EngineTabs, SecurityCheckRules } from "./SecurityChecksPage.tsx";
import { SwarmArtifactDrawer } from "./SwarmArtifactDrawer.tsx";
import { SwarmBoardView } from "./SwarmBoardView.tsx";
import { SwarmCanvas } from "./SwarmCanvas.tsx";
import { SwarmLocalBoardDrawer } from "./SwarmLocalBoardDrawer.tsx";
import { SwarmMembersView } from "./SwarmMembersView.tsx";
import { TaskExecution } from "./TaskExecution.tsx";
import "./doctrine-manager.css";
import "./engine-workspace.css";

export { TeamGoalDetail } from "./EngineTeamGoal.tsx";

const { Text, Title } = Typography;

const TASK_STATUS_LABELS: Record<SentinelEngineTaskStatus, string> = {
	queued: t("排队中"),
	running: t("运行中"),
	done: t("已完成"),
	failed: t("失败"),
	blocked: t("已阻塞"),
	aborted: t("已中止"),
	paused: t("已暂停"),
};

const TASK_STATUS_CLASS: Record<SentinelEngineTaskStatus, string> = {
	queued: "tag-queued",
	running: "tag-running",
	done: "tag-done",
	failed: "tag-failed",
	blocked: "tag-blocked",
	aborted: "tag-aborted",
	paused: "tag-paused",
};

const ENGINE_STATUS_LABELS: Record<SentinelEngine["status"], string> = {
	queued: t("排队中"),
	scheduled: t("已计划"),
	running: t("运行中"),
	paused: t("已暂停"),
	completed: t("已完成"),
	stopped: t("已终止"),
};

const ENGINE_STATUS_CLASS: Record<SentinelEngine["status"], string> = {
	queued: "tag-queued",
	scheduled: "tag-scheduled",
	running: "tag-running",
	paused: "tag-paused",
	completed: "tag-done",
	stopped: "tag-stopped",
};

/** antd Tag colours for the same states, used by the antd list view. */
const ENGINE_STATUS_COLORS: Record<SentinelEngine["status"], string> = {
	queued: "blue",
	scheduled: "blue",
	running: "processing",
	paused: "orange",
	completed: "green",
	stopped: "default",
};

/** A manually saved run waits paused before it ever starts: no startedAt and no schedule. */
export function enginePendingStart(engine: SentinelEngine): boolean {
	return (
		engine.architecture === "swarm" &&
		engine.status === "paused" &&
		engine.startedAt === null &&
		!engine.schedule &&
		engine.groupId == null
	);
}

/** The status shown to the operator: an unstarted manual run reads as pending, not paused. */
export function engineStatusLabel(engine: SentinelEngine): string {
	return enginePendingStart(engine) ? t("待启动") : ENGINE_STATUS_LABELS[engine.status];
}

function engineStatusColor(engine: SentinelEngine): string {
	return enginePendingStart(engine) ? "blue" : ENGINE_STATUS_COLORS[engine.status];
}

function formatDuration(ms: number): string {
	const minutes = Math.floor(ms / 60000);
	if (minutes < 60) return t("{minutes} 分钟", { minutes });
	return t("{hours} 小时 {rest} 分", { hours: Math.floor(minutes / 60), rest: minutes % 60 });
}

function engineProgressText(engine: SentinelEngine): string {
	if (engine.architecture === "swarm") {
		const teamCount = engine.members.filter(
			(member) => member.role !== "coordinator" && member.status !== "removed",
		).length;
		const working = engine.members.filter(
			(member) => member.role !== "coordinator" && member.status === "working",
		).length;
		const approved = engine.assignments.filter((assignment) => assignment.status === "approved").length;
		const totalAssign = engine.assignments.filter((assignment) => assignment.status !== "cancelled").length;
		const parts = [
			`${teamCount} 成员`,
			working > 0 ? `${working} 工作中` : "",
			totalAssign > 0 ? `分工 ${approved}/${totalAssign}` : "",
			engine.postCount > 0 ? `${engine.postCount} 黑板` : "",
		].filter(Boolean);
		return parts.join(" · ") || "—";
	}
	const done = engine.tasks.filter((task) => task.status === "done").length;
	const failed = engine.tasks.filter((task) => ["failed", "blocked"].includes(task.status)).length;
	const parts = [
		t("{count} 完成", { count: done }),
		failed > 0 ? t("{count} 失败", { count: failed }) : "",
	].filter(Boolean);
	return parts.join(" · ") || "—";
}

function engineSubmittedCount(engine: SentinelEngine): number {
	return engine.architecture === "swarm"
		? engine.members.reduce((sum, member) => sum + member.vulns, 0)
		: engine.tasks.reduce((sum, task) => sum + task.vulns, 0);
}

function formatUsage(total: number | null | undefined): string {
	if (!total) return "—";
	if (total < 1000) return String(total);
	if (total < 1_000_000) return `${(total / 1000).toFixed(1)}k`;
	return `${(total / 1_000_000).toFixed(1)}M`;
}

const SCHEDULE_PHASE_LABELS: Record<SentinelEngineSchedule["phase"], string> = {
	waiting_start: t("等待开始"),
	running: t("计划运行中"),
	paused: t("计划暂停中"),
	finished: t("计划已结束"),
};

const SCHEDULE_FINISH_LABELS: Record<NonNullable<SentinelEngineSchedule["finishedReason"]>, string> = {
	completed: t("工程已完成，后续计划取消"),
	deadline: t("到达最晚停止时间，工程未完成，已暂停"),
	manual: t("操作员手动操作，后续计划已停用"),
	canceled: t("计划已取消"),
	start_failed: t("定时启动或恢复失败，计划已停用"),
	missed: t("错过开始时间超过 10 分钟，计划未自动补跑"),
	restart: t("服务重启，计划已停用，等待操作员继续"),
};

const SCHEDULE_ACTION_LABELS: Record<SentinelEngineScheduleAction, string> = {
	start: t("启动"),
	pause: t("暂停"),
	resume: t("恢复"),
	deadline: t("最晚停止"),
};

function browserTimezone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function formatZonedDateTime(at: number, timezone: string): string {
	try {
		const parts = new Intl.DateTimeFormat("en-US", {
			timeZone: timezone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
			hourCycle: "h23",
		}).formatToParts(new Date(at));
		const value = (type: Intl.DateTimeFormatPartTypes): string =>
			parts.find((part) => part.type === type)?.value ?? "";
		return `${value("year")}-${value("month")}-${value("day")} ${value("hour")}:${value("minute")}`;
	} catch {
		return new Date(at).toLocaleString("zh-CN", { hour12: false });
	}
}

function toLocalInputValue(at: number): string {
	const date = new Date(at);
	const pad = (value: number): string => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseLocalInput(value: string): number | null {
	if (!value) return null;
	const at = new Date(value).getTime();
	return Number.isFinite(at) ? at : null;
}

interface ScheduleDraft {
	startAt: string;
	repeatDaily: boolean;
	pauseEnabled: boolean;
	pauseAt: string;
	resumeAt: string;
	deadlineEnabled: boolean;
	deadlineAt: string;
}

function emptyScheduleDraft(now = Date.now()): ScheduleDraft {
	const start = now + 30 * 60_000;
	return {
		startAt: toLocalInputValue(start),
		repeatDaily: false,
		pauseEnabled: false,
		pauseAt: toLocalInputValue(start + 4 * 60 * 60_000),
		resumeAt: toLocalInputValue(start + 8 * 60 * 60_000),
		deadlineEnabled: false,
		deadlineAt: toLocalInputValue(start + 10 * 60 * 60_000),
	};
}

function draftFromSchedule(schedule: SentinelEngineSchedule): ScheduleDraft {
	return {
		startAt: toLocalInputValue(schedule.startAt),
		repeatDaily: schedule.repeatDaily,
		pauseEnabled: schedule.pauseAt !== null,
		pauseAt: schedule.pauseAt !== null ? toLocalInputValue(schedule.pauseAt) : "",
		resumeAt: schedule.resumeAt !== null ? toLocalInputValue(schedule.resumeAt) : "",
		deadlineEnabled: schedule.deadlineAt !== null,
		deadlineAt: schedule.deadlineAt !== null ? toLocalInputValue(schedule.deadlineAt) : "",
	};
}

function parseScheduleDraft(draft: ScheduleDraft): { schedule?: SentinelEngineScheduleInput; error?: string } {
	const startAt = parseLocalInput(draft.startAt);
	if (startAt === null) return { error: t("请选择开始时间") };
	if (startAt <= Date.now()) return { error: t("开始时间必须晚于当前时间") };
	const pauseAt = draft.pauseEnabled ? parseLocalInput(draft.pauseAt) : null;
	const resumeAt = draft.pauseEnabled ? parseLocalInput(draft.resumeAt) : null;
	if (draft.pauseEnabled && (pauseAt === null || resumeAt === null)) {
		return { error: t("请同时填写暂停时间和恢复时间") };
	}
	if (pauseAt !== null && pauseAt <= startAt) return { error: t("暂停时间必须晚于开始时间") };
	if (pauseAt !== null && resumeAt !== null && resumeAt <= pauseAt) {
		return { error: t("恢复时间必须晚于暂停时间") };
	}
	const deadlineAt = draft.deadlineEnabled ? parseLocalInput(draft.deadlineAt) : null;
	if (draft.deadlineEnabled && deadlineAt === null) return { error: t("请选择最晚停止时间") };
	const lastStep = resumeAt ?? pauseAt ?? startAt;
	if (deadlineAt !== null && deadlineAt <= lastStep) {
		return { error: t("最晚停止时间必须晚于最后一次计划动作") };
	}
	return {
		schedule: {
			timezone: browserTimezone(),
			startAt,
			repeatDaily: draft.repeatDaily,
			pauseAt,
			resumeAt,
			deadlineAt,
		},
	};
}

function nextPlanStep(schedule: SentinelEngineSchedule): { action: SentinelEngineScheduleAction; at: number } | null {
	if (schedule.phase === "finished") return null;
	const candidates: Array<{ action: SentinelEngineScheduleAction; at: number }> = [];
	if (schedule.phase === "waiting_start" && !schedule.applied.includes("start")) {
		candidates.push({ action: "start", at: schedule.startAt });
	}
	if (schedule.phase === "running") {
		if (schedule.pauseAt !== null && !schedule.applied.includes("pause")) {
			candidates.push({ action: "pause", at: schedule.pauseAt });
		}
		if (schedule.deadlineAt !== null && !schedule.applied.includes("deadline")) {
			candidates.push({ action: "deadline", at: schedule.deadlineAt });
		}
	}
	if (schedule.phase === "paused") {
		if (schedule.resumeAt !== null && !schedule.applied.includes("resume")) {
			candidates.push({ action: "resume", at: schedule.resumeAt });
		}
		if (schedule.deadlineAt !== null && !schedule.applied.includes("deadline")) {
			candidates.push({ action: "deadline", at: schedule.deadlineAt });
		}
	}
	return candidates.sort((left, right) => left.at - right.at)[0] ?? null;
}

function formatRemaining(at: number, now: number): string {
	const delta = at - now;
	if (delta <= 0) return t("即将执行");
	const minutes = Math.ceil(delta / 60_000);
	if (minutes < 60) return t("{minutes} 分钟后", { minutes });
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest > 0 ? t("{hours} 小时 {rest} 分钟后", { hours, rest }) : t("{hours} 小时后", { hours });
}

/** What the doctrine editor sends; the hints and defaults are optional. */
interface DoctrineInput {
	/** Present only when editing an existing custom doctrine; omitted creates a new one. */
	id?: string;
	name: string;
	text: string;
	/** Placeholder of the 工程名称 field when this doctrine is picked. */
	nameHint?: string;
	/** Placeholder of the 目标清单 field. */
	targetsHint?: string;
	/** Capabilities a new run starts with when this doctrine is picked. */
	defaultCapabilities?: Partial<SentinelEngineCapabilities>;
}

/** What a new run starts with when this doctrine is picked; a doctrine without defaults starts with nothing. */
function doctrineCapabilities(doctrine: SentinelDoctrineView | undefined): SentinelEngineCapabilities {
	return {
		droid: doctrine?.defaultCapabilities?.droid === true,
		ios: doctrine?.defaultCapabilities?.ios === true,
		credentials: doctrine?.defaultCapabilities?.credentials === true,
		localBoard: true,
		hives: doctrine?.defaultCapabilities?.hives === true,
	};
}

/**
 * The create payload omits `localBoard` so the server applies its default
 * (`SENTINEL_SWARM_LOCAL_BOARD` fallback, otherwise on) instead of the UI
 * forcing it on.
 */
export function capabilitiesForCreate(
	capabilities: SentinelEngineCapabilities,
): Partial<SentinelEngineCapabilities> {
	return {
		droid: capabilities.droid,
		ios: capabilities.ios,
		credentials: capabilities.credentials,
		hives: capabilities.hives === true,
	};
}

export interface EnginePageProps {
	initialBoardId?: string | null;
	/** Which tab an opened run starts on; its usual tab when omitted. */
	initialWorkspaceTab?: string;
	engines: SentinelEngine[];
	/** Task groups of the active project; omitted by callers that never show groups. */
	groups?: SentinelEngineGroup[];
	doctrines: SentinelDoctrineView[];
	presets: SentinelPresetView[];
	onSend: (message: unknown) => void;
	onError: (message: string) => void;
	boards: Record<string, SentinelSwarmBoardSnapshot>;
	commanderEvents: Record<string, SentinelSubagentEvent[]>;
	memberEvents: Record<string, SentinelSubagentEvent[]>;
	/** Read-only private local boards by member id, fetched on demand while the drawer is open. */
	localBoards: Record<string, SentinelSwarmLocalBoard[]>;
	taskEvents: Record<string, SentinelSubagentEvent[]>;
	onOpenBoard: (engineId: string) => void;
	onOpenVuln?: (vulnId: string) => void;
	onOpenAsset?: (assetId: string) => void;
	onOpenMemberEvents: (memberId: string) => void;
	onOpenLocalBoard: (memberId: string) => void;
	onOpenMemberSession: (memberId: string) => void;
	onOpenTaskEvents: (taskId: string) => void;
	onOpenTaskSession: (taskId: string) => void;
	onOpenCommanderEvents: (engineId: string) => void;
	hasProject: boolean;
	project: SentinelProjectInfo | null;
	onSaveDoctrine(input: DoctrineInput): Promise<string | null>;
	judgeAvailable: boolean;
}

type View = "list" | "board" | "create" | "create-team" | "doctrines" | "rules" | "group";

type EngineListRow =
	| { key: string; kind: "group"; group: SentinelEngineGroup }
	| { key: string; kind: "engine"; engine: SentinelEngine };

export function EnginePage(props: EnginePageProps) {
	const [view, setView] = useState<View>(props.initialBoardId ? "board" : "list");
	const [listTab, setListTab] = useState("list");
	const [securityCheck, setSecurityCheck] = useState(false);
	const [boardId, setBoardId] = useState<string | null>(props.initialBoardId ?? null);
	const [groupId, setGroupId] = useState<string | null>(
		() => props.engines.find((engine) => engine.id === props.initialBoardId)?.groupId ?? null,
	);
	const groups = props.groups ?? [];
	const [openTaskId, setOpenTaskId] = useState<string | null>(null);
	const [openMember, setOpenMember] = useState<SentinelSwarmMember | null>(null);
	const [openLocalBoardMember, setOpenLocalBoardMember] = useState<SentinelSwarmMember | null>(null);
	const [openAssignmentId, setOpenAssignmentId] = useState<string | null>(null);
	const [highlightSeq, setHighlightSeq] = useState<number | null>(null);
	/** Which tab of an opened run is shown: the canvas for a Swarm run, the commander's feed for a legacy one. */
	const [workspaceTab, setWorkspaceTab] = useState(
		() =>
			props.initialWorkspaceTab ??
			(props.engines.find((engine) => engine.id === props.initialBoardId)?.architecture === "legacy" ? "commander" : "canvas"),
	);
	const [report, setReport] = useState<{ markdown: string; filename: string } | null>(null);
	const [editingSchedule, setEditingSchedule] = useState(false);
	const [page, setPage] = useState(1);
	const [pageSize, setPageSize] = useState(20);
	const [modalGroupId, setModalGroupId] = useState<string | null>(null);
	const checksList = listTab === "checks";
	const listedEngines = checksList
		? props.engines.filter((engine) => engine.submissionSource === "security-check")
		: props.engines.filter((engine) => !engine.groupId);
	const listedGroups = checksList ? [] : groups;
	const listedRows: EngineListRow[] = [
		...listedGroups.map((group) => ({ key: `group:${group.id}`, kind: "group" as const, group })),
		...listedEngines.map((engine) => ({ key: `engine:${engine.id}`, kind: "engine" as const, engine })),
	];
	const modalGroup = modalGroupId ? (groups.find((item) => item.id === modalGroupId) ?? null) : null;
	const lastPage = Math.max(1, Math.ceil(listedRows.length / pageSize));
	useEffect(() => {
		setPage(1);
	}, [props.project?.id, listTab]);
	useEffect(() => {
		setPage((current) => Math.min(current, lastPage));
	}, [lastPage]);

	const board = useMemo(() => props.engines.find((engine) => engine.id === boardId) ?? null, [props.engines, boardId]);
	const openCommanderEvents = props.onOpenCommanderEvents;
	const openMemberEvents = props.onOpenMemberEvents;
	const openMemberSession = props.onOpenMemberSession;
	const jumpToPost = useCallback((seq: number) => {
		setHighlightSeq(seq);
		setWorkspaceTab("board");
	}, []);
	const talkToCoordinator = useCallback(() => setWorkspaceTab("coordinator"), []);
	const openAssignment = useCallback((assignmentId: string, _artifactId?: string | null) => {
		setOpenAssignmentId(assignmentId);
	}, []);
	const inspectMember = useCallback(
		(member: SentinelSwarmMember) => {
			setOpenMember(member);
			if (!boardId) return;
			if (member.role === "coordinator") openCommanderEvents(boardId);
			else openMemberEvents(member.id);
		},
		[boardId, openCommanderEvents, openMemberEvents],
	);
	const openSession = useCallback((member: SentinelSwarmMember) => openMemberSession(member.id), [openMemberSession]);
	const inspectLocalBoard = useCallback((member: SentinelSwarmMember) => setOpenLocalBoardMember(member), []);
	const scheduleActive = !!board?.schedule && board.schedule.phase !== "finished";
	useEffect(() => {
		if (board?.status !== "scheduled") setEditingSchedule(false);
	}, [board?.status]);

	const openBoard = (id: string) => {
		const target = props.engines.find((engine) => engine.id === id);
		if (target?.groupId) setGroupId(target.groupId);
		setModalGroupId(null);
		setBoardId(id);
		setHighlightSeq(null);
		setOpenAssignmentId(null);
		setOpenMember(null);
		setOpenLocalBoardMember(null);
		setWorkspaceTab(target?.architecture === "legacy" ? "commander" : "canvas");
		setView("board");
	};
	const openGroup = (id: string) => {
		setModalGroupId(null);
		setGroupId(id);
		setView("group");
	};
	const openGroupModal = useCallback((id: string) => {
		setModalGroupId(id);
	}, []);

	const openEventsRef = useRef(props.onOpenCommanderEvents);
	openEventsRef.current = props.onOpenCommanderEvents;
	const openBoardRef = useRef(props.onOpenBoard);
	openBoardRef.current = props.onOpenBoard;
	const openLocalBoardRef = useRef(props.onOpenLocalBoard);
	openLocalBoardRef.current = props.onOpenLocalBoard;
	// The private local board is fetched on demand only while its drawer is open.
	useEffect(() => {
		if (view !== "board" || !boardId || !openLocalBoardMember) return;
		openLocalBoardRef.current(openLocalBoardMember.id);
		const timer = window.setInterval(() => openLocalBoardRef.current(openLocalBoardMember.id), 3000);
		return () => window.clearInterval(timer);
	}, [view, boardId, openLocalBoardMember]);
	// New posts arrive by push; the poll covers what the push does not carry
	// (deliveries and locks) and a connection that came back.
	useEffect(() => {
		if (view !== "board" || !boardId) return;
		openBoardRef.current(boardId);
		const timer = window.setInterval(() => openBoardRef.current(boardId), 3000);
		return () => window.clearInterval(timer);
	}, [view, boardId]);
	// The coordinator's raw events are a whole run's worth of tool calls: they
	// are polled only while something shows them, which for a Swarm run is the
	// conversation with the coordinator.
	const showsCoordinatorEvents =
		board?.architecture === "legacy" || openMember?.role === "coordinator" || workspaceTab === "coordinator";
	useEffect(() => {
		if (view !== "board" || !boardId || !showsCoordinatorEvents) return;
		openEventsRef.current(boardId);
		const timer = window.setInterval(() => openEventsRef.current(boardId), 3000);
		return () => window.clearInterval(timer);
	}, [view, boardId, showsCoordinatorEvents]);

	const send = props.onSend;
	if (view === "group") {
		const group = groups.find((item) => item.id === groupId) ?? null;
		if (!group) {
			return (
				<Page
					title={t("任务组")}
					extra={<Button onClick={() => setView("list")}>{t("← 返回")}</Button>}
				>
					<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("任务组不存在或已删除")} />
				</Page>
			);
		}
		return (
			<EngineGroupDetail
				group={group}
				engines={props.engines}
				onBack={() => setView("list")}
				onOpenBoard={openBoard}
				onSend={send}
			/>
		);
	}
	if (view === "rules") {
		return (
			<Page
				title="检查规则"
				description="管理安全检查使用的规则及同步来源。"
				extra={<Button onClick={() => setView("list")}>返回检查列表</Button>}
			>
				<SecurityCheckRules />
			</Page>
		);
	}

	if (view === "create" || view === "create-team") {
		return (
			<div className="ui-page enginewiz-page">
				<CreateEngineForm
					key={props.project?.id ?? "no-project"}
					doctrines={props.doctrines}
					presets={props.presets}
					hasProject={props.hasProject}
					project={props.project}
					judgeAvailable={props.judgeAvailable}
					securityCheck={view === "create" && securityCheck}
					team={view === "create-team"}
					onSecurityCreated={openBoard}
					onCancel={() => setView("list")}
					onSubmit={(inputs, group) => {
						if (group) {
							send({
								type: "engine_group_create",
								name: group.name,
								concurrency: group.concurrency,
								inputs,
								start: group.start,
							});
						} else {
							for (const input of inputs) send({ type: "engine_create", input });
						}
						setView("list");
					}}
				/>
			</div>
		);
	}

	if (view === "doctrines") {
		return (
			<DoctrineManager
				doctrines={props.doctrines}
				onClose={() => setView("list")}
				onSave={props.onSaveDoctrine}
				onDelete={(id) => send({ type: "delete_doctrine", id })}
			/>
		);
	}

	if (view === "board" && board) {
		const isLegacy = board.architecture === "legacy";
		const conclusionOnly = board.kind === "team" && !board.reportTemplate;
		const scheduled = !isLegacy && board.status === "scheduled";
		const queued = !isLegacy && board.status === "queued";
		const running = !isLegacy && board.status === "running";
		const paused = !isLegacy && board.status === "paused";
		const pendingStart = enginePendingStart(board);
		const active = running || (paused && !pendingStart);
		const boardGroup = board.groupId ? (groups.find((item) => item.id === board.groupId) ?? null) : null;
		const groupTerminal = boardGroup?.status === "completed" || boardGroup?.status === "stopped";
		const groupMembers = board.groupId ? props.engines.filter((engine) => engine.groupId === board.groupId) : [];
		const groupQueuedAhead = queued
			? groupMembers.filter(
					(engine) => engine.status === "queued" && (engine.groupSeq ?? 0) < (board.groupSeq ?? 0),
				).length
			: 0;
		// A stopped team keeps its members, board and sessions, so the operator can
		// pick the work back up; a stopped engagement stays final. A member of a task
		// group cannot be resumed on its own once it or its group has stopped.
		const resumable =
			!isLegacy &&
			!queued &&
			(board.status === "paused"
				? !groupTerminal
				: board.status === "stopped" && board.kind === "team" && !board.groupId);
		const boardSnapshot = props.boards[board.id];
		const posts = boardSnapshot?.posts ?? [];
		const coordinator = board.members.find((member) => member.role === "coordinator") ?? null;
		// A start of 0 is a record from before starts were kept: it never started as far as this says.
		const startedAt = board.startedAt && board.startedAt > 0 ? board.startedAt : null;
		const elapsed = engineElapsedMs(board, Date.now());
		const elapsedText =
			startedAt === null
				? t(" · 尚未启动")
				: elapsed === null
					? ""
					: running
						? t(" · 已运行 {duration}", { duration: formatDuration(elapsed) })
						: t(" · 历时 {duration}", { duration: formatDuration(elapsed) });

		return (
			<Page
				className="engine-workspace"
				title={
					<Space size={8} wrap>
						<Button
							size="small"
							onClick={() => {
								if (board.groupId) {
									setGroupId(board.groupId);
									setView("group");
									return;
								}
								if (board.submissionSource === "security-check") setListTab("checks");
								setView("list");
							}}
						>
							{t("← 返回")}
						</Button>
						{board.name}
						<Tag color={isLegacy ? "default" : board.kind === "team" ? "cyan" : "purple"}>
							{isLegacy ? "旧版只读" : board.kind === "team" ? t("蜂群") : "Swarm"}
						</Tag>
						<Tag color={engineStatusColor(board)} variant="filled">
							{engineStatusLabel(board)}
						</Tag>
						{boardGroup ? (
							<Button
								size="small"
								type="link"
								className="engine-workspace__group-link"
								onClick={() => {
									setGroupId(boardGroup.id);
									setView("group");
								}}
							>
								{t("任务组：{name} · 第 {index} / {total} 个", {
									name: boardGroup.name,
									index: board.groupSeq ?? "—",
									total: groupMembers.length,
								})}
							</Button>
						) : null}
					</Space>
				}
				description={`${board.projectName}${t(" · 创建于 {time}", {
					time: new Date(board.createdAt).toLocaleString("zh-CN", { hour12: false }),
				})}${elapsedText}`}
				extra={
					<Space size={6} wrap>
						<Button size="small" onClick={() => send({ type: "engine_report_snapshot", id: board.id })}>
							{t("进度快照")}
						</Button>
						{board.report ? (
							<Space.Compact size="small">
								<Button
									onClick={() =>
										setReport({
											markdown: board.report ?? "",
											filename: `${board.name}-${conclusionOnly ? "最终结论" : "总报告"}-v${board.reportVersions.at(-1)?.version ?? 1}.md`,
										})
									}
								>
									{conclusionOnly ? t("查看最终结论") : t("查看总报告")}
									{board.reportVersions.length > 0 ? ` · v${board.reportVersions.at(-1)?.version}` : ""}
								</Button>
								<Dropdown
									menu={{
										items: [...board.reportVersions].reverse().map((item) => ({
											key: String(item.version),
											label: `${getLanguage() === "en" ? "Download" : "下载"} v${item.version} · ${new Date(item.createdAt).toLocaleString("zh-CN", { hour12: false })}`,
										})),
										onClick: ({ key }) =>
											send({ type: "engine_report_snapshot", id: board.id, version: Number(key) }),
									}}
								>
									<Button
										icon={<DownOutlined />}
										aria-label={getLanguage() === "en" ? "Report versions" : "历史报告版本"}
									/>
								</Dropdown>
							</Space.Compact>
						) : null}
						{scheduled ? (
							<Button size="small" onClick={() => setEditingSchedule(true)}>
								{t("修改计划")}
							</Button>
						) : null}
						{scheduled ? (
							<Popconfirm
								title={t("取消计划")}
								description={t("取消后计划不再执行，工程会标记为已终止。确定取消？")}
								okText={t("取消计划")}
								okButtonProps={{ danger: true }}
								cancelText={t("返回")}
								onConfirm={() => send({ type: "engine_cancel_schedule", id: board.id })}
							>
								<Button size="small" danger>
									{t("取消计划")}
								</Button>
							</Popconfirm>
						) : null}
						{!isLegacy && scheduleActive && !scheduled ? (
							<Popconfirm
								title={t("停用计划")}
								description={t("停用后续定时计划？当前运行不会停止。")}
								okText={t("停用")}
								cancelText={t("返回")}
								onConfirm={() => send({ type: "engine_cancel_schedule", id: board.id })}
							>
								<Button size="small">{t("停用计划")}</Button>
							</Popconfirm>
						) : null}
						{queued ? (
							<Popconfirm
								title={t("取消排队")}
								description={t("取消后该任务不再启动。确定？")}
								okText={t("取消排队")}
								okButtonProps={{ danger: true }}
								cancelText={t("返回")}
								onConfirm={() => send({ type: "engine_abort", id: board.id })}
							>
								<Button size="small" danger>
									{t("取消排队")}
								</Button>
							</Popconfirm>
						) : null}
						{running ? (
							<Button
								size="small"
								onClick={() => {
									if (scheduleActive && !window.confirm(t("手动暂停会停用后续定时计划，确定？"))) return;
									send({ type: "engine_pause", id: board.id });
								}}
							>
								{t("暂停")}
							</Button>
						) : null}
						{resumable ? (
							<Button
								size="small"
								type="primary"
								onClick={() => {
									if (scheduleActive && !window.confirm(t("手动继续会停用后续定时计划，确定？"))) return;
									send({ type: "engine_resume", id: board.id });
								}}
							>
								{pendingStart ? t("启动") : t("继续")}
							</Button>
						) : null}
						{active ? (
							<Popconfirm
								title={t("终止工程")}
								description={
									scheduleActive
										? t("终止会同时停用后续定时计划，确定？")
										: t("终止后成员执行会立即停止。确定？")
								}
								okText={t("终止")}
								okButtonProps={{ danger: true }}
								cancelText={t("返回")}
								onConfirm={() => send({ type: "engine_abort", id: board.id })}
							>
								<Button size="small" danger>
									{t("终止")}
								</Button>
							</Popconfirm>
						) : !board.groupId ? (
							<Popconfirm
								title={t("删除工程")}
								description={t("删除工程「{name}」？协作记录将一并删除。", { name: board.name })}
								okText={t("删除")}
								okButtonProps={{ danger: true }}
								cancelText={t("返回")}
								onConfirm={() => {
									send({ type: "engine_delete", id: board.id });
									if (board.submissionSource === "security-check") setListTab("checks");
									setView("list");
								}}
							>
								<Button size="small" danger>
									{t("删除")}
								</Button>
							</Popconfirm>
						) : null}
					</Space>
				}
			>
				<div className="engine-workspace__body">
					{queued ? (
						<Alert
							type="info"
							showIcon
							title={t(
								"排队中：前面还有 {count} 个任务，任务组并发上限 {concurrency}，达到空位后自动启动。",
								{
									count: groupQueuedAhead,
									concurrency: boardGroup?.concurrency ?? 1,
								},
							)}
						/>
					) : null}
					{isLegacy ? (
						<Alert
							type="info"
							showIcon
							title={t("旧版指挥官工程（只读历史）")}
							description={t(
								"此工程由旧版指挥官架构运行，现仅保留查看历史总报告、任务记录及删除操作；新工程已全面切换为 Swarm 协作模式。",
							)}
						/>
					) : null}
					{board.schedule ? <ScheduleStrip schedule={board.schedule} /> : null}
					<EngineStats
						key={board.id}
						engine={board}
						presets={props.presets}
						judgeAvailable={props.judgeAvailable}
						onSend={send}
					/>
					{isLegacy ? (
						<Tabs
							className="engine-workspace__pages"
							activeKey={workspaceTab}
							onChange={setWorkspaceTab}
							items={[
								{
									key: "commander",
									label: t("历史指挥官记录"),
									children: (
										<CommanderFeed
											key={board.id}
											engineId={board.id}
											status={board.status}
											active={workspaceTab === "commander"}
											project={props.project?.id === board.projectId ? props.project : null}
											events={props.commanderEvents[board.id] ?? []}
											onSend={send}
											readOnly
										/>
									),
								},
								{
									key: "tasks",
									label: t("历史任务 ({count})", { count: board.tasks.length }),
									children: (
										<TaskBoard
											engine={board}
											onOpenTask={(taskId) => {
												setOpenTaskId(taskId);
												props.onOpenTaskEvents(taskId);
											}}
										/>
									),
								},
							]}
						/>
						) : (
							<Tabs
								className="engine-workspace__pages"
								activeKey={workspaceTab}
								onChange={setWorkspaceTab}
								items={[
									{
										key: "canvas",
										label: t("协作画板"),
										children: (
											<SwarmCanvas
												key={board.id}
												engineId={board.id}
												active={workspaceTab === "canvas"}
												goal={board.architecture === "swarm" ? board.goal : null}
												hives={board.architecture === "swarm" ? board.hives : undefined}
												roundLimit={board.limits.roundLimit}
												members={board.members}
												objects={board.objects}
												posts={posts}
												assignments={board.assignments}
												artifacts={board.artifacts}
												reviews={board.reviews}
												locks={boardSnapshot?.locks}
												deliveries={boardSnapshot?.deliveries}
												vulns={boardSnapshot?.vulns}
												assets={boardSnapshot?.assets}
												onJumpToPost={jumpToPost}
												onOpenVuln={props.onOpenVuln}
												onOpenAsset={props.onOpenAsset}
												onOpenAssignment={openAssignment}
												onInspectEvents={inspectMember}
												onOpenLocalBoard={inspectLocalBoard}
												onOpenSession={openSession}
												onTalkToCoordinator={talkToCoordinator}
											/>
										),
									},
									{
										key: "board",
										label: t("消息 ({count})", { count: posts.length || board.postCount }),
										children: (
											<SwarmBoardView
												active={workspaceTab === "board"}
												posts={posts}
												objects={board.objects}
												assignments={board.assignments}
												artifacts={board.artifacts}
												reviews={board.reviews}
												highlightSeq={highlightSeq}
												onOpenAssignment={openAssignment}
											/>
										),
									},
									{
										key: "members",
										label: t("成员 ({count})", { count: board.members.length }),
										children: (
											<SwarmMembersView
												active={workspaceTab === "members"}
												members={board.members}
												assignments={board.assignments}
												artifacts={board.artifacts}
												reviews={board.reviews}
												posts={posts}
												onInspectEvents={inspectMember}
												onOpenLocalBoard={inspectLocalBoard}
												onOpenSession={openSession}
												onOpenAssignment={openAssignment}
												onJumpToPost={jumpToPost}
												onTalkToCoordinator={talkToCoordinator}
											/>
										),
									},
									{
										key: "coordinator",
										// The operator's one channel: what it said to the coordinator and what the
										// coordinator answered. The dot shows while the coordinator works on it.
										label: (
											<span className="engine-workspace__tab-label">
												{coordinator?.status === "working" ? <Badge status="processing" /> : null}
												{t("协调者")}
											</span>
										),
										children: (
											<CommanderFeed
												key={board.id}
												engineId={board.id}
												status={board.status}
												active={workspaceTab === "coordinator"}
												project={props.project?.id === board.projectId ? props.project : null}
												events={props.commanderEvents[board.id] ?? []}
												onSend={send}
												goal={board.architecture === "swarm" ? board.goal : null}
												roundLimit={board.limits.roundLimit}
											/>
										),
									},
								]}
							/>
						)}
				</div>

				<SwarmArtifactDrawer
					open={openAssignmentId !== null}
					assignment={board.assignments.find((item) => item.id === openAssignmentId) ?? null}
					objects={board.objects}
					artifacts={board.artifacts}
					reviews={board.reviews}
					onClose={() => setOpenAssignmentId(null)}
				/>

				<SwarmLocalBoardDrawer
					open={openLocalBoardMember !== null}
					member={openLocalBoardMember}
					assignments={board.assignments}
					boards={openLocalBoardMember ? props.localBoards[openLocalBoardMember.id] : undefined}
					onClose={() => setOpenLocalBoardMember(null)}
				/>

				<Modal
					open={openMember !== null}
					onCancel={() => setOpenMember(null)}
					width={840}
					title={openMember ? t("真实执行记录 · @{name}", { name: openMember.name }) : t("执行记录")}
					footer={
						<Space>
							{openMember && openMember.role !== "coordinator" && openMember.sessionId ? (
								<Button
									onClick={() => {
										props.onOpenMemberSession(openMember.id);
										setOpenMember(null);
									}}
								>
									{t("在对话中查看会话")}
								</Button>
							) : null}
							<Button type="primary" onClick={() => setOpenMember(null)}>
								{t("关闭")}
							</Button>
						</Space>
					}
				>
					{openMember ? (
						<TaskExecution
							events={
								openMember.role === "coordinator"
									? (props.commanderEvents[board.id] ?? [])
									: (props.memberEvents[openMember.id] ?? [])
							}
							status={openMember.status === "working" ? "running" : "done"}
						/>
					) : null}
				</Modal>

				{openTaskId ? (
					<TaskModal
						task={board.tasks.find((task) => task.id === openTaskId) ?? null}
						events={props.taskEvents[openTaskId] ?? []}
						onClose={() => setOpenTaskId(null)}
						onOpenInChat={(taskId) => {
							props.onOpenTaskSession(taskId);
							setOpenTaskId(null);
						}}
					/>
				) : null}
				{editingSchedule && board.schedule ? (
					<ScheduleModal
						schedule={board.schedule}
						onClose={() => setEditingSchedule(false)}
						onSave={(schedule) => {
							send({ type: "engine_set_schedule", id: board.id, schedule });
							setEditingSchedule(false);
						}}
					/>
				) : null}
				<Modal
					open={report !== null}
					title={report?.filename}
					width={880}
					onCancel={() => setReport(null)}
					footer={
						<Space size={8}>
							<Button onClick={() => void navigator.clipboard.writeText(report?.markdown ?? "")}>
								{t("复制")}
							</Button>
							<Button type="primary" onClick={() => setReport(null)}>
								{t("关闭")}
							</Button>
						</Space>
					}
				>
					<div className="engine-report-preview">
						<MarkdownText text={report?.markdown ?? ""} />
					</div>
				</Modal>
			</Page>
		);
	}

	// list view
	const rawColumns: TableColumnType<EngineListRow>[] = [
		{
			title: t("类型"),
			key: "kind",
			width: 92,
			render: (_, row) => {
				if (row.kind === "group") {
					return (
						<Tag icon={<ApartmentOutlined />}>
							{t("任务组")}
						</Tag>
					);
				}
				const engine = row.engine;
				return engine.kind === "team" ? (
					<Tag color="cyan" variant="filled">
						{t("蜂群")}
					</Tag>
				) : (
					<Tag>{t("工程")}</Tag>
				);
			},
		},
		{
			title: "来源",
			key: "submissionSource",
			width: 90,
			filters: [
				{ text: "安全检查", value: "security-check" },
				{ text: "手动创建", value: "manual" },
				{ text: "情报", value: "intelligence" },
				{ text: "开源复现", value: "oss-1day-repro" },
			],
			onFilter: (value, row) => row.kind === "group" || (row.engine.submissionSource ?? "manual") === value,
			render: (_, row) => {
				if (row.kind === "group") return <Text type="secondary">—</Text>;
				const engine = row.engine;
				return engine.submissionSource === "security-check" ? (
					<Tag>安全检查</Tag>
				) : engine.submissionSource === "intelligence" ? (
					"情报"
				) : engine.submissionSource === "oss-1day-repro" ? (
					"开源复现"
				) : (
					"手动创建"
				);
			},
		},
		{
			title: t("工程"),
			key: "name",
			render: (_, row) => {
				if (row.kind === "group") {
					const group = row.group;
					return (
						<div className="engine-list__group-name">
							<Space size={6} wrap>
								<Button
									type="link"
									size="small"
									className="engine-list__name"
									onClick={(event) => {
										event.stopPropagation();
										openGroupModal(group.id);
									}}
								>
									{group.name}
								</Button>
								{group.kind === "team" ? (
									<Tag color="cyan" variant="filled">
										{t("蜂群")}
									</Tag>
								) : (
									<Tag>{t("工程")}</Tag>
								)}
							</Space>
							{group.pauseNote ? (
								<Text type="warning" className="engine-list__group-note">
									<WarningOutlined /> {group.pauseNote}
								</Text>
							) : null}
						</div>
					);
				}
				const engine = row.engine;
				return (
					<Space size={6}>
						<Button
							type="link"
							size="small"
							className="engine-list__name"
							onClick={(event) => {
								event.stopPropagation();
								openBoard(engine.id);
							}}
						>
							{engine.name}
						</Button>
						{engine.architecture === "legacy" ? <Tag>{t("只读历史")}</Tag> : null}
					</Space>
				);
			},
		},
		{
			title: t("状态"),
			key: "status",
			width: 104,
			render: (_, row) =>
				row.kind === "group" ? (
					<Tag color={engineGroupStatusColor(row.group, props.engines)} variant="filled">
						{engineGroupStatusLabel(row.group, props.engines)}
					</Tag>
				) : (
					<Tag color={engineStatusColor(row.engine)} variant="filled">
						{engineStatusLabel(row.engine)}
					</Tag>
				),
		},
		{
			title: t("进度"),
			key: "progress",
			width: 236,
			render: (_, row) => {
				if (row.kind === "group") {
					const counts = engineGroupCounts(row.group, props.engines);
					return (
						<Text type="secondary">
							{`${t("已结束")} ${counts.ended}/${counts.total} · ${t("占用")} ${counts.occupied}/${row.group.concurrency} · ${t("排队 {count}", { count: counts.queued })}`}
						</Text>
					);
				}
				return <Text type="secondary">{engineProgressText(row.engine)}</Text>;
			},
		},
		{
			title: t("中枢提交"),
			key: "vulns",
			width: 84,
			render: (_, row) => {
				const count =
					row.kind === "group"
						? engineGroupCounts(row.group, props.engines).members.reduce(
								(sum, member) => sum + engineSubmittedCount(member),
								0,
							)
						: engineSubmittedCount(row.engine);
				return <Text>{t("{count} 条", { count })}</Text>;
			},
		},
		{
			title: t("耗时"),
			key: "elapsed",
			width: 100,
			render: (_, row) => {
				if (row.kind === "group") return <Text type="secondary">—</Text>;
				const elapsed = engineElapsedMs(row.engine, Date.now());
				return <Text type="secondary">{elapsed === null ? "—" : formatDuration(elapsed)}</Text>;
			},
		},
		{
			title: t("创建时间"),
			key: "createdAt",
			width: 154,
			render: (_, row) => (
				<Text type="secondary">
					{new Date(row.kind === "group" ? row.group.createdAt : row.engine.createdAt).toLocaleString("zh-CN", {
						hour12: false,
					})}
				</Text>
			),
		},
	];
	const visibleColumns = checksList
		? rawColumns
				.filter((column) => column.key !== "submissionSource")
				.map((column) => (column.key === "name" ? { ...column, title: "检查任务" } : column))
		: rawColumns;
	const columns: TableColumnsType<EngineListRow> = visibleColumns;

	return (
		<Page
			className="engine-list"
			title={t("工程")}
			tabs={<EngineTabs active={listTab} onChange={setListTab} />}
			description={
				props.hasProject
					? checksList
						? `${props.project?.name ?? ""} · ${listedEngines.length} 个检查任务`
						: listedGroups.length > 0
							? t("{project} · {count} 个工程 · {groups} 个任务组", {
									project: props.project?.name ?? "",
									count: listedEngines.length,
									groups: listedGroups.length,
								})
							: t("{project} · {count} 个工程", {
									project: props.project?.name ?? "",
									count: listedEngines.length,
								})
					: t("请先选择项目")
			}
			extra={
				<Space size={8} wrap>
					{checksList && (
						<Button icon={<SettingOutlined />} onClick={() => setView("rules")}>
							检查规则
						</Button>
					)}
					{!checksList && (
						<Button icon={<ReadOutlined />} onClick={() => setView("doctrines")}>
							{t("指挥思路")}
						</Button>
					)}
					<Button
						type="primary"
						icon={<PlusOutlined />}
						disabled={!props.hasProject}
						onClick={() => {
							setSecurityCheck(checksList);
							setView("create");
						}}
					>
						{checksList ? "新建检查" : t("新建工程")}
					</Button>
					{!checksList && (
						<Button
							icon={<PlusOutlined />}
							disabled={!props.hasProject}
							onClick={() => {
								setSecurityCheck(false);
								setView("create-team");
							}}
						>
							{t("新建蜂群")}
						</Button>
					)}
				</Space>
			}
		>
			<Table<EngineListRow>
				key={listTab}
				rowKey="key"
				size="small"
				columns={columns}
				dataSource={listedRows}
				pagination={{
					current: Math.min(page, lastPage),
					pageSize,
					showSizeChanger: true,
					pageSizeOptions: [20, 50, 100],
					showTotal: (total) => t("共 {total} 条", { total }),
					onChange: (next, size) => {
						setPage(size !== pageSize ? 1 : next);
						setPageSize(size);
					},
				}}
				scroll={{ x: 900 }}
				rowClassName={(row) => (row.kind === "group" ? "engine-list__group-row" : "")}
				onRow={(row) =>
					row.kind === "group"
						? {
								onClick: () => openGroupModal(row.group.id),
								style: { cursor: "pointer" },
							}
						: {
								onClick: () => openBoard(row.engine.id),
								style: { cursor: "pointer" },
							}
				}
				locale={{
					emptyText: props.hasProject
						? checksList
							? "还没有检查任务。点击「新建检查」，选择规则并设置检查目标。"
							: t("还没有工程。点「新建工程」或「新建蜂群」即可开始。")
						: t("工程属于项目：请先在侧栏顶部选择或创建一个项目。"),
				}}
			/>
			{modalGroup ? (
				<EngineGroupModal
					group={modalGroup}
					engines={props.engines}
					onClose={() => setModalGroupId(null)}
					onOpenBoard={openBoard}
					onOpenGroupPage={() => openGroup(modalGroup.id)}
					onSend={send}
				/>
			) : null}
		</Page>
	);
}

/** Task group dialog body. Exported for its test. */
export function EngineGroupModalBody({
	group,
	engines,
	onClose,
	onOpenBoard,
	onOpenGroupPage,
	onSend,
}: {
	group: SentinelEngineGroup;
	engines: SentinelEngine[];
	onClose: () => void;
	onOpenBoard: (engineId: string) => void;
	onOpenGroupPage: () => void;
	onSend: (message: unknown) => void;
}) {
	const counts = engineGroupCounts(group, engines);
	const pending = engineGroupPendingStart(group);
	const dispatchable = group.status === "active" || group.status === "paused";
	const selection = useEngineGroupSelection(group.id);
	const totalSubmitted = counts.members.reduce((sum, member) => sum + engineSubmittedCount(member), 0);
	const [concurrencyDraft, setConcurrencyDraft] = useState(group.concurrency);
	useEffect(() => {
		setConcurrencyDraft(group.concurrency);
	}, [group.id, group.concurrency]);
	const nextConcurrency = Math.max(1, Math.min(Math.floor(concurrencyDraft), Math.max(counts.total, 1)));
	const memberNote = (member: SentinelEngine): string | null => {
		if (member.status === "queued") {
			if (group.status === "active" || group.status === "paused") {
				return t("前面还有 {count} 个排队任务，达到空位后自动启动", {
					count: counts.members.filter(
						(other) => other.status === "queued" && (other.groupSeq ?? 0) < (member.groupSeq ?? 0),
					).length,
				});
			}
			return t("排队中");
		}
		if (member.pauseNote) return member.pauseNote;
		if (member.status === "paused") return t("占用名额");
		return null;
	};
	const memberColumns: TableColumnsType<SentinelEngine> = [
		engineGroupSelectionColumn(
			selection.selectedIds,
			selection.toggle,
			(member) => member.status === "completed" || member.status === "stopped",
		),
		{
			title: t("序号"),
			key: "seq",
			width: 56,
			render: (_, member) => <span className="engine-group-modal__seq">#{member.groupSeq ?? "—"}</span>,
		},
		{
			title: t("任务"),
			key: "name",
			render: (_, member) => {
				const note = memberNote(member);
				return (
					<div className="engine-group-modal__task">
						<Button
							type="link"
							size="small"
							className="engine-group-modal__name"
							onClick={(event) => {
								event.stopPropagation();
								onOpenBoard(member.id);
							}}
						>
							{member.name}
						</Button>
						{note ? (
							<span
								className={`engine-group-modal__note${member.status === "paused" ? " is-warning" : ""}`}
							>
								{note}
							</span>
						) : null}
					</div>
				);
			},
		},
		{
			title: t("状态"),
			key: "status",
			width: 96,
			render: (_, member) => (
				<Tag color={engineStatusColor(member)} variant="filled">
					{engineStatusLabel(member)}
				</Tag>
			),
		},
		{
			title: t("进度"),
			key: "progress",
			width: 232,
			render: (_, member) => <Text type="secondary">{engineProgressText(member)}</Text>,
		},
		{
			title: t("中枢提交"),
			key: "vulns",
			width: 80,
			render: (_, member) => <Text>{t("{count} 条", { count: engineSubmittedCount(member) })}</Text>,
		},
		{
			title: t("耗时"),
			key: "elapsed",
			width: 76,
			render: (_, member) => {
				const elapsed = engineElapsedMs(member, Date.now());
				return <Text type="secondary">{elapsed === null ? "—" : formatDuration(elapsed)}</Text>;
			},
		},
		{
			title: t("创建时间"),
			key: "createdAt",
			width: 160,
			render: (_, member) => (
				<Text type="secondary">{new Date(member.createdAt).toLocaleString("zh-CN", { hour12: false })}</Text>
			),
		},
	];
	return (
		<div className="engine-group-modal__body">
			{group.pauseNote ? (
				<Alert type="warning" showIcon className="engine-group-modal__alert" title={group.pauseNote} />
			) : null}
			{counts.occupied > group.concurrency ? (
				<Alert
					type="warning"
					showIcon
					className="engine-group-modal__alert"
					title={t(
						"当前占用的名额（运行中 + 已暂停）为 {occupied} 个，超过并发上限 {concurrency} 个；不会启动新的排队任务，直到占用降到上限以下。",
						{ occupied: counts.occupied, concurrency: group.concurrency },
					)}
				/>
			) : null}
			<div className="engine-group-modal__meta">
				<span>{t("共 {count} 个任务", { count: counts.total })}</span>
				<span className="engine-group-modal__sep">·</span>
				<span>{t("并发上限 {concurrency}", { concurrency: group.concurrency })}</span>
				<span className="engine-group-modal__sep">·</span>
				<span>
					{t("占用名额")} <b>{`${counts.occupied} / ${group.concurrency}`}</b>
				</span>
				<span className="engine-group-modal__sep">·</span>
				<span>{t("排队 {count}", { count: counts.queued })}</span>
				<span className="engine-group-modal__sep">·</span>
				<span>
					{t("已结束")} <b>{`${counts.ended} / ${counts.total}`}</b>（<b>{`${counts.percent}%`}</b>）
				</span>
				<span className="engine-group-modal__sep">·</span>
				<span>
					{t("中枢提交")} <b>{t("{count} 条", { count: totalSubmitted })}</b>
				</span>
			</div>
			<EngineGroupBatchBar
				group={group}
				engines={engines}
				selectedIds={selection.selectedIds}
				onSend={onSend}
			/>
			<Table<SentinelEngine>
				className="engine-group-modal__table"
				rowKey="id"
				size="small"
				columns={memberColumns}
				dataSource={counts.members}
				pagination={{
					pageSize: 20,
					showSizeChanger: false,
					hideOnSinglePage: true,
					size: "small",
				}}
				scroll={{ x: 820, y: 360 }}
				onRow={(member) => ({
					onClick: () => onOpenBoard(member.id),
					style: { cursor: "pointer" },
				})}
				locale={{ emptyText: t("（暂无）") }}
			/>
			<div className="engine-group-modal__footer">
				<div className="engine-group-modal__footer-left">
					{dispatchable ? (
						<>
							<span>{t("并发上限")}</span>
							<InputNumber
								size="small"
								min={1}
								max={Math.max(counts.total, 1)}
								value={nextConcurrency}
								disabled={counts.total === 0}
								aria-label={t("任务并发上限")}
								style={{ width: 76 }}
								onChange={(value) => setConcurrencyDraft(value ?? 1)}
							/>
							<Button
								size="small"
								disabled={counts.total === 0 || nextConcurrency === group.concurrency}
								onClick={() =>
									onSend({
										type: "engine_group_set_concurrency",
										id: group.id,
										concurrency: nextConcurrency,
									})
								}
							>
								{t("应用并发")}
							</Button>
						</>
					) : (
						<span>{t("并发上限 {concurrency}", { concurrency: group.concurrency })}</span>
					)}
					<Button type="link" size="small" className="engine-group-modal__details" onClick={onOpenGroupPage}>
						{t("完整详情")}
					</Button>
				</div>
				<div className="engine-group-modal__footer-right">
					<Button onClick={onClose}>{t("关闭")}</Button>
					{group.status === "active" ? (
						<Button onClick={() => onSend({ type: "engine_group_pause", id: group.id })}>
							{t("暂停调度")}
						</Button>
					) : null}
					{group.status === "paused" ? (
						<Button
							type="primary"
							onClick={() => onSend({ type: "engine_group_resume", id: group.id })}
						>
							{pending ? t("启动任务组") : t("继续调度")}
						</Button>
					) : null}
				</div>
			</div>
		</div>
	);
}

/** The task group dialog. */
export function EngineGroupModal({
	group,
	engines,
	onClose,
	onOpenBoard,
	onOpenGroupPage,
	onSend,
}: {
	group: SentinelEngineGroup;
	engines: SentinelEngine[];
	onClose: () => void;
	onOpenBoard: (engineId: string) => void;
	onOpenGroupPage: () => void;
	onSend: (message: unknown) => void;
}) {
	return (
		<Modal
			open
			width={940}
			onCancel={onClose}
			footer={null}
			destroyOnHidden
			className="engine-group-modal"
			title={
				<Space size={8} wrap>
					<Text strong>{group.name}</Text>
					{group.kind === "team" ? (
						<Tag color="cyan" variant="filled">
							{t("蜂群")}
						</Tag>
					) : (
						<Tag>{t("工程")}</Tag>
					)}
					<Tag color={engineGroupStatusColor(group, engines)} variant="filled">
						{engineGroupStatusLabel(group, engines)}
					</Tag>
				</Space>
			}
		>
			<EngineGroupModalBody
				group={group}
				engines={engines}
				onClose={onClose}
				onOpenBoard={onOpenBoard}
				onOpenGroupPage={onOpenGroupPage}
				onSend={onSend}
			/>
		</Modal>
	);
}

function EngineStats({
	engine,
	presets,
	judgeAvailable,
	onSend,
}: {
	engine: SentinelEngine;
	presets: SentinelPresetView[];
	judgeAvailable: boolean;
	onSend: (message: unknown) => void;
}) {
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [presetsOpen, setPresetsOpen] = useState(false);
	const isLegacy = engine.architecture === "legacy";
	const count = (status: SentinelEngineTaskStatus) => engine.tasks.filter((task) => task.status === status).length;
	const vulns = isLegacy
		? engine.tasks.reduce((sum, task) => sum + task.vulns, 0)
		: engine.members.reduce((sum, member) => sum + member.vulns, 0);
	const workingMembers = engine.members.filter((m) => m.role !== "coordinator" && m.status === "working").length;
	const activeMembers = engine.members.filter((m) => m.role !== "coordinator" && m.status !== "removed").length;
	const approvedAssignments = engine.assignments.filter((a) => a.status === "approved").length;
	const totalAssignments = engine.assignments.filter((a) => a.status !== "cancelled").length;
	const busy = isLegacy || workingMembers > 0;
	const lastRuleGate = useRef<Exclude<SentinelRuleMode, "rule-ask">>("rule-block");
	useEffect(() => {
		if (isRuleMode(engine.gateMode)) lastRuleGate.current = engine.gateMode;
	}, [engine.gateMode]);
	return (
		<>
			<div className="engine-workspace__summary">
				<div className="engine-workspace__metrics">
					{isLegacy ? (
						<>
							<Text type="secondary">
								{t("任务")}{" "}
								<Text strong>
									{count("done")} / {engine.tasks.length}
								</Text>
							</Text>
							<Text type="secondary">
								{t("中枢提交")} <Text strong>{vulns}</Text>
							</Text>
						</>
					) : (
						<>
							<Text type="secondary">
								{t("成员")} <Text strong>{activeMembers}</Text>
							</Text>
							<Text type="secondary">
								{t("工作中")} <Text strong>{workingMembers}</Text>
							</Text>
							<Text type="secondary">
								{t("分工通过")}{" "}
								<Text strong>
									{approvedAssignments} / {totalAssignments}
								</Text>
							</Text>
							<Text type="secondary">
								{t("黑板消息")} <Text strong>{engine.postCount}</Text>
							</Text>
							<Text type="secondary">
								{t("中枢提交")} <Text strong>{vulns}</Text>
							</Text>
						</>
					)}
				</div>
				{engine.pauseNote ? (
					<Text type="secondary" className="engine-workspace__pause-note">
						{engine.pauseNote}
					</Text>
				) : null}
				{!isLegacy ? (
					<Space size={4} wrap className="engine-workspace__controls">
						{engine.kind !== "team" && (engine.status === "running" || engine.status === "paused") ? (
							<Popover
								title={t("追加目标")}
								trigger="click"
								placement="bottomRight"
								styles={{ container: { width: "min(420px, calc(100vw - 32px))" } }}
								content={<TargetsBox engineId={engine.id} onSend={onSend} />}
							>
								<Button size="small" type="text" icon={<PlusOutlined />}>
									{t("追加目标")}
								</Button>
							</Popover>
						) : null}
						<EngineReportTemplate engine={engine} onSend={onSend} />
						<Button size="small" type="text" icon={<SettingOutlined />} onClick={() => setSettingsOpen(true)}>
							{t("执行配置")}
						</Button>
						<Button size="small" type="text" onClick={() => setPresetsOpen(true)}>
							{t("Agent 白名单")}
						</Button>
					</Space>
				) : null}
			</div>
			<Drawer
				title={t("执行配置")}
				size={440}
				open={settingsOpen}
				onClose={() => setSettingsOpen(false)}
				styles={{ wrapper: { maxWidth: "100vw" } }}
			>
				<Descriptions
					size="small"
					column={1}
					items={[
						{ key: "concurrency", label: t("最大并发任务"), children: engine.limits.concurrency },
						{ key: "rounds", label: t("单任务最大轮数"), children: engine.limits.roundLimit },
						{ key: "retries", label: t("每目标重试次数"), children: engine.limits.maxRetries },
						{
							key: "tokens",
							label: t("token 上限"),
							children: engine.limits.tokenLimit ? formatUsage(engine.limits.tokenLimit) : t("不限制"),
						},
						{
							key: "time",
							label: t("总时间上限 / 分钟（可选）"),
							children: engine.limits.timeLimitMin ?? t("不限制"),
						},
					]}
				/>
				<Form layout="vertical" requiredMark={false}>
					<Form.Item label={t("命令守门")} extra={busy ? t("有任务正在运行或排队，等它们结束再改") : undefined}>
						<Space size={12} wrap>
							<Segmented
								size="small"
								value={isRuleMode(engine.gateMode) ? "rule" : engine.gateMode}
								disabled={busy}
								onChange={(family) => {
									const gateMode =
										family === "rule"
											? lastRuleGate.current
											: (family as Exclude<SentinelEngineGateMode, SentinelRuleMode>);
									onSend({ type: "engine_set_gate_mode", id: engine.id, gateMode });
								}}
								options={[
									{ value: "auto", label: t("自动执行") },
									{ value: "rule", label: t("规则") },
									{ value: "ai", label: t("AI 裁判"), disabled: !judgeAvailable },
								]}
							/>
							{isRuleMode(engine.gateMode) ? (
								<Segmented
									size="small"
									aria-label={t("命中后")}
									value={engine.gateMode}
									disabled={busy}
									onChange={(gateMode) =>
										onSend({
											type: "engine_set_gate_mode",
											id: engine.id,
											gateMode: gateMode as Exclude<SentinelRuleMode, "rule-ask">,
										})
									}
									options={[
										{ value: "rule-block", label: t("规则·拦截") },
										{ value: "rule-ai", label: t("规则·AI 裁判") },
									]}
								/>
							) : null}
						</Space>
					</Form.Item>
				</Form>
			</Drawer>
			<Drawer
				title={t("Agent 白名单")}
				size={480}
				open={presetsOpen}
				onClose={() => setPresetsOpen(false)}
				className="engine-workspace-presets"
				styles={{ wrapper: { maxWidth: "100vw" } }}
			>
				<EnginePresetWhitelist
					engine={engine}
					presets={presets}
					onChange={(presetIds) => onSend({ type: "engine_set_presets", id: engine.id, presetIds })}
					onChangeOptional={(optional) => onSend({ type: "engine_set_preset_optional", id: engine.id, optional })}
				/>
			</Drawer>
		</>
	);
}

/**
 * The template the final report is written against, on the board itself. Its kind
 * is what the report is: a Markdown document, or a web page. Only a scheduled or a
 * paused engine can change it: the commander takes the template from the
 * instructions built when its session starts, which for those two is still ahead.
 */
export function EngineReportTemplate({
	engine,
	onSend,
}: {
	engine: SentinelEngine;
	onSend: (message: unknown) => void;
}) {
	const [open, setOpen] = useState(false);
	const en = getLanguage() === "en";
	const kind = reportKindOf(engine.reportTemplate);
	const name = engine.reportTemplate?.name ?? (en ? "No template chosen" : "未选择模板");
	return (
		<Popover
			title={en ? "Report type and template" : "报告类型与模板"}
			trigger="click"
			placement="bottomRight"
			open={open}
			onOpenChange={setOpen}
			styles={{ container: { width: "min(320px, calc(100vw - 48px))" } }}
			content={
				<EngineReportTemplateBody
					engine={engine}
					onPick={(templateId) => {
						onSend({ type: "engine_set_report_template", id: engine.id, templateId });
						setOpen(false);
					}}
				/>
			}
		>
			<Button size="small" type="text" icon={<FileTextOutlined />}>
				{en ? "Report template" : "报告模板"} · {kind ? `${reportKindLabel(kind)} · ` : ""}
				{name}
			</Button>
		</Popover>
	);
}

/** Exported for its test: which engines can change the template is the console's one rule about it. */
export function EngineReportTemplateBody({
	engine,
	onPick,
}: {
	engine: SentinelEngine;
	onPick: (templateId: string) => void;
}) {
	const en = getLanguage() === "en";
	const team = engine.kind === "team";
	const pendingStart = enginePendingStart(engine);
	const changeable = engine.status === "scheduled" || engine.status === "paused";
	const frozen = engine.reportTemplate;
	const kind = reportKindOf(frozen);
	// A team may run without a template: it then saves only its final conclusion. An
	// engagement from before templates were required cannot start until one is chosen.
	const note = !frozen
		? changeable
			? team
				? en
					? "No report template is chosen. A team saves only its final conclusion; pick a template here to generate and archive a report instead."
					: "未选择报告模板：蜂群结束时只保存最终结论；在这里选一个模板后会按模板生成并归档总报告。"
				: en
					? "No report type and template is chosen. Pick both before the run starts or resumes."
					: "还没有选择报告类型和模板：启动或继续工程前请先选择。"
			: team
				? en
					? "This team finished without a report template; only its final conclusion was saved."
					: "这个蜂群没有选报告模板，结束时只保存了最终结论。"
				: en
					? "This run's final report was written without a template."
					: "这份工程的总报告没有使用模板。"
		: engine.status === "scheduled" || pendingStart
			? en
				? "Not started. The coordinator writes the final report with the template set when it starts."
				: "尚未启动：协调者启动时，按这里的模板撰写总报告。"
			: engine.status === "paused"
				? en
					? "Paused. The coordinator writes the final report with the template set when the run resumes."
					: "已暂停：继续工程时，协调者按这里的模板撰写总报告。"
				: engine.status === "running"
					? en
						? "Running. The coordinator already holds this template; pause the engine to change it."
						: "运行中：协调者已按此模板撰写，暂停后可更换。"
					: en
						? "Finished. The final report was written with the template of that time."
						: "已结束：总报告沿用当时的模板。";
	return (
		<Space orientation="vertical" size={8} style={{ width: "100%" }}>
			{changeable ? (
				<ReportTemplatePicker
					key={engine.id}
					value={frozen && kind ? { kind, templateId: frozen.id } : undefined}
					snapshot={frozen}
					onChange={(next) => {
						if (next) onPick(next.templateId);
					}}
				/>
			) : null}
			{frozen ? (
				<Text type="secondary">
					{en ? "Report type" : "报告类型"} · {kind ? reportKindLabel(kind) : ""}
				</Text>
			) : null}
			<Text type="secondary">{note}</Text>
		</Space>
	);
}

/**
 * The engine's preset whitelist, and whether a member may run without one. Unlike the
 * gate mode both stay editable while the engine runs, because they only narrow what
 * the coordinator may give to the members it has not added yet.
 */
function EnginePresetWhitelist({
	engine,
	presets,
	onChange,
	onChangeOptional,
}: {
	engine: SentinelEngine;
	presets: SentinelPresetView[];
	onChange(presetIds: string[]): void;
	onChangeOptional(optional: boolean): void;
}) {
	const enabled = presets.filter((preset) => preset.enabled);
	const selected = engine.presetIds;
	const allowed =
		selected.length === 0 ? enabled.length : selected.filter((id) => enabled.some((p) => p.id === id)).length;
	// A required preset with nothing to pick from blocks the team: the
	// coordinator would be refused on every member it tries to add.
	const stuck = !engine.presetOptional && allowed === 0;
	return (
		<div className="engine-workspace-presets__form">
			<Text strong>
				{selected.length === 0
					? t("未限制：协调者可为成员使用全部已启用的预设")
					: t("已限制为 {count} 个预设", { count: selected.length })}
			</Text>
			<Text type="secondary">
				{t("勾选协调者可以给成员使用的预设；未勾选任何一项 = 不限制（可用全部已启用的预设）。")}{" "}
				{t("运行中也能修改，只影响之后添加的成员；已停用或已删除的预设不会出现在上面，也不会再被使用。")}
			</Text>
			{enabled.length === 0 ? (
				<Alert
					type="info"
					showIcon
					className="ui-page__alert"
					title={t("还没有启用的预设 Agent，可到 设置 → 预设 Agent 创建。")}
				/>
			) : (
				<Space orientation="vertical" size={6} className="enginehub-presets">
					{enabled.map((preset) => (
						<Checkbox
							key={preset.id}
							checked={selected.includes(preset.id)}
							title={preset.description || undefined}
							onChange={(event) =>
								onChange(
									event.target.checked ? [...selected, preset.id] : selected.filter((id) => id !== preset.id),
								)
							}
						>
							<Space size={8} wrap>
								<Text>{preset.name}</Text>
								<Text type="secondary">{t("粗估 {count} tokens", { count: preset.tokens })}</Text>
							</Space>
						</Checkbox>
					))}
				</Space>
			)}
			<Checkbox
				checked={engine.presetOptional}
				className="enginehub-optional"
				onChange={(event) => onChangeOptional(event.target.checked)}
			>
				{t("允许成员不指定预设（没有合适预设时，协调者添加成员可以省略 preset，成员用默认 Agent 执行）")}
			</Checkbox>
			<Alert
				type={stuck ? "warning" : "info"}
				showIcon
				className="ui-page__alert"
				title={
					engine.presetOptional
						? t(
								"关掉它，协调者就必须为每个成员指定一个预设；没有合适的时候也不能退回默认 Agent，添加成员会被拒绝。",
							)
						: stuck
							? t(
									"已要求每个成员都必须指定预设，但当前没有可用预设：协调者无法添加任何成员，请勾选上面的预设，或重新允许使用默认 Agent。",
								)
							: t("已要求每个成员都必须指定预设（当前可选 {count} 个）；省略 preset 添加成员会被拒绝。", {
									count: allowed,
								})
				}
			/>
		</div>
	);
}

function TargetsBox({ engineId, onSend }: { engineId: string; onSend: (message: unknown) => void }) {
	const [appendText, setAppendText] = useState("");
	return (
		<div className="enginehub-targets">
			<Space.Compact style={{ width: "100%" }}>
				<Input
					placeholder={t("追加目标（一行一个，可带备注）…")}
					value={appendText}
					onChange={(event) => setAppendText(event.target.value)}
				/>
				<Button
					type="primary"
					disabled={!appendText.trim()}
					onClick={() => {
						onSend({ type: "engine_add_targets", id: engineId, targets: appendText });
						setAppendText("");
					}}
				>
					{t("追加")}
				</Button>
			</Space.Compact>
		</div>
	);
}

/**
 * How long a run ran in milliseconds, or null when that is not known: it never
 * started (a start of 0 is a record from before starts were kept), it is not
 * running and has not ended (a paused run; the time it ran so far is not
 * kept), or it is a legacy run the migration stopped from wherever it stood,
 * often after a long pause. Exported for its test.
 */
export function engineElapsedMs(
	engine: Pick<SentinelEngine, "architecture" | "status" | "startedAt" | "endedAt">,
	now: number,
): number | null {
	const startedAt = engine.startedAt && engine.startedAt > 0 ? engine.startedAt : null;
	if (startedAt === null) return null;
	if (engine.status === "paused" || engine.status === "scheduled") return null;
	if (engine.status === "stopped" && engine.architecture === "legacy") return null;
	const endedAt = engine.endedAt ?? (engine.status === "running" ? now : null);
	return endedAt === null ? null : endedAt - startedAt;
}

/** The read-only task board of a legacy run's history. Exported for its test: the empty state of that history. */
export function TaskBoard(props: { engine: SentinelEngine; onOpenTask(taskId: string): void }) {
	const tasks = props.engine.tasks;
	return (
		<section className="engine-workspace-tasks" aria-label={t("任务看板")}>
			<div className="engine-workspace__panel-head">
				<Text strong>{t("任务")}</Text>
				<Text type="secondary">{t("{count} 个任务", { count: tasks.length })}</Text>
			</div>
			<div className="engine-workspace-tasks__list">
				{tasks.length === 0 ? (
					<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("这份历史没有留下任务记录。")} />
				) : null}
				{tasks.map((task) => (
					<div key={task.id} className="engine-workspace-task">
						<button
							type="button"
							className="engine-workspace-task__open"
							onClick={() => props.onOpenTask(task.id)}
						>
							<span className="engine-workspace-task__heading">
								<span className="engine-workspace-task__title" title={task.title}>
									{task.title}
								</span>
								<Badge
									status={
										task.status === "done"
											? "success"
											: task.status === "running"
												? "processing"
												: task.status === "failed"
													? "error"
													: task.status === "blocked" || task.status === "paused"
														? "warning"
														: "default"
									}
									text={TASK_STATUS_LABELS[task.status]}
								/>
							</span>
							<span className="engine-workspace-task__meta">
								{task.presetName ?? t("默认 Agent")} · {t("第 {count} 次", { count: task.attempt })}
								{task.vulns > 0 ? ` · ${t("{count} 条", { count: task.vulns })}` : ""}
							</span>
							{task.error || task.summary || task.target ? (
								<span
									className={
										task.error ? "engine-workspace-task__preview is-error" : "engine-workspace-task__preview"
									}
									title={task.error ?? task.summary ?? task.target ?? undefined}
								>
									{task.error ?? task.summary ?? task.target}
								</span>
							) : null}
						</button>
					</div>
				))}
			</div>
		</section>
	);
}

function TaskModal(props: {
	task: SentinelEngineTask | null;
	events: SentinelSubagentEvent[];
	onClose(): void;
	onOpenInChat(taskId: string): void;
}) {
	const task = props.task;
	if (!task) return null;
	return (
		<Modal
			open
			width={880}
			onCancel={props.onClose}
			footer={null}
			destroyOnHidden
			className="engine-task-modal"
			title={
				<Space size={8} wrap>
					<Text strong>{task.title}</Text>
					<Tag
						color={task.status === "done" ? "green" : task.status === "failed" ? "red" : "processing"}
						variant="filled"
					>
						{TASK_STATUS_LABELS[task.status]}
					</Tag>
				</Space>
			}
		>
			<Space size={8} wrap className="enginehub-taskops">
				{task.sessionId ? (
					<Button size="small" onClick={() => props.onOpenInChat(task.id)}>
						{t("在对话中打开")}
					</Button>
				) : null}
				<Button size="small" type="primary" onClick={props.onClose}>
					{t("关闭")}
				</Button>
			</Space>

			<Descriptions
				size="small"
				column={{ xs: 1, sm: 2 }}
				bordered
				className="enginehub-taskdesc"
				items={[
					{ key: "target", label: t("目标"), children: task.target ?? "—" },
					{ key: "preset", label: t("预设 Agent"), children: task.presetName ?? t("默认 Agent") },
					{ key: "attempt", label: t("派发次数"), children: t("第 {count} 次", { count: task.attempt }) },
					{ key: "workspace", label: t("工作目录"), children: <Text code>/work/tasks/{task.workspace}</Text> },
					{ key: "rounds", label: t("轮数上限"), children: task.roundLimit },
					{ key: "tokens", label: t("用量"), children: `${formatUsage(task.usage?.total)} tokens` },
					{
						key: "elapsed",
						label: t("耗时"),
						children: task.startedAt ? formatDuration((task.endedAt ?? Date.now()) - task.startedAt) : "—",
					},
					{ key: "vulns", label: t("中枢提交"), children: t("{count} 条", { count: task.vulns }) },
				]}
			/>

			<Text strong>{task.status === "running" ? t("当前结论") : t("结论")}</Text>
			{task.error ? <Alert type="error" showIcon className="ui-page__alert" title={task.error} /> : null}
			<pre className="enginehub-pre">{task.summary ?? t("（暂无）")}</pre>

			<Text strong>{t("任务指令（指挥官原文）")}</Text>
			<pre className="enginehub-pre">{task.objective}</pre>

			<TaskExecution key={task.id} events={props.events} status={task.status} />
		</Modal>
	);
}

function ScheduleStrip({ schedule }: { schedule: SentinelEngineSchedule }) {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		if (schedule.phase === "finished") return;
		const timer = window.setInterval(() => setNow(Date.now()), 15_000);
		return () => window.clearInterval(timer);
	}, [schedule.phase]);
	const next = nextPlanStep(schedule);
	const steps: Array<{ action: SentinelEngineScheduleAction; at: number }> = [
		{ action: "start", at: schedule.startAt },
	];
	if (schedule.pauseAt !== null) steps.push({ action: "pause", at: schedule.pauseAt });
	if (schedule.resumeAt !== null) steps.push({ action: "resume", at: schedule.resumeAt });
	if (schedule.deadlineAt !== null) steps.push({ action: "deadline", at: schedule.deadlineAt });
	const phaseColor =
		schedule.phase === "running"
			? "processing"
			: schedule.phase === "paused"
				? "warning"
				: schedule.phase === "finished"
					? "default"
					: "blue";
	return (
		<Card
			size="small"
			className="enginehub-schedule"
			title={
				<Space size={8} wrap>
					<Text strong>{t("定时计划")}</Text>
					<Tag color={phaseColor} variant="filled">
						{SCHEDULE_PHASE_LABELS[schedule.phase]}
					</Tag>
					<Text type="secondary">{schedule.timezone}</Text>
				</Space>
			}
		>
			<Text type="secondary">
				{next
					? t("下次{action} {time}（{remaining}）", {
							action: SCHEDULE_ACTION_LABELS[next.action],
							time: formatZonedDateTime(next.at, schedule.timezone),
							remaining: formatRemaining(next.at, now),
						})
					: schedule.phase === "running"
						? t("无后续计划动作，运行至工程完成")
						: schedule.phase === "finished"
							? SCHEDULE_FINISH_LABELS[schedule.finishedReason ?? "manual"]
							: ""}
			</Text>
			{schedule.repeatDaily ? (
				<Text type="secondary" className="enginehub-schedule__repeat">
					{t("工程完成后，将在次日相同时区时间新建下一轮；未完成或手动干预时不会重叠启动。")}
				</Text>
			) : null}
			<Space size={16} wrap className="enginehub-schedule__steps">
				{steps.map((step) => {
					const done = schedule.applied.includes(step.action);
					const current = next?.action === step.action;
					return (
						<Space key={step.action} size={6}>
							<Tag color={done ? "green" : current ? "processing" : "default"} variant="filled">
								{done ? "✓" : current ? "→" : "·"}
							</Tag>
							<Text>{SCHEDULE_ACTION_LABELS[step.action]}</Text>
							<Text type="secondary">{formatZonedDateTime(step.at, schedule.timezone)}</Text>
						</Space>
					);
				})}
			</Space>
		</Card>
	);
}

function ScheduleFields({
	draft,
	onChange,
	timezone,
	showTimezone = true,
}: {
	draft: ScheduleDraft;
	onChange: (next: ScheduleDraft) => void;
	timezone: string;
	/** False where the caller already states the timezone, so the field is not repeated. */
	showTimezone?: boolean;
}) {
	const set = <K extends keyof ScheduleDraft>(key: K, value: ScheduleDraft[K]): void =>
		onChange({ ...draft, [key]: value });
	const lastStep = draft.resumeAt || draft.pauseAt || draft.startAt;
	return (
		<Form layout="vertical" requiredMark={false} className="enginehub-scheduleform">
			<Row gutter={12}>
				<Col xs={24} md={showTimezone ? 12 : 24}>
					<Form.Item label={t("开始时间")} className="enginehub-scheduleform__start">
						<Input
							type="datetime-local"
							value={draft.startAt}
							min={toLocalInputValue(Date.now())}
							onChange={(event) => set("startAt", event.target.value)}
						/>
					</Form.Item>
				</Col>
				{showTimezone ? (
					<Col xs={24} md={12}>
						<Form.Item label={t("时区")}>
							<Text type="secondary">{t("{timezone}（浏览器时区）", { timezone })}</Text>
						</Form.Item>
					</Col>
				) : null}
			</Row>
			<Checkbox checked={draft.repeatDaily} onChange={(event) => set("repeatDaily", event.target.checked)}>
				{t("工程完成后每天循环新建一轮")}
			</Checkbox>
			{draft.repeatDaily ? (
				<Text type="secondary" className="enginehub-scheduleform__repeat-hint">
					{t(
						"每轮都会创建独立工程记录；当天这一轮未完成时，不会并发启动下一轮。暂停、终止、启动失败或服务重启会停止后续计划。",
					)}
				</Text>
			) : null}
			<Checkbox checked={draft.pauseEnabled} onChange={(event) => set("pauseEnabled", event.target.checked)}>
				{t("中途暂停，并在指定时间自动恢复")}
			</Checkbox>
			{draft.pauseEnabled ? (
				<Row gutter={12} className="enginehub-scheduleform__row">
					<Col xs={24} md={12}>
						<Form.Item label={t("暂停时间")}>
							<Input
								type="datetime-local"
								value={draft.pauseAt}
								min={draft.startAt}
								onChange={(event) => set("pauseAt", event.target.value)}
							/>
						</Form.Item>
					</Col>
					<Col xs={24} md={12}>
						<Form.Item label={t("恢复时间")}>
							<Input
								type="datetime-local"
								value={draft.resumeAt}
								min={draft.pauseAt || draft.startAt}
								onChange={(event) => set("resumeAt", event.target.value)}
							/>
						</Form.Item>
					</Col>
				</Row>
			) : null}
			<Checkbox checked={draft.deadlineEnabled} onChange={(event) => set("deadlineEnabled", event.target.checked)}>
				{t("设置最晚停止时间；到点未完成则暂停，等待操作员决定")}
			</Checkbox>
			{draft.deadlineEnabled ? (
				<Form.Item label={t("最晚停止时间")} className="enginehub-scheduleform__row">
					<Input
						type="datetime-local"
						value={draft.deadlineAt}
						min={lastStep}
						onChange={(event) => set("deadlineAt", event.target.value)}
					/>
				</Form.Item>
			) : null}
			<Text type="secondary">
				{t(
					"到点暂停会立即中断正在运行的 Agent，保留会话，恢复时自动续跑。服务重启会暂停工程并停用计划，需要操作员手动继续。",
				)}
			</Text>
		</Form>
	);
}

/** One titled block of the settings step: two per row and equal height, or the whole row when `wide`. */
function SettingsGroup({
	title,
	note,
	wide = false,
	children,
}: {
	title: string;
	note?: string;
	wide?: boolean;
	children: ReactNode;
}) {
	return (
		<section className={wide ? "enginewiz-group enginewiz-group--wide" : "enginewiz-group"}>
			<header className="enginewiz-group__head">
				<Text strong>{title}</Text>
				{note ? <Text type="secondary">{note}</Text> : null}
			</header>
			{children}
		</section>
	);
}

/** A labelled number input of the limits grid. */
function LimitField({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="enginewiz-field">
			<Text type="secondary">{label}</Text>
			{children}
		</div>
	);
}

function ScheduleModal({
	schedule,
	onClose,
	onSave,
}: {
	schedule: SentinelEngineSchedule;
	onClose: () => void;
	onSave: (schedule: SentinelEngineScheduleInput) => void;
}) {
	const [draft, setDraft] = useState(() => draftFromSchedule(schedule));
	const [error, setError] = useState<string | null>(null);
	return (
		<Modal
			open
			width={720}
			title={t("修改定时计划")}
			okText={t("保存计划")}
			cancelText={t("取消")}
			onCancel={onClose}
			destroyOnHidden
			onOk={() => {
				const parsed = parseScheduleDraft(draft);
				if (!parsed.schedule) {
					setError(parsed.error ?? t("计划无效"));
					return;
				}
				onSave(parsed.schedule);
			}}
		>
			{error ? <Alert type="error" showIcon className="ui-page__alert" title={error} /> : null}
			<ScheduleFields
				draft={draft}
				onChange={(next) => {
					setDraft(next);
					setError(null);
				}}
				timezone={browserTimezone()}
			/>
		</Modal>
	);
}

export { composeTeamBrief };

/** Independent verifiers start off for every new run; the operator can enable them in execution settings. */
export function defaultVerifiersEnabled(): boolean {
	return false;
}

/** How a new run starts; "manual" saves a split task group for the operator to start later. */
export type EngineCreateStartMode = "now" | "scheduled" | "manual";

/** The start-mode choices offered by the launchpad. */
export function engineCreateStartOptions(splitActive: boolean): Array<{
	value: EngineCreateStartMode;
	label: string;
	disabled?: boolean;
}> {
	if (splitActive) {
		return [
			{ value: "now", label: t("立即启动") },
			{ value: "manual", label: t("手动开启") },
			{ value: "scheduled", label: t("定时启动"), disabled: true },
		];
	}
	return [
		{ value: "now", label: t("立即启动") },
		{ value: "scheduled", label: t("定时启动") },
		{ value: "manual", label: t("手动启动") },
	];
}

/** A split task group starts now unless the operator chose manual start. */
export function splitGroupStart(startMode: EngineCreateStartMode): "now" | "manual" {
	return startMode === "manual" ? "manual" : "now";
}

/** Primary button label for submitting a split task group. */
export function splitSubmitLabel(startMode: EngineCreateStartMode, count: number, concurrency: number): string {
	return startMode === "manual"
		? t("拆分并保存任务组（{count} 个任务 · 并发 {concurrency}）→", { count, concurrency })
		: t("拆分并启动任务组（{count} 个任务 · 并发 {concurrency}）→", { count, concurrency });
}

export function CreateEngineForm(props: {
	securityCheck: boolean;
	/** Two-step generic swarm team wizard (新建蜂群): task brief + optional report, then run settings. */
	team?: boolean;
	onSecurityCreated(id: string): void;
	doctrines: SentinelDoctrineView[];
	presets: SentinelPresetView[];
	hasProject: boolean;
	project: SentinelProjectInfo | null;
	judgeAvailable: boolean;
	onCancel(): void;
	/** Submits one create input normally, or a split task group with its settings when split mode is on. */
	onSubmit(
		inputs: SentinelEngineCreateInput[],
		group?: { name: string; concurrency: number; start: "now" | "manual" },
	): void;
}) {
	type WizardStep = 1 | 2 | 3 | 4;
	const team = props.team === true;
	const [step, setStep] = useState<WizardStep>(1);
	const [name, setName] = useState(props.securityCheck ? "安全检查" : "");
	const [brief, setBrief] = useState("");
	const [acceptanceGoal, setAcceptanceGoal] = useState("");
	const [optimizing, setOptimizing] = useState(false);
	const [optimizedBrief, setOptimizedBrief] = useState<string | null>(null);
	const [optimizeSource, setOptimizeSource] = useState("");
	const optimizeAbort = useRef<AbortController | null>(null);
	const [reportEnabled, setReportEnabled] = useState(false);
	const [securityRules, setSecurityRules] = useState<SecurityCheckRuleSummary[]>([]);
	const [rulesValid, setRulesValid] = useState(true);
	const [credentialsValid, setCredentialsValid] = useState(true);
	const settingsStep = props.securityCheck ? 4 : team ? 2 : 3;
	const [credentialTargets, setCredentialTargets] = useState<CredentialView[]>([]);
	const [requirements, setRequirements] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const request = useRef({ content: "", id: crypto.randomUUID() });
	const submissionLife = useRef(new AbortController());
	useEffect(() => {
		submissionLife.current = new AbortController();
		return () => submissionLife.current.abort();
	}, []);
	useEffect(() => () => optimizeAbort.current?.abort(), []);
	const [targets, setTargets] = useState("");
	/** Split mode: one independent engagement/swarm per non-empty target line. */
	const [splitMode, setSplitMode] = useState(false);
	const [files, setFiles] = useState<UploadFile<UploadedFile>[]>([]);
	const [selectedDoctrineId, setSelectedDoctrineId] = useState<string | null>(() =>
		team
			? null
			: props.securityCheck
				? "security-check"
				: props.doctrines.some((doctrine) => doctrine.id === "attack-defense-web")
					? "attack-defense-web"
					: null,
	);
	const selectedDoctrine = props.doctrines.find((doctrine) => doctrine.id === selectedDoctrineId);
	/** What the run's members may mount; the picked doctrine decides the starting point. A team starts with none. */
	const [capabilities, setCapabilities] = useState<SentinelEngineCapabilities>(() =>
		team
			? { droid: false, ios: false, credentials: false, localBoard: true, hives: false }
			: doctrineCapabilities(
					props.doctrines.find(
						(doctrine) =>
							doctrine.id ===
							(props.securityCheck
								? "security-check"
								: props.doctrines.some((item) => item.id === "attack-defense-web")
									? "attack-defense-web"
									: null),
					),
				),
	);
	/** Preset whitelist; empty means "no restriction" and is the default. */
	const [selectedPresets, setSelectedPresets] = useState<string[]>([]);
	const [presetsOpen, setPresetsOpen] = useState(false);
	const [presetQuery, setPresetQuery] = useState("");
	/** A task may run without a preset; allowing it is the default. */
	const [presetOptional, setPresetOptional] = useState(true);
	/** Independent verifier members/reviews default off for a new run (both team and engagement). */
	const [verifiersEnabled, setVerifiersEnabled] = useState<boolean>(defaultVerifiersEnabled);
	/** The kind of report the run writes and the template it follows. Nothing is chosen by default. */
	const [reportChoice, setReportChoice] = useState<ReportTemplateChoice | undefined>();
	const [concurrency, setConcurrency] = useState(10);
	const [roundLimit, setRoundLimit] = useState(5);
	const [maxRetries, setMaxRetries] = useState(1);
	const [tokenLimit, setTokenLimit] = useState("");
	const [timeLimitMin, setTimeLimitMin] = useState("");
	const [gateMode, setGateMode] = useState<SentinelEngineGateMode>("auto");
	// The rule mode the 规则 card lands on from a non-rule gate: the last one
	// chosen in this wizard, else 规则·拦截. Engines offer no 询问用户.
	const lastRuleGate = useRef<Exclude<SentinelRuleMode, "rule-ask">>("rule-block");
	useEffect(() => {
		if (isRuleMode(gateMode)) lastRuleGate.current = gateMode;
	}, [gateMode]);
	const [startMode, setStartMode] = useState<EngineCreateStartMode>("now");
	const [scheduleDraft, setScheduleDraft] = useState<ScheduleDraft>(() => emptyScheduleDraft());
	const [groupName, setGroupName] = useState("");
	const [groupConcurrency, setGroupConcurrency] = useState(3);
	const [formError, setFormError] = useState<string | null>(null);

	const enabledPresets = props.presets.filter((preset) => preset.enabled);
	const visiblePresets = enabledPresets.filter((preset) =>
		`${preset.name}\n${preset.description}`.toLocaleLowerCase().includes(presetQuery.trim().toLocaleLowerCase()),
	);
	const uploading = files.some((file) => file.status === "uploading");
	const failedUploads = files.some(
		(file) => file.status !== "uploading" && (file.status !== "done" || !file.response),
	);
	const attachments = files.flatMap((file) => (file.status === "done" && file.response ? [file.response] : []));
	const splitLines = splitTaskLines(team ? brief : targets);
	const splitCount = splitLines.length;
	const splitActive = !props.securityCheck && splitMode && splitCount >= 2;
	const defaultGroupName = name.trim()
		? getLanguage() === "en"
			? `${name.trim()} task group`
			: `${name.trim()} 任务组`
		: "";
	const effectiveGroupConcurrency = splitActive
		? Math.max(1, Math.min(groupConcurrency, splitCount))
		: groupConcurrency;
	useEffect(() => {
		if (splitMode && splitCount < 2) setSplitMode(false);
	}, [splitMode, splitCount]);
	useEffect(() => {
		if (splitActive && startMode === "scheduled") setStartMode("now");
	}, [splitActive, startMode]);
	const stepMeta = props.securityCheck
		? [
				{ step: 1 as const, title: "选择规则", hint: "检查内容" },
				{ step: 2 as const, title: "输入目标", hint: "范围与名称" },
				{ step: 3 as const, title: "关联凭据中心", hint: "可选的凭据目标" },
				{ step: 4 as const, title: "执行配置", hint: "Agent、时间与上限" },
			]
		: team
			? [
					{ step: 1 as const, title: t("任务说明"), hint: t("名称与任务") },
					{
						step: 2 as const,
						title: getLanguage() === "en" ? "Run settings" : "执行配置",
						hint: t("Agent、时间与上限"),
					},
				]
			: [
					{ step: 1 as const, title: t("指挥思路"), hint: t("思路与 Agent") },
					{ step: 2 as const, title: t("目标"), hint: t("范围与名称") },
					{
						step: 3 as const,
						title: getLanguage() === "en" ? "Run settings" : "执行配置",
						hint: t("时间与上限"),
					},
				];
	const selectedPresetLabel =
		selectedPresets.length === 0 ? t("Agent 不限制") : t("{count} 个 Agent 预设", { count: selectedPresets.length });

	/** Validation is per step so "下一步" never skips a blocking field. */
	function validateStep(target: WizardStep): string | null {
		if (target === 1 && props.securityCheck)
			return !securityRules.length
				? "请至少选择一条检查规则"
				: !rulesValid
					? "请确认已选规则的当前版本后继续"
					: null;
		if (target === 1 && team) {
			if (!name.trim()) return t("请填写蜂群名称");
			if (!props.project) return t("请先选择项目");
			if (!brief.trim()) return t("请填写任务说明");
			if (reportEnabled && !reportChoice) return t("请选择报告类型和模板");
			return null;
		}
		if (target === 1 && !team) {
			if (!selectedDoctrine) return getLanguage() === "en" ? "Choose one command doctrine." : "请选择一个指挥思路";
			return null;
		}
		if (target === 2 && !team) {
			if (!name.trim()) return props.securityCheck ? "请填写检查名称" : t("请填写工程名称");
			if (!props.project) return t("请先选择项目");
			if (uploading) return getLanguage() === "en" ? "Wait for uploads to finish." : "请等待文件上传完成。";
			if (failedUploads)
				return getLanguage() === "en"
					? "Remove or upload failed files again."
					: "请移除上传失败的文件，或重新上传。";
			if (attachments.some((file) => file.projectId !== props.project?.id))
				return getLanguage() === "en" ? "Project changed; upload the files again." : "项目已切换，请重新上传文件。";
			if (!props.securityCheck && targets.trim() === "" && attachments.length === 0)
				return getLanguage() === "en" ? "Describe the targets or attach a file." : "请填写目标描述或上传附件。";
			return null;
		}
		if (props.securityCheck && target === 3) {
			if (!credentialsValid) return "请确认已选凭据的当前版本后继续";
			return targets.trim() || attachments.length || credentialTargets.length || requirements.trim()
				? null
				: "请关联凭据目标，或返回上一步输入目标或检查要求。";
		}
		if (!props.securityCheck && !team && !selectedDoctrine) return "请选择一个指挥思路";
		if (!props.securityCheck && !team && !reportChoice) return t("请选择报告类型和模板");
		if (team && reportEnabled && !reportChoice) return t("请选择报告类型和模板");
		if (!splitActive && startMode === "scheduled") {
			const parsed = parseScheduleDraft(scheduleDraft);
			return parsed.schedule ? null : (parsed.error ?? t("定时计划无效"));
		}
		return null;
	}

	function optimizeBrief(): void {
		const original = brief.trim();
		if (!original || optimizing || submitting) return;
		optimizeAbort.current?.abort();
		const controller = new AbortController();
		optimizeAbort.current = controller;
		setOptimizeSource(original);
		setOptimizing(true);
		setFormError(null);
		void optimizeTaskBrief(original, controller.signal)
			.then((result) => {
				if (!controller.signal.aborted) setOptimizedBrief(result);
			})
			.catch((reason: unknown) => {
				if (!controller.signal.aborted) {
					setFormError(reason instanceof Error ? reason.message : t("优化失败"));
				}
			})
			.finally(() => {
				if (optimizeAbort.current === controller) {
					optimizeAbort.current = null;
					if (!controller.signal.aborted) setOptimizing(false);
				}
			});
	}

	function goToStep(target: WizardStep): void {
		if (target > step) {
			for (let current = step; current < target; current += 1) {
				const error = validateStep(current as WizardStep);
				if (error) {
					setStep(current as WizardStep);
					setFormError(error);
					return;
				}
			}
		}
		setStep(target);
		setFormError(null);
	}

	function submit(): void {
		if (submitting) return;
		for (const { step: current } of stepMeta) {
			const error = validateStep(current);
			if (error) {
				setStep(current);
				setFormError(error);
				return;
			}
		}
		const parsed = !splitActive && startMode === "scheduled" ? parseScheduleDraft(scheduleDraft) : {};
		if (!splitActive && startMode === "scheduled" && !parsed.schedule) {
			setFormError(parsed.error ?? t("定时计划无效"));
			return;
		}
		setFormError(null);
		if (!props.securityCheck && !team && !selectedDoctrine) return;
		// Every step was validated above, the settings step included: the report has its template.
		if (!props.securityCheck && !team && !reportChoice) return;
		if (team && reportEnabled && !reportChoice) return;
		const limits = {
			concurrency,
			roundLimit,
			maxRetries,
			tokenLimit: tokenLimit.trim() ? Number.parseInt(tokenLimit, 10) : null,
			timeLimitMin: timeLimitMin.trim() ? Number.parseInt(timeLimitMin, 10) : null,
		};
		const input: SentinelEngineCreateInput = team
			? {
					kind: "team",
					name: name.trim(),
					brief: composeTeamBrief(brief, acceptanceGoal),
					...(reportEnabled && reportChoice ? { reportTemplateId: reportChoice.templateId } : {}),
					presetIds: selectedPresets,
					presetOptional,
					verifiersEnabled,
					limits,
					gateMode,
					capabilities: capabilitiesForCreate(capabilities),
					schedule: parsed.schedule,
					...(startMode === "manual" ? { manualStart: true } : {}),
				}
			: {
					name: name.trim(),
					reportTemplateId: reportChoice?.templateId ?? "",
					targets: engineTargetText(targets, attachments, props.project?.id ?? ""),
					doctrines: props.securityCheck ? ["security-check"] : selectedDoctrine ? [selectedDoctrine.id] : [],
					presetIds: selectedPresets,
					presetOptional,
					...(props.securityCheck ? {} : { verifiersEnabled }),
					limits,
					gateMode,
					capabilities: props.securityCheck
						? capabilitiesForCreate({ droid: false, ios: false, credentials: false, localBoard: true, hives: false })
						: capabilitiesForCreate(capabilities),
					schedule: parsed.schedule,
					...(startMode === "manual" ? { manualStart: true } : {}),
				};
		if (!props.securityCheck) {
			if (splitActive) {
				const baseInput: SentinelEngineCreateInput = { ...input };
				delete baseInput.schedule;
				delete baseInput.manualStart;
				const inputs = buildSplitCreateInputs(baseInput, splitTaskLines(team ? brief : targets), {
					acceptanceGoal,
					attachments,
					projectId: props.project?.id ?? "",
				});
				props.onSubmit(inputs, {
					name: groupName.trim() || defaultGroupName || t("任务组"),
					concurrency: Math.max(1, Math.min(groupConcurrency, inputs.length)),
					start: splitGroupStart(startMode),
				});
				return;
			}
			props.onSubmit([input]);
			return;
		}
		const body = {
			projectId: props.project?.id,
			input,
			requirements,
			rules: securityRules.map(({ id, version }) => ({ id, version })),
			credentials: credentialTargets.map(({ id, revision }) => ({ id, revision })),
		};
		const content = JSON.stringify(body);
		if (request.current.content !== content) request.current = { content, id: crypto.randomUUID() };
		setSubmitting(true);
		void securityCheckRequest<{ engineId: string }>(
			"/submit",
			{ ...body, requestId: request.current.id },
			submissionLife.current.signal,
		)
			.then((result) => {
				if (!submissionLife.current.signal.aborted) props.onSecurityCreated(result.engineId);
			})
			.catch((e: unknown) => {
				if (!submissionLife.current.signal.aborted) setFormError(e instanceof Error ? e.message : "提交失败");
			})
			.finally(() => {
				if (!submissionLife.current.signal.aborted) setSubmitting(false);
			});
	}

	function next(): void {
		const error = validateStep(step);
		if (error) {
			setFormError(error);
			return;
		}
		if (step < settingsStep) {
			if (optimizing) {
				optimizeAbort.current?.abort();
				optimizeAbort.current = null;
				setOptimizing(false);
			}
			setStep((step + 1) as WizardStep);
			setFormError(null);
			return;
		}
		submit();
	}

	const nextLabel =
		step < settingsStep
			? props.securityCheck
				? `下一步：${stepMeta[step]?.title ?? ""}`
				: team
					? getLanguage() === "en"
						? "Next: run settings →"
						: "下一步：执行配置 →"
					: step === 1
						? getLanguage() === "en"
							? "Next: targets →"
							: "下一步：目标 →"
						: t("下一步：执行配置 →")
			: startMode === "scheduled"
				? splitActive
					? t("拆分并保存 {count} 个计划 →", { count: splitCount })
					: t("保存计划")
				: props.securityCheck
					? startMode === "manual"
						? t("保存检查")
						: "提交检查"
					: splitActive
						? splitSubmitLabel(startMode, splitCount, effectiveGroupConcurrency)
						: startMode === "manual"
							? team
								? t("保存蜂群")
								: t("保存工程")
							: team
								? t("启动蜂群 →")
								: t("启动工程 →");

	const splitButton = (
		<Tooltip
			placement="topRight"
			title={
				<div className="enginewiz-split-tip">
					<strong>{t("按行拆分任务")}</strong>
					<span>
						{team
							? t(
									"按「一行一条」拆成多个蜂群任务：每行各创建一个任务，其余配置沿用当前表单；空行忽略，至少 2 行，名称自动编号为「原名 1、原名 2…」。这些任务归入同一个任务组，按任务并发上限排队启动。",
								)
							: t(
									"按「一行一条」拆成多个工程任务：每行各创建一个任务，其余配置沿用当前表单；空行忽略，至少 2 行，名称自动编号为「原名 1、原名 2…」。这些任务归入同一个任务组，按任务并发上限排队启动。",
								)}
					</span>
					<span className="enginewiz-split-tip__hint">
						{splitActive
							? t("已开启拆分，再次点击可取消。")
							: splitCount >= 2
								? t("当前可拆为 {count} 个任务，点击开启。", { count: splitCount })
								: team
									? t("当前不足 2 行任务，至少写 2 行才能拆分。")
									: t("当前不足 2 行目标，至少写 2 行才能拆分。")}
					</span>
				</div>
			}
		>
			<span className="enginewiz-split-trigger">
				<Button
					size="small"
					type={splitActive ? "primary" : "default"}
					icon={<SplitCellsOutlined />}
					aria-pressed={splitActive}
					disabled={splitCount < 2 || submitting}
					onClick={() => {
						setSplitMode((active) => !active);
						setFormError(null);
					}}
				>
					{t("拆分任务")}
				</Button>
			</span>
		</Tooltip>
	);

	const splitStatus = splitActive ? (
		<Text type="secondary" className="enginewiz-split-status">
			{team
				? t("已开启拆分：将创建 {count} 个蜂群任务并归入一个任务组", { count: splitCount })
				: t("已开启拆分：将创建 {count} 个工程任务并归入一个任务组", { count: splitCount })}
		</Text>
	) : null;

	const agentSettings = (
		<div className="enginewiz-agent-entry">
			<div className="enginewiz-agent-entry__summary">
				<Text>{t("Agent 白名单")}</Text>
				<Text type="secondary">
					{selectedPresetLabel} ·{" "}
					{presetOptional
						? getLanguage() === "en"
							? "Default agent allowed"
							: "允许默认 Agent"
						: getLanguage() === "en"
							? "Preset required"
							: "必须指定预设"}
				</Text>
			</div>
			<Button size="small" type="link" icon={<SettingOutlined />} onClick={() => setPresetsOpen(true)}>
				{t("配置")}
			</Button>
		</div>
	);

	const capabilityControls = (
		<Space size={24} wrap className="enginewiz-capabilities__switches">
			<Space size={8}>
				<Switch
					checked={capabilities.droid}
					onChange={(checked) => setCapabilities((previous) => ({ ...previous, droid: checked }))}
				/>
				<Text>{t("安卓")}</Text>
			</Space>
			<Space size={8}>
				<Switch
					checked={capabilities.ios}
					onChange={(checked) => setCapabilities((previous) => ({ ...previous, ios: checked }))}
				/>
				<Text>{t("iOS")}</Text>
			</Space>
			<Space size={8}>
				<Switch
					checked={capabilities.credentials}
					onChange={(checked) => setCapabilities((previous) => ({ ...previous, credentials: checked }))}
				/>
				<Text>{t("凭据中心")}</Text>
			</Space>
			<Space size={8}>
				<Switch
					checked={capabilities.hives === true}
					onChange={(checked) => setCapabilities((previous) => ({ ...previous, hives: checked }))}
				/>
				<Text>{t("多蜂巢分区")}</Text>
			</Space>
		</Space>
	);

	return (
		<div className="enginewiz">
			<div className="enginewiz-head">
				<div>
					<Title level={4} className="enginewiz-title">
						{props.securityCheck ? "新建检查" : team ? t("新建蜂群") : t("新建工程")}
					</Title>
					<Text type="secondary">
						{props.securityCheck
							? "选择检查规则，输入目标，按需关联凭据中心，最后配置执行。"
							: team
								? verifiersEnabled
									? t("填写任务说明，再配置执行。协调者会组建具名团队，通过共享黑板协作与独立验证完成任务。")
									: t("填写任务说明，再配置执行。协调者会组建具名执行者团队，通过共享黑板协作完成任务（已关闭独立验证者）。")
								: getLanguage() === "en"
									? "Choose one command doctrine, add targets, then configure execution."
									: "先选择一个指挥思路，再添加目标，最后配置执行。"}
					</Text>
				</div>
				<Button disabled={submitting} onClick={props.onCancel}>
					{t("取消")}
				</Button>
			</div>

			<div className="enginewiz-progress">
				<Steps
					current={step - 1}
					size="small"
					className="enginewiz-steps"
					items={stepMeta.map((item) => ({ title: item.title }))}
				/>
				<Text type="secondary" className="enginewiz-step-hint">
					{getLanguage() === "en" && !props.securityCheck
						? `Step ${step} / ${stepMeta.length} · ${stepMeta[step - 1]?.hint ?? ""}`
						: `第 ${step} 步 / 共 ${stepMeta.length} 步 · ${stepMeta[step - 1]?.hint ?? ""}`}
				</Text>
			</div>

			<Row gutter={[16, 16]}>
				<Col xs={24} lg={props.securityCheck && (step === 1 || step === 3) ? 24 : 16}>
					<Card
						size="small"
						title={
							getLanguage() === "en" && !props.securityCheck
								? `Step ${step} · ${stepMeta[step - 1]?.title ?? ""}`
								: `第 ${step} 步 · ${stepMeta[step - 1]?.title ?? ""}`
						}
					>
						{formError ? <Alert type="error" showIcon className="ui-page__alert" title={formError} /> : null}

						{props.securityCheck && step === 1 && (
							<SecurityCheckRules
								selectedRules={securityRules}
								onChange={setSecurityRules}
								onValidityChange={setRulesValid}
							/>
						)}
						{team && step === 1 ? (
							<Form layout="vertical" requiredMark={false}>
								<Form.Item label={t("蜂群名称")} required>
									<Input
										value={name}
										onChange={(event) => {
											setName(event.target.value);
											setFormError(null);
										}}
										placeholder={t("如：资料整理小组")}
									/>
								</Form.Item>
								<Form.Item
									label={t("任务说明")}
									required
									extra={t("写清目标、范围、产出和验收要求；协调者会据此拆分分工，成员看不到你的对话。")}
								>
									<Input.TextArea
										value={brief}
										onChange={(event) => {
											setBrief(event.target.value);
											setFormError(null);
										}}
										autoSize={{ minRows: 8, maxRows: 18 }}
										placeholder={t(
											"例如：整理仓库中的接口文档，找出缺失的鉴权说明并给出修改清单",
										)}
									/>
									<div className="enginewiz-brief-actions">
										{splitStatus}
										{splitButton}
										<Button
											size="small"
											loading={optimizing}
											disabled={!brief.trim() || optimizing || submitting}
											onClick={optimizeBrief}
										>
											{optimizing ? t("优化中…") : t("一键优化")}
										</Button>
									</div>
								</Form.Item>
								<Form.Item
									label={t("验收目标（可选）")}
									extra={t("提交时会拼接在任务说明后面，作为协调者提炼 Goal 与验收标准的依据。")}
								>
									<Input.TextArea
										value={acceptanceGoal}
										onChange={(event) => {
											setAcceptanceGoal(event.target.value);
											setFormError(null);
										}}
										autoSize={{ minRows: 3, maxRows: 10 }}
										placeholder={t("例如：给一个客观目标，成功 RCE 为止、挖出 XXX 漏洞为止，请勿给主观目标")}
									/>
								</Form.Item>
								<Form.Item
									label={t("完成后生成报告（可选）")}
									extra={t(
										"默认不生成报告：结束时只保存最终结论；开启后按所选模板撰写总报告并归档到报告中心。",
									)}
								>
									<Switch
										checked={reportEnabled}
										onChange={(checked) => {
											setReportEnabled(checked);
											setFormError(null);
										}}
									/>
								</Form.Item>
								{reportEnabled ? (
									<ReportTemplatePicker
										value={reportChoice}
										onChange={(next) => {
											setReportChoice(next);
											setFormError(null);
										}}
										disabled={submitting}
									/>
								) : null}
							</Form>
						) : null}

						{!props.securityCheck && !team && step === 1 ? (
							<>
								{props.doctrines.length === 0 ? (
									<Alert
										type="warning"
										showIcon
										className="ui-page__alert"
										title={t("还没有可用的指挥思路，请先到「指挥思路」页面创建。")}
									/>
								) : (
									<Radio.Group
										value={selectedDoctrineId}
										onChange={(event) => {
											const id = event.target.value as string;
											setSelectedDoctrineId(id);
											// Each doctrine brings its own starting point; the operator
											// adjusts the switches after picking it.
											setCapabilities(
												doctrineCapabilities(props.doctrines.find((doctrine) => doctrine.id === id)),
											);
											setFormError(null);
										}}
										style={{ width: "100%" }}
										aria-label={t("指挥思路")}
									>
										<Space orientation="vertical" size={8} className="enginewiz-list">
											{props.doctrines.map((doctrine) => {
												const checked = selectedDoctrineId === doctrine.id;
												return (
													<Radio
														key={doctrine.id}
														value={doctrine.id}
														className={checked ? "enginewiz-card is-on" : "enginewiz-card"}
													>
														<Space size={6} wrap>
															<Text strong>{doctrine.name}</Text>
															{doctrine.builtin ? <Tag variant="filled">{t("内置")}</Tag> : null}
														</Space>
														<Text type="secondary" className="enginewiz-card__text">
															{doctrine.text.split("\n")[0]}
														</Text>
													</Radio>
												);
											})}
										</Space>
									</Radio.Group>
								)}

								<div className="enginewiz-capabilities">
									<div className="enginewiz-capabilities__head">
										<Text strong>{t("工具能力")}</Text>
										<Text type="secondary">
											{getLanguage() === "en"
												? "Every member session of this run mounts what is switched on here. Picking another doctrine restores that doctrine's own defaults."
												: "本工程每个成员的会话都会挂载这里打开的能力；换一条指挥思路会恢复成它自己的默认选择。"}
										</Text>
									</div>
									{capabilityControls}
								</div>

								{agentSettings}
							</>
						) : null}

						{step === 2 && !team ? (
							<Form layout="vertical" requiredMark={false}>
								{props.securityCheck && (
									<Form.Item label="补充检查要求（可选）">
										<Input.TextArea
											value={requirements}
											onChange={(e) => setRequirements(e.target.value)}
											autoSize={{ minRows: 2, maxRows: 8 }}
										/>
									</Form.Item>
								)}
								<Form.Item label={props.securityCheck ? "检查名称" : t("工程名称")} required>
									<Input
										value={name}
										onChange={(event) => {
											setName(event.target.value);
											setFormError(null);
										}}
										placeholder={selectedDoctrine?.nameHint ?? t("如：内网一批 Web 目标")}
									/>
								</Form.Item>
								<Form.Item
									label={t("目标清单")}
									required={!props.securityCheck}
									extra={props.securityCheck ? "也可留空，在下一步从凭据中心选择目标。" : undefined}
								>
									<Input.TextArea
										value={targets}
										onChange={(event) => {
											setTargets(event.target.value);
											setFormError(null);
										}}
										autoSize={{ minRows: 8, maxRows: 18 }}
										placeholder={
											selectedDoctrine?.targetsHint ??
											t("10.0.0.1 这台是 Web 服务器\n10.0.0.2\nhttp://target.example.com 只测登录功能")
										}
									/>
									{!props.securityCheck ? (
										<div className="enginewiz-split-bar">
											{splitStatus}
											{splitButton}
										</div>
									) : null}
									<EngineTargetFiles project={props.project} files={files} onChange={setFiles} />
								</Form.Item>
								<Text type="secondary">
									{t("目标越具体，协调者拆分出来的分工越稳。备注只给协调者看，不会被当作命令。")}
								</Text>
							</Form>
						) : null}

						{props.securityCheck && step === 3 && props.project && (
							<SecurityCheckCredentials
								key={props.project.id}
								projectId={props.project.id}
								selected={credentialTargets}
								onChange={setCredentialTargets}
								onValidityChange={setCredentialsValid}
							/>
						)}

						{step === settingsStep ? (
							<>
								{splitActive ? (
									<Alert
										type="info"
										showIcon
										className="ui-page__alert"
										title={
											team
												? t(
														"拆分任务已开启：将创建 {count} 个蜂群任务并归入一个任务组，沿用本页配置；同时最多运行 {concurrency} 个。",
														{
															count: splitCount,
															concurrency: effectiveGroupConcurrency,
														},
													)
												: t(
														"拆分任务已开启：将创建 {count} 个工程任务并归入一个任务组，沿用本页配置；同时最多运行 {concurrency} 个。",
														{
															count: splitCount,
															concurrency: effectiveGroupConcurrency,
														},
													)
										}
									/>
								) : null}
								{team ? (
									<>
										<div className="enginewiz-capabilities">
											<div className="enginewiz-capabilities__head">
												<Text strong>{t("工具能力")}</Text>
												<Text type="secondary">
													{t("蜂群每个成员的会话都会挂载这里打开的能力，默认全部关闭。")}
												</Text>
											</div>
											{capabilityControls}
										</div>
										{agentSettings}
									</>
								) : null}
								{props.securityCheck && agentSettings}
								<div className="enginewiz-grid">
									{!props.securityCheck ? (
										<SettingsGroup
											title={t("独立验证者")}
											note={verifiersEnabled ? t("已开启") : t("已关闭")}
										>
											<div className="enginewiz-inline">
												<Switch
													aria-label={t("启用独立验证者")}
													checked={verifiersEnabled}
													onChange={(checked) => {
														setVerifiersEnabled(checked);
														setFormError(null);
													}}
												/>
												<Text>{verifiersEnabled ? t("启用独立验证者") : t("已关闭独立验证者")}</Text>
											</div>
											<Text type="secondary" className="enginewiz-hint">
												{t(
													"开启后协调者会添加独立验证者并复核执行者成果；关闭后只添加执行者，分工默认免复核。",
												)}
											</Text>
										</SettingsGroup>
									) : null}
									{props.project && !team ? (
										<SettingsGroup
											title={getLanguage() === "en" ? "Final report" : "工程总报告"}
											note={getLanguage() === "en" ? "Required" : "必填"}
										>
											<ReportTemplatePicker
												value={reportChoice}
												onChange={(next) => {
													setReportChoice(next);
													setFormError(null);
												}}
												disabled={submitting}
											/>
											<Text type="secondary" className="enginewiz-hint">
												{getLanguage() === "en"
													? "Pick the kind of report, then a template of that kind. The final report follows it; change it before the engine starts or while it is paused."
													: "先选报告类型，再选该类型的模板。总报告按它撰写；工程未启动或已暂停时可以更换。"}
											</Text>
										</SettingsGroup>
									) : null}
									{splitActive ? (
										<SettingsGroup
											title={t("任务组")}
											note={t("并发 {concurrency} / {count}", {
												concurrency: effectiveGroupConcurrency,
												count: splitCount,
											})}
										>
											<div className="enginewiz-limits">
												<LimitField label={t("任务组名称")}>
													<Input
														value={groupName}
														placeholder={defaultGroupName || t("任务组名称")}
														onChange={(event) => {
															setGroupName(event.target.value);
															setFormError(null);
														}}
													/>
												</LimitField>
												<LimitField label={t("任务并发上限")}>
													<InputNumber
														min={1}
														max={splitCount}
														style={{ width: "100%" }}
														value={effectiveGroupConcurrency}
														onChange={(value) => {
															setGroupConcurrency(value ?? 1);
															setFormError(null);
														}}
													/>
												</LimitField>
											</div>
											<Text type="secondary" className="enginewiz-hint">
												{t(
													"共 {count} 个任务，最多同时运行 {concurrency} 个；其余 {queued} 个按顺序排队，每完成或终止一个自动补入下一个。",
													{
														count: splitCount,
														concurrency: effectiveGroupConcurrency,
														queued: Math.max(0, splitCount - effectiveGroupConcurrency),
													},
												)}
											</Text>
											<Text type="secondary" className="enginewiz-hint">
												{t(
													"运行中和已暂停的任务都占名额；暂停任务组只暂停调度，不影响正在运行的任务。",
												)}
											</Text>
										</SettingsGroup>
									) : null}
									<SettingsGroup
										title={t("启动方式")}
										note={t("时区 {timezone}", { timezone: browserTimezone() })}
									>
										<Segmented
											block
											value={startMode}
											onChange={(value) => {
												const next = value as EngineCreateStartMode;
												if (next === "scheduled" && splitActive) return;
												setStartMode(next);
												setFormError(null);
											}}
											options={engineCreateStartOptions(splitActive)}
										/>
										{splitActive ? (
											<Text type="secondary" className="enginewiz-hint">
												{t("拆分出的任务组可立即启动或手动开启，不支持定时启动。")}
											</Text>
										) : null}
										{startMode === "scheduled" ? (
											<div className="enginewiz-schedule">
												<ScheduleFields
													draft={scheduleDraft}
													onChange={(nextDraft) => {
														setScheduleDraft(nextDraft);
														setFormError(null);
													}}
													timezone={browserTimezone()}
													showTimezone={false}
												/>
											</div>
										) : splitActive && startMode === "manual" ? (
											<Text type="secondary" className="enginewiz-hint">
												{t("先保存任务组，成员保持排队；稍后在任务组里点「启动任务组」才开始调度。")}
											</Text>
										) : startMode === "manual" ? (
											<Text type="secondary" className="enginewiz-hint">
												{t("保存后不启动、不检查 Docker 环境；打开工程后点击「启动」再运行。")}
											</Text>
										) : (
											<Text type="secondary" className="enginewiz-hint">
												{t("保存后立即检查 Docker 环境并启动协调者。")}
											</Text>
										)}
									</SettingsGroup>

									<SettingsGroup
										title={t("执行上限")}
										note={getLanguage() === "en" ? "Where the run stops counting" : "跑到哪里算够"}
									>
										<div className="enginewiz-limits">
											<div className="enginewiz-limits__row">
												<LimitField label={t("最大并发任务")}>
													<InputNumber
														min={1}
														style={{ width: "100%" }}
														value={concurrency}
														onChange={(value) => setConcurrency(value ?? 1)}
													/>
												</LimitField>
												<LimitField label={t("单任务最大轮数")}>
													<InputNumber
														min={1}
														style={{ width: "100%" }}
														value={roundLimit}
														onChange={(value) => setRoundLimit(value ?? 1)}
													/>
												</LimitField>
												<LimitField label={t("每目标重试次数")}>
													<InputNumber
														min={0}
														style={{ width: "100%" }}
														value={maxRetries}
														onChange={(value) => setMaxRetries(value ?? 0)}
													/>
												</LimitField>
											</div>
											<div className="enginewiz-limits__row">
												<LimitField label={t("总 token 上限（可选）")}>
													<InputNumber
														min={0}
														style={{ width: "100%" }}
														value={tokenLimit.trim() === "" ? null : Number(tokenLimit)}
														onChange={(value) =>
															setTokenLimit(value === null || value === undefined ? "" : String(value))
														}
														placeholder={t("不限制")}
													/>
												</LimitField>
												<LimitField label={t("总时间上限 / 分钟（可选）")}>
													<InputNumber
														min={0}
														style={{ width: "100%" }}
														value={timeLimitMin.trim() === "" ? null : Number(timeLimitMin)}
														onChange={(value) =>
															setTimeLimitMin(value === null || value === undefined ? "" : String(value))
														}
														placeholder={t("不限制")}
													/>
												</LimitField>
											</div>
										</div>
										{splitActive ? (
											<Text type="secondary" className="enginewiz-hint">
												{t(
													"这里的执行上限作用于每个任务自身；任务组同时运行几个任务由「任务并发上限」决定。",
												)}
											</Text>
										) : null}
									</SettingsGroup>

									<SettingsGroup
										title={t("命令守门")}
										note={
											getLanguage() === "en"
											? "Whether a member's command is judged first"
											: "成员的命令要不要先过一遍"
										}
									>
										<Radio.Group
											className="enginewiz-options"
											value={isRuleMode(gateMode) ? "rule" : gateMode}
											onChange={(event) => {
												const family = event.target.value as
													| Exclude<SentinelEngineGateMode, SentinelRuleMode>
													| "rule";
												setGateMode(family === "rule" ? lastRuleGate.current : family);
											}}
										>
											<Radio
												value="auto"
												className={gateMode === "auto" ? "enginewiz-card is-on" : "enginewiz-card"}
											>
												<Text strong>{t("自动执行")}</Text>
												<Text type="secondary" className="enginewiz-card__text">
													{t("成员的命令直接执行，不做拦截（最快）。")}
												</Text>
											</Radio>
											<Radio
												value="rule"
												className={isRuleMode(gateMode) ? "enginewiz-card is-on" : "enginewiz-card"}
											>
												<Text strong>{t("规则")}</Text>
												<Text type="secondary" className="enginewiz-card__text">
													{t(
														"成员的命令命中危险命令规则时才处理，其余直接执行；守门模型不可用时按拦截处理。",
													)}
												</Text>
											</Radio>
											<Radio
												value="ai"
												disabled={!props.judgeAvailable}
												className={gateMode === "ai" ? "enginewiz-card is-on" : "enginewiz-card"}
											>
												<Text strong>{t("AI 裁判")}</Text>
												<Text type="secondary" className="enginewiz-card__text">
													{props.judgeAvailable
														? t("每条命令先由守门模型判定，拦截时把理由回给成员。")
														: t("未配置守门模型：请先到 设置 → 模型 配置守门模型。")}
												</Text>
											</Radio>
										</Radio.Group>
										{isRuleMode(gateMode) ? (
											<div className="enginewiz-inline" style={{ marginTop: 8 }}>
												<Text type="secondary">{t("命中后")}</Text>
												<Segmented
													size="small"
													aria-label={t("命中后")}
													value={gateMode}
													onChange={(value) => setGateMode(value as Exclude<SentinelRuleMode, "rule-ask">)}
													options={[
														{ value: "rule-block", label: t("规则·拦截") },
														{ value: "rule-ai", label: t("规则·AI 裁判") },
													]}
												/>
											</div>
										) : null}
									</SettingsGroup>
								</div>

								<Card size="small" className="enginewiz-review" title={t("确认")}>
									{props.securityCheck && (
										<Typography.Paragraph>
											项目：{props.project?.name} · 规则 {securityRules.length} 条 · 凭据目标{" "}
											{credentialTargets.length} 条。工程可按需访问当前项目全部凭据。
											<br />
											{[targets, ...credentialTargets.map((r) => `${r.host} (${r.type})`)]
												.filter(Boolean)
												.join("；") || requirements}
										</Typography.Paragraph>
									)}
									<Space size={24} wrap>
										{splitActive ? (
											<>
												<Text type="secondary">
													{t("拆分")}{" "}
													<Text strong>
														{team
															? t("{count} 个蜂群任务", { count: splitCount })
															: t("{count} 个工程任务", { count: splitCount })}
													</Text>
												</Text>
												<Text type="secondary">
													{t("任务组")}{" "}
													<Text strong>
														{groupName.trim() || defaultGroupName || t("任务组")}
													</Text>
												</Text>
												<Text type="secondary">
													{t("并发")} <Text strong>{effectiveGroupConcurrency}</Text>
												</Text>
											</>
										) : null}
										{team ? (
											<Text type="secondary">
												{t("类型")} <Text strong>{t("蜂群")}</Text>
											</Text>
										) : null}
										{!props.securityCheck && !team && (
											<Text type="secondary">
												{t("指挥")} <Text strong>{selectedDoctrine?.name ?? t("待填写")}</Text>
											</Text>
										)}
										{!props.securityCheck && (
											<Text type="secondary">
												{t("验证者")} <Text strong>{verifiersEnabled ? t("已开启") : t("已关闭")}</Text>
											</Text>
										)}
										{team ? (
											<Text type="secondary">
												{t("报告")}{" "}
												<Text strong>
													{reportEnabled && reportChoice ? t("按模板生成") : t("不生成")}
												</Text>
											</Text>
										) : null}
										<Text type="secondary">
											{t("Agent")}{" "}
											<Text strong>
												{selectedPresets.length === 0
													? t("不限制")
													: t("{count} 个预设", { count: selectedPresets.length })}
											</Text>
										</Text>
										<Text type="secondary">
											{t("启动")}{" "}
											<Text strong>
												{startMode === "scheduled"
													? scheduleDraft.startAt
														? scheduleDraft.startAt.replace("T", " ")
														: t("待填写")
													: startMode === "manual"
														? t("手动")
														: t("立即")}
											</Text>
										</Text>
										{!props.securityCheck && (
											<Text type="secondary">
												{t("工具能力")}{" "}
												<Text strong>
													{[
														capabilities.droid ? t("安卓") : null,
														capabilities.ios ? t("iOS") : null,
														capabilities.credentials ? t("凭据中心") : null,
													]
														.filter(Boolean)
														.join(" · ") || t("未开启")}
												</Text>
											</Text>
										)}
									</Space>
								</Card>
								<Text type="secondary">
									{team
										? t(
												verifiersEnabled
												? "启动后由协调者组建团队并通过共享黑板协作与独立验证；操作员保留暂停、恢复、终止和向协调者追加要求。手动操作会停用后续定时计划。"
												: "启动后由协调者组建执行者团队并通过共享黑板协作（已关闭独立验证者）；操作员保留暂停、恢复、终止和向协调者追加要求。手动操作会停用后续定时计划。",
											)
										: t(
												verifiersEnabled
												? "启动后由协调者组建团队并通过共享黑板协作与独立验证；操作员保留暂停、恢复、终止、追加目标和向协调者追加要求。手动操作会停用后续定时计划。"
												: "启动后由协调者组建执行者团队并通过共享黑板协作（已关闭独立验证者）；操作员保留暂停、恢复、终止、追加目标和向协调者追加要求。手动操作会停用后续定时计划。",
											)}
								</Text>
								{splitActive ? (
									<Text type="secondary">
										{t(
											"任务组按并发上限依次启动；可随时暂停调度、调整并发上限或终止任务组。",
										)}
									</Text>
								) : null}
							</>
						) : null}

						<div className="enginewiz-foot">
							<Button disabled={step === 1 || submitting} onClick={() => goToStep((step - 1) as WizardStep)}>
								{t("上一步")}
							</Button>
							<Button
								type="primary"
								onClick={next}
								disabled={
									uploading ||
									(step === 1 && !rulesValid) ||
									(step === 3 && props.securityCheck && !credentialsValid)
								}
								loading={submitting}
							>
								{nextLabel}
							</Button>
							<Text type="secondary">
								{step} / {stepMeta.length}
							</Text>
						</div>
					</Card>
				</Col>
				{!(props.securityCheck && (step === 1 || step === 3)) && (
					<Col xs={24} lg={8}>
						<Card size="small" title={t("草稿")} className="enginewiz-draft">
							{props.securityCheck ? (
								<Text type="secondary">
									已选 {securityRules.length} 条规则 · {credentialTargets.length} 个凭据目标
								</Text>
							) : (
								<Text type="secondary">DRAFT / 0{step}</Text>
							)}
							<Text strong>{name.trim() || (team ? t("未命名蜂群") : t("未命名工程"))}</Text>
							<Text type="secondary">
								{team
									? `${reportEnabled ? t("生成报告") : t("不生成报告")} · ${selectedPresetLabel}`
									: `${!props.securityCheck ? `${selectedDoctrine?.name ?? t("待填写")} · ` : ""}${selectedPresetLabel}`}
							</Text>
							{files.length > 0 ? (
								<Text type="secondary">
									{getLanguage() === "en"
										? `${attachments.length} attachments uploaded`
										: `已上传 ${attachments.length} 个附件`}
								</Text>
							) : null}
						</Card>
						<Card size="small" title={t("提示")} className="enginewiz-tips">
							<Space orientation="vertical" size={10}>
								<div className="enginewiz-tiprow">
									<Text strong>{t("不会提前启动")}</Text>
									<Text type="secondary" className="enginewiz-tip">
										{t("定时工程只保存计划，到点才检查 Docker 环境；手动启动的工程保存后不启动，点「启动」再运行。")}
									</Text>
								</div>
								<div className="enginewiz-tiprow">
									<Text strong>{t("失败可以继续")}</Text>
									<Text type="secondary" className="enginewiz-tip">
										{t("环境或协调者启动失败会停在暂停态，不会丢配置。")}
									</Text>
								</div>
								<div className="enginewiz-tiprow">
									<Text strong>{t("手动优先")}</Text>
									<Text type="secondary" className="enginewiz-tip">
										{t("手动暂停、继续或终止会停用后续计划，避免互相抢状态。")}
									</Text>
								</div>
							</Space>
						</Card>
					</Col>
				)}
			</Row>
			<Drawer
				title={t("Agent 白名单")}
				placement="right"
				size={480}
				open={presetsOpen}
				onClose={() => setPresetsOpen(false)}
				className="enginewiz-agent-drawer"
				styles={{ wrapper: { maxWidth: "100vw" } }}
				footer={
					<div className="enginewiz-agent-drawer__footer">
						<Button disabled={selectedPresets.length === 0} onClick={() => setSelectedPresets([])}>
							{getLanguage() === "en" ? "Clear selection" : "清空选择"}
						</Button>
						<Button type="primary" onClick={() => setPresetsOpen(false)}>
							{t("完成")}
						</Button>
					</div>
				}
			>
				<div className="enginewiz-agent-drawer__content">
					<Text type="secondary">{t("不勾选 = 不限制，可使用全部已启用预设")}</Text>
					<div className="enginewiz-agent-drawer__policy">
						<Checkbox checked={presetOptional} onChange={(event) => setPresetOptional(event.target.checked)}>
							{t("允许任务不指定预设，没有合适预设时退回默认 Agent")}
						</Checkbox>
					</div>
					<Input.Search
						allowClear
						value={presetQuery}
						onChange={(event) => setPresetQuery(event.target.value)}
						placeholder={getLanguage() === "en" ? "Search agents" : "搜索 Agent"}
					/>
					{enabledPresets.length === 0 ? (
						<Empty
							image={Empty.PRESENTED_IMAGE_SIMPLE}
							description={t("还没有启用的预设 Agent，可到「设置 → 预设 Agent」创建。")}
						/>
					) : visiblePresets.length === 0 ? (
						<Empty
							image={Empty.PRESENTED_IMAGE_SIMPLE}
							description={getLanguage() === "en" ? "No matching agents" : "没有匹配的 Agent"}
						/>
					) : (
						<div className="enginewiz-agent-drawer__list">
							{visiblePresets.map((preset) => (
								<Checkbox
									key={preset.id}
									checked={selectedPresets.includes(preset.id)}
									className="enginewiz-agent-option"
									onChange={(event) =>
										setSelectedPresets((previous) =>
											event.target.checked
												? [...previous, preset.id]
												: previous.filter((id) => id !== preset.id),
										)
									}
								>
									<Text strong>{preset.name}</Text>
									<Text type="secondary" className="enginewiz-card__text">
										{preset.description || `${formatUsage(preset.tokens)} tokens`}
									</Text>
								</Checkbox>
							))}
						</div>
					)}
				</div>
			</Drawer>
			<Modal
				open={optimizedBrief !== null}
				title={t("优化结果预览")}
				width={720}
				okText={t("采用并替换")}
				cancelText={t("取消")}
				onOk={() => {
					if (optimizedBrief === null) return;
					setBrief(optimizedBrief);
					setOptimizedBrief(null);
					setFormError(null);
				}}
				onCancel={() => setOptimizedBrief(null)}
			>
				<Text type="secondary">
					{t(
						"系统会生成一个宏大、穷尽式的总目标，并补全范围、产出物和验收标准；「（假设：…）」需要你确认。采用后会替换当前输入。",
					)}
				</Text>
				<div className="enginewiz-brief-preview">
					<Text strong>{t("原始任务说明")}</Text>
					<Input.TextArea
						value={optimizeSource}
						readOnly
						autoSize={{ minRows: 3, maxRows: 8 }}
						aria-label={t("原始任务说明")}
					/>
				</div>
				<div className="enginewiz-brief-preview">
					<Text strong>{t("优化后的任务说明")}</Text>
					<Input.TextArea
						value={optimizedBrief ?? ""}
						readOnly
						autoSize={{ minRows: 10, maxRows: 18 }}
						aria-label={t("优化后的任务说明")}
					/>
				</div>
			</Modal>
		</div>
	);
}

type DoctrineDialog = { mode: "create" } | { mode: "edit"; id: string } | { mode: "copy" };

export function DoctrineManager(props: {
	doctrines: SentinelDoctrineView[];
	onClose(): void;
	onSave(input: DoctrineInput): Promise<string | null>;
	onDelete(id: string): void;
}) {
	const [name, setName] = useState("");
	const [text, setText] = useState("");
	const [nameHint, setNameHint] = useState("");
	const [targetsHint, setTargetsHint] = useState("");
	const [defaultCapabilities, setDefaultCapabilities] = useState<SentinelEngineCapabilities>({
		droid: false,
		ios: false,
		credentials: false,
		localBoard: true,
		hives: false,
	});
	const [dialog, setDialog] = useState<DoctrineDialog | null>(null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const visible = props.doctrines.filter((doctrine) =>
		`${doctrine.name}\n${doctrine.text}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
	);
	const createLabel = getLanguage() === "en" ? "Add command doctrine" : "新增指挥思路";
	const editing = dialog?.mode === "edit";
	const modalTitle =
		dialog?.mode === "edit"
			? t("编辑指挥思路")
			: dialog?.mode === "copy"
				? t("复制为自定义思路")
				: createLabel;
	const resetForm = () => {
		setName("");
		setText("");
		setNameHint("");
		setTargetsHint("");
		setDefaultCapabilities({ droid: false, ios: false, credentials: false, localBoard: true, hives: false });
	};
	const openCreate = () => {
		resetForm();
		setError(null);
		setDialog({ mode: "create" });
	};
	const openEdit = (doctrine: SentinelDoctrineView) => {
		setName(doctrine.name);
		setText(doctrine.text);
		setNameHint(doctrine.nameHint ?? "");
		setTargetsHint(doctrine.targetsHint ?? "");
		setDefaultCapabilities({
			droid: doctrine.defaultCapabilities?.droid === true,
			ios: doctrine.defaultCapabilities?.ios === true,
			credentials: doctrine.defaultCapabilities?.credentials === true,
			localBoard: true,
			hives: doctrine.defaultCapabilities?.hives === true,
		});
		setError(null);
		setDialog({ mode: "edit", id: doctrine.id });
	};
	const openCopy = (doctrine: SentinelDoctrineView) => {
		setName(getLanguage() === "en" ? `${doctrine.name} copy` : `${doctrine.name} 副本`);
		setText(doctrine.text);
		setNameHint(doctrine.nameHint ?? "");
		setTargetsHint(doctrine.targetsHint ?? "");
		setDefaultCapabilities({
			droid: doctrine.defaultCapabilities?.droid === true,
			ios: doctrine.defaultCapabilities?.ios === true,
			credentials: doctrine.defaultCapabilities?.credentials === true,
			localBoard: true,
			hives: doctrine.defaultCapabilities?.hives === true,
		});
		setError(null);
		setDialog({ mode: "copy" });
	};
	const closeDialog = () => {
		if (saving) return;
		setDialog(null);
		setError(null);
	};
	const submit = async () => {
		if (!dialog || !name.trim() || !text.trim() || saving) return;
		setSaving(true);
		setError(null);
		try {
			const message = await props.onSave({
				...(dialog.mode === "edit" ? { id: dialog.id } : {}),
				name: name.trim(),
				text: text.trim(),
				...(nameHint.trim() ? { nameHint: nameHint.trim() } : {}),
				...(targetsHint.trim() ? { targetsHint: targetsHint.trim() } : {}),
				defaultCapabilities,
			});
			if (message) {
				setError(message);
				return;
			}
			setDialog(null);
			resetForm();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};
	return (
		<Page
			className="doctrine-manager"
			title={t("指挥思路")}
			description={
				getLanguage() === "en"
					? "Choose one command doctrine when creating an engagement; the coordinator builds the team and publishes assignments by it."
					: "创建工程时选择一个指挥思路，作为协调者组建团队与发布分工的依据。"
			}
			extra={
				<Space size={8} wrap>
					<Button onClick={props.onClose}>{t("返回")}</Button>
					<Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
						{createLabel}
					</Button>
				</Space>
			}
		>
			<div className="doctrine-manager__layout">
				<section className="doctrine-manager__library">
					<div className="doctrine-manager__toolbar">
						<Text type="secondary">{t("{count} 条思路", { count: props.doctrines.length })}</Text>
						<Input.Search
							allowClear
							value={query}
							onChange={(event) => setQuery(event.target.value)}
							placeholder={t("搜索")}
						/>
					</div>
					{visible.length === 0 ? (
						<Empty
							image={Empty.PRESENTED_IMAGE_SIMPLE}
							description={
								query.trim()
									? getLanguage() === "en"
										? "No matching doctrines"
										: "没有匹配的指挥思路"
									: t("还没有指挥思路")
							}
						/>
					) : (
						<Collapse
							className="doctrine-manager__list"
							items={visible.map((doctrine) => ({
								key: doctrine.id,
								label: (
									<div className="doctrine-manager__label">
										<Space size={8} wrap>
											<Text strong>{doctrine.name}</Text>
											{doctrine.builtin ? <Tag variant="filled">{t("内置")}</Tag> : null}
										</Space>
										<Text type="secondary" className="doctrine-manager__preview">
											{doctrine.text.split("\n")[0]}
										</Text>
									</div>
								),
								extra: (
									<Space size={4} onClick={(event) => event.stopPropagation()}>
										{doctrine.builtin ? (
											<Button size="small" type="text" onClick={() => openCopy(doctrine)}>
												{t("复制为自定义思路")}
											</Button>
										) : (
											<>
												<Button size="small" type="text" onClick={() => openEdit(doctrine)}>
													{t("编辑")}
												</Button>
												<Popconfirm
													title={t("删除思路")}
													description={t("删除思路「{name}」？", { name: doctrine.name })}
													okText={t("删除")}
													okButtonProps={{ danger: true }}
													cancelText={t("取消")}
													onConfirm={() => props.onDelete(doctrine.id)}
												>
													<Button
														size="small"
														type="text"
														danger
														onClick={(event) => event.stopPropagation()}
													>
														{t("删除")}
													</Button>
												</Popconfirm>
											</>
										)}
									</Space>
								),
								children: <pre className="doctrine-manager__text">{doctrine.text}</pre>,
							}))}
						/>
					)}
				</section>
			</div>
			<Modal
				open={dialog !== null}
				title={modalTitle}
				width={720}
				okText={t("保存")}
				cancelText={t("取消")}
				confirmLoading={saving}
				okButtonProps={{ disabled: !name.trim() || !text.trim() }}
				cancelButtonProps={{ disabled: saving }}
				closable={!saving}
				mask={{ closable: !saving }}
				keyboard={!saving}
				onCancel={closeDialog}
				onOk={() => void submit()}
			>
				{editing ? (
					<Alert
						type="info"
						showIcon
						className="ui-page__alert"
						title={t(
							"保存后立即生效：之后新建的工程会使用新内容；已有工程在暂停后继续、恢复、重新启动或定时到点启动时会读取修改后的思路（重建协调者），当前正在运行的协调者不会热更新。思路 ID 不变，已有工程对它的引用保留。",
						)}
					/>
				) : null}
				{error ? <Alert type="error" showIcon title={error} className="ui-page__alert" /> : null}
				<Form layout="vertical" requiredMark={false} disabled={saving} onFinish={() => void submit()}>
					<Form.Item label={t("思路名称")} required>
						<Input value={name} onChange={(event) => setName(event.target.value)} placeholder={t("思路名称")} />
					</Form.Item>
					<Form.Item label={t("思路内容（纯文本，注入协调者系统指令）")} required>
						<Input.TextArea
							autoSize={{ minRows: 10, maxRows: 18 }}
							value={text}
							onChange={(event) => setText(event.target.value)}
						/>
					</Form.Item>
					<Form.Item
						label={getLanguage() === "en" ? "Name hint (optional)" : "工程名称提示（可选）"}
						extra={
							getLanguage() === "en"
								? "Placeholder of the name field when this doctrine is picked."
								: "选中这条思路时，「工程名称」输入框里显示的提示字。"
						}
					>
						<Input value={nameHint} onChange={(event) => setNameHint(event.target.value)} />
					</Form.Item>
					<Form.Item
						label={getLanguage() === "en" ? "Target list hint (optional)" : "目标清单提示（可选）"}
						extra={
							getLanguage() === "en"
								? "Placeholder of the target list; one example target per line."
								: "选中这条思路时，「目标清单」输入框里显示的示例，每行一个目标。"
						}
					>
						<Input.TextArea
							autoSize={{ minRows: 3, maxRows: 8 }}
							value={targetsHint}
							onChange={(event) => setTargetsHint(event.target.value)}
						/>
					</Form.Item>
					<Form.Item
						label={getLanguage() === "en" ? "Default capabilities (optional)" : "默认工具能力（可选）"}
						extra={
							getLanguage() === "en"
								? "What a new run starts with when this doctrine is picked; the operator can still change it."
								: "选中这条思路时，新工程默认打开的能力；操作员仍可改。"
						}
					>
						<Space size={16} wrap>
							<Checkbox
								checked={defaultCapabilities.droid}
								onChange={(event) =>
									setDefaultCapabilities((previous) => ({ ...previous, droid: event.target.checked }))
								}
							>
								{t("安卓")}
							</Checkbox>
							<Checkbox
								checked={defaultCapabilities.ios}
								onChange={(event) =>
									setDefaultCapabilities((previous) => ({ ...previous, ios: event.target.checked }))
								}
							>
								{t("iOS")}
							</Checkbox>
							<Checkbox
								checked={defaultCapabilities.credentials}
								onChange={(event) =>
									setDefaultCapabilities((previous) => ({ ...previous, credentials: event.target.checked }))
								}
							>
								{t("凭据中心")}
							</Checkbox>
							<Checkbox
								checked={defaultCapabilities.hives === true}
								onChange={(event) =>
									setDefaultCapabilities((previous) => ({ ...previous, hives: event.target.checked }))
								}
							>
								{t("多蜂巢分区")}
							</Checkbox>
						</Space>
					</Form.Item>
				</Form>
			</Modal>
		</Page>
	);
}
