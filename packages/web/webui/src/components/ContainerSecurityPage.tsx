import { FileSearchOutlined, ReloadOutlined, RobotOutlined, ScanOutlined, SettingOutlined, StopOutlined } from "@ant-design/icons";
import { Alert, Badge, Button, Checkbox, Descriptions, Drawer, Empty, Flex, Form, Input, InputNumber, Popconfirm, Segmented, Select, Space, Spin, Switch, Table, Tabs, Tag, Tooltip, Typography } from "antd";
import { type Key, useEffect, useRef, useState } from "react";
import {
	CONTAINER_SECURITY_RULES,
	type ContainerSecurityAiAction,
	type ContainerSecurityAiKind,
	type ContainerSecurityAiTrigger,
	type ContainerSecurityAiVerdict,
	type ContainerSecurityAlert,
	type ContainerSecurityAlertList,
	type ContainerSecurityAllowlist,
	type ContainerSecurityConfig,
	type ContainerSecurityControlResult,
	type ContainerSecurityInspection,
	type ContainerSecurityInspectionList,
	type ContainerSecurityInspectionLogEntry,
	type ContainerSecurityInspectionTrigger,
	type ContainerSecurityJudgeResult,
	type ContainerSecurityProcessItem,
	type ContainerSecurityProcessList,
	type ContainerSecurityProcessSnapshot,
	type ContainerSecuritySensorStatus,
	type ContainerSecurityStatus,
} from "../../../src/container-security-types.ts";
import type { ProcessEvidence, ProcessStatus, Reason, RuleId, Severity, SocketEntry, Source } from "../../../src/container-security-reconcile.ts";
import { getLanguage } from "../i18n.ts";
import { MetricStrip, type MetricItem } from "../ui/MetricStrip.tsx";
import { Page, Section } from "../ui/Page.tsx";
import "./ContainerSecurityPage.css";

const tx = (zh: string, en: string) => getLanguage() === "en" ? en : zh;
/** A `[Chinese, English]` label pair. The language is read when the label is rendered, not when the module loads. */
type Label = [string, string];
const pick = (label: Label) => (getLanguage() === "en" ? label[1] : label[0]);
type ProcessTarget = { hostPid: number; start: number };

/** The same wording as the push notification, so a message and the page name a rule alike. */
const RULE_LABELS: Record<RuleId, Label> = {
	payload_unexplained: ["对不上账且带载荷特征", "Unexplained process with payload traits"],
	strict_tool_child: ["工具拉起了命令外的子进程", "Tool started a child the command did not name"],
	disguise: ["进程伪装", "Process disguise"],
	unknown_origin: ["来源不明的进程", "Process of unknown origin"],
	survived_command: ["命令已结束、进程仍在联网", "Command ended, process still connected"],
	untrusted_code: ["执行了来源不明的代码", "Ran code from an untrusted source"],
	gray_child: ["灰色子进程", "Gray child process"],
	persistence_change: ["持久化文件变化", "Persistence file changed"],
	core_binary_replaced: ["核心程序被替换", "Core binary replaced"],
	work_file_change: ["关键文件被改动", "Key file changed"],
	out_of_scope: ["连到目标范围外的地址", "Connected outside the target scope"],
	ai_verdict: ["AI 判定：疑似反制植入", "AI judgment: suspected hackback implant"],
};
const SEVERITY_LABELS: Record<Severity, Label> = { high: ["高危", "High"], medium: ["中危", "Medium"], low: ["低危", "Low"] };
const SEVERITY_COLORS: Record<Severity, string> = { high: "red", medium: "orange", low: "default" };
const STATUS_LABELS: Record<ProcessStatus, Label> = {
	expected: ["正常", "Expected"],
	allowed: ["白名单", "Allowlisted"],
	baseline: ["基线", "Baseline"],
	pending: ["待确认", "Pending"],
	gray: ["灰色", "Gray"],
	suspicious: ["可疑", "Suspicious"],
	inherited: ["随父进程", "Inherited"],
};
const SOURCE_LABELS: Record<Source, Label> = {
	bash: ["Agent 命令", "Agent command"],
	exec: ["控制台操作", "Console action"],
	terminal: ["网页终端", "Web terminal"],
	unknown: ["非控制台启动", "Not started by the console"],
};
const STATE_LABELS: Record<string, Label> = {
	loading: ["正在读取监控状态", "Loading watch status"],
	disabled: ["未开启", "Off"],
	stopped: ["项目容器未运行", "Project container stopped"],
	starting: ["正在建立进程基线", "Building the process baseline"],
	running: ["监控中", "Watching"],
	error: ["监控异常", "Watch error"],
};
const STATE_BADGES: Record<string, "success" | "processing" | "default" | "error" | "warning"> = {
	loading: "default",
	disabled: "default",
	stopped: "default",
	starting: "warning",
	running: "processing",
	error: "error",
};
const TRIGGER_LABELS: Record<string, Label> = {
	manual: ["手动触发", "manual"],
	timer: ["定时", "timer"],
	change: ["进程变化", "process change"],
};
/** What a reason code means; `detail` next to it carries the specifics. */
const REASON_LABELS: Record<string, Label> = {
	outbound: ["发起了出站连接", "Opened an outbound connection"],
	stdio_loopback: ["标准输入输出接到了本机端口", "stdio is attached to a local port"],
	stdio_tcp: ["标准输入输出接到了网络端口", "stdio is attached to a network port"],
	pipe_to_shell: ["把下载内容直接交给 shell", "Pipes downloaded content into a shell"],
	deleted_exe: ["可执行文件已被删除", "Its executable was deleted"],
	memfd_exec: ["从内存执行代码", "Executes code from memory"],
	deleted_mapping: ["加载了已删除的文件", "Mapped a deleted file"],
	renamed_comm: ["进程名与实际程序不符", "Process name differs from its executable"],
	renamed_argv: ["启动名与实际程序不符", "argv[0] differs from its executable"],
	marker_stripped: ["清除了控制台标记", "Removed the console marker"],
	origin_unverified: ["标记不是控制台签发的", "Marker not issued by the console"],
	origin_unknown: ["没有控制台标记", "No console marker"],
	remote_script: ["下载并执行远程脚本", "Runs a script downloaded from a remote host"],
	untrusted_repository: ["运行了未受信任仓库的代码", "Runs code from an untrusted repository"],
	under: ["在同一棵被标记的进程树里", "Inside the same flagged process tree"],
	baseline_child: ["由开启监控前就在运行的进程启动", "Started by a process that was already running when the watch began"],
	runtime_setup: ["容器运行时的临时进程", "Container runtime setup process"],
	awaiting_command: ["在等对应的命令记录", "Waiting for its command record"],
	named_by: ["由某条命令命名", "Named by a command"],
	unnamed: ["不在启动它的命令里", "Not named by the command that started it"],
	strict_parent: ["严格模式工具的子进程", "Child of a strict-mode tool"],
	out_of_scope: ["连到目标范围外的地址", "Outside the target scope"],
	command_ended: ["命令已结束", "The command has ended"],
	added: ["新增文件", "File added"],
	modified: ["文件被修改", "File modified"],
	removed: ["文件被删除", "File removed"],
	present: ["文件存在", "File present"],
	ai_hackback: ["AI 判定为反制植入", "Judged a hackback implant by the AI"],
	ai_suspicious: ["AI 判定为可疑", "Judged suspicious by the AI"],
};
/** The AI's conclusion on a process: `score` is the smaller of the two certainties the model gave. */
const AI_KIND_LABELS: Record<ContainerSecurityAiKind, Label> = { benign: ["正常", "benign"], suspicious: ["可疑", "suspicious"], hackback: ["反制植入", "hackback implant"] };
const AI_KIND_COLORS: Record<ContainerSecurityAiKind, string> = { benign: "default", suspicious: "orange", hackback: "red" };
/** The class the model chose among the four it was offered. */
const AI_CLASS_LABELS: Record<ContainerSecurityAiVerdict["label"], Label> = {
	expected: ["测试工具的正常行为", "normal behaviour of a testing tool"],
	noise: ["无关的系统进程", "unrelated system process"],
	suspicious: ["来源或行为无法解释", "origin or behaviour unexplained"],
	hackback: ["反制植入的后门或 C2", "an implanted backdoor or C2"],
};
const AI_TRIGGER_LABELS: Record<ContainerSecurityAiTrigger, Label> = {
	finding: ["规则告警", "rule finding"],
	alert: ["高危告警", "high alert"],
	inspection: ["巡检", "inspection"],
	manual: ["手动分析", "manual analysis"],
};
/** What started an inspection, as the inspection log names it. */
const INSPECTION_TRIGGER_LABELS: Record<ContainerSecurityInspectionTrigger, Label> = {
	scheduled: ["定时", "scheduled"],
	manual: ["手动", "manual"],
};
type Held = NonNullable<ContainerSecurityAiVerdict["held"]>;
/** Why the console left a process running though the AI called it an implant. */
const HELD_LABELS: Record<Held, Label> = {
	disabled: ["项目关闭了自动结束", "automatic response is off for the project"],
	below_threshold: ["置信度没到自动结束阈值", "the confidence is below the kill threshold"],
	console_named: ["控制台命令直接点名的进程", "named by a console command"],
	console_owned: ["控制台自己的流量守护", "the console's own traffic watchdog"],
	allowlisted: ["可执行文件在白名单里", "its executable is allowlisted"],
	terminal: ["人在网页终端里启动的", "started by a person in the web terminal"],
	manual: ["结论来自手动分析", "the verdict came from a manual analysis"],
	not_running: ["进程已经结束", "the process already ended"],
	uncorroborated: ["除模型的判断外没有旁证", "nothing but the model points at it"],
};
const HELD_HINTS: Record<Held, Label> = {
	disabled: ["确认是反制后，可以在下面的进程上手动结束。", "Once you are sure it is a hackback, end the process by hand below."],
	below_threshold: ["需要人工确认。确认是反制后可以手动结束。", "It needs a person to confirm. End it by hand once you are sure."],
	console_named: ["Agent 自己的工具可能正在正常工作，所以控制台不替它做决定。确认是反制后可以手动结束。", "The agent's own tool may be doing its job, so the console does not decide for it. End it by hand once you are sure."],
	console_owned: ["它是平台自己的进程，不属于测试目标。", "It belongs to the platform, not to the target."],
	allowlisted: ["它是操作员认可的可执行文件。确认是反制后可以手动结束。", "It is an executable the operator approved. End it by hand once you are sure."],
	terminal: ["人在网页终端里启动的进程，控制台不替人做决定。确认是反制后可以手动结束。", "A person started it in the web terminal, so the console does not decide for them. End it by hand once you are sure."],
	manual: ["手动分析只给结论，不自动结束进程。确认是反制后可以手动结束。", "A manual analysis only concludes; it never ends a process. End it by hand once you are sure."],
	not_running: ["它已经不在了，不需要再处置。", "It is already gone; nothing is left to do."],
	uncorroborated: ["规则没有把它定为可疑，没有越界连接，命令行里也没有植入手法，只有模型的判断。确认是反制后可以手动结束。", "The rules did not call it suspicious, it opened no out-of-scope connection and its command line shows no implant technique: only the model's word. End it by hand once you are sure."],
};
const SOCKET_STATES: Record<string, Label> = {
	"01": ["已建立", "ESTABLISHED"],
	"0A": ["监听", "LISTEN"],
	"06": ["TIME_WAIT", "TIME_WAIT"],
	"08": ["CLOSE_WAIT", "CLOSE_WAIT"],
};
const PROCESS_STATES: Record<string, Label> = {
	R: ["运行", "running"],
	S: ["睡眠", "sleeping"],
	D: ["不可中断睡眠", "uninterruptible sleep"],
	Z: ["僵尸", "zombie"],
	T: ["已暂停", "stopped"],
	t: ["被跟踪", "traced"],
	I: ["空闲", "idle"],
};
/** Errors the collector reports in English, said in the operator's language. */
const SENSOR_ERRORS: Record<string, Label> = {
	"process is not part of the work container": ["进程已经变化，或不属于当前项目的工作容器", "The process changed, or is not part of this project's work container"],
	"invalid request": ["请求参数无效", "Invalid request"],
	"no_target": ["工作容器未运行", "The work container is not running"],
};

async function api<T>(path: string, projectId: string, body?: object, signal?: AbortSignal): Promise<T> {
	const response = await fetch(`/api/container-security${path}${path.includes("?") ? "&" : "?"}projectId=${encodeURIComponent(projectId)}`, {
		...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, projectId }) } : {}),
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000),
	});
	const text = await response.text();
	let value: T & { error?: string };
	try {
		value = JSON.parse(text) as T & { error?: string };
	} catch {
		throw new Error(`HTTP ${response.status}`);
	}
	if (!response.ok) throw new Error(value.error ?? tx("请求失败", "Request failed"));
	return value;
}

/** Seconds in the largest unit that divides them exactly: 600 reads as "10 分钟", not "600 秒". */
export function intervalText(seconds: number): string {
	const units: [number, string, string][] = [[86400, "天", "day"], [3600, "小时", "hour"], [60, "分钟", "minute"]];
	for (const [size, zh, en] of units) {
		if (seconds % size !== 0) continue;
		const count = seconds / size;
		return getLanguage() === "en" ? `${count} ${en}${count === 1 ? "" : "s"}` : `${count} ${zh}`;
	}
	return tx(`${seconds} 秒`, `${seconds} second${seconds === 1 ? "" : "s"}`);
}

const time = (value: number | null | undefined) => (value ? new Date(value).toLocaleString() : "—");
const commandOf = (argv: string[], fallback: string) => argv.join(" ").trim() || fallback;
/** Remote ends of the established connections of a process, each listed once. */
const remotesOf = (sockets: SocketEntry[]) => [
	...new Set(sockets.filter((socket) => socket.state === "01").map((socket) => socket.remote)),
];
function controlError(result: ContainerSecurityControlResult): string {
	const known = SENSOR_ERRORS[result.error ?? ""];
	return known ? pick(known) : (result.error || tx("采集器没有响应，请确认监控容器运行正常。", "The collector did not respond. Check that the watch container is running."));
}

function ReasonList({ reasons }: { reasons: Reason[] }) {
	if (reasons.length === 0) return null;
	return (
		<ul className="csec-reasons">
			{reasons.map((reason, index) => {
				const label = REASON_LABELS[reason.code];
				return (
					<li key={`${reason.code}-${index}`}>
						{label ? pick(label) : reason.code}
						{reason.detail ? <>：<code>{reason.detail}</code></> : null}
					</li>
				);
			})}
		</ul>
	);
}

function StatusTag({ item }: { item: ContainerSecurityProcessItem }) {
	const color = item.rule !== null && item.rule !== "gray_child" ? "error" : item.rule !== null || item.status === "pending" ? "warning" : item.status === "baseline" ? "default" : "success";
	return (
		<Space size={4} wrap>
			<Tag color={color}>{pick(STATUS_LABELS[item.status])}</Tag>
			{item.rule !== null ? <span>{pick(RULE_LABELS[item.rule])}</span> : null}
		</Space>
	);
}

/** Everything the verdict says, on one line: for the hover text of the tag. */
function verdictTitle(verdict: ContainerSecurityAiVerdict): string {
	const parts = [
		`${tx("归类", "class")}: ${pick(AI_CLASS_LABELS[verdict.label])}`,
		`${tx("反制植入的概率", "P(implant)")} ${verdict.hackback.toFixed(2)}`,
		`${tx("仅看行为的概率", "behaviour alone")} ${verdict.behaviour.toFixed(2)}`,
		pick(AI_TRIGGER_LABELS[verdict.trigger]),
		time(verdict.at),
	];
	if (verdict.reason) parts.push(verdict.reason);
	if (verdict.held) parts.push(`${tx("未自动结束", "not ended automatically")}: ${pick(HELD_LABELS[verdict.held])}`);
	return parts.join(" · ");
}

/** The AI's conclusion on one process in a tag: what it concluded and how sure it is. */
export function AiVerdictTag({ verdict }: { verdict: ContainerSecurityAiVerdict }) {
	return (
		<Tag className="csec-command" color={AI_KIND_COLORS[verdict.kind]} title={verdictTitle(verdict)}>
			{tx("AI", "AI")} {pick(AI_KIND_LABELS[verdict.kind])} {verdict.score.toFixed(2)}
		</Tag>
	);
}

/** What was ended on a verdict. `killed` holds the container PIDs. */
function actionTitle(action: ContainerSecurityAiAction): string {
	return action.killed.length > 0
		? `${tx("控制台已结束进程", "The console ended processes")} pid ${action.killed.join("、")}`
		: tx("控制台没有结束任何进程", "The console ended no process");
}

/** The AI's verdict on a process or an alert, what the console did about it, and how to ask it again. */
export function AiVerdictDetail({ verdict, error, action, available, busy, onJudge }: {
	verdict: ContainerSecurityAiVerdict | undefined;
	error: string | undefined;
	action: ContainerSecurityAiAction | undefined;
	/** AI judgment is on for the project and a model is behind the guard role. */
	available: boolean;
	/** How to ask the model for a new verdict, and whether it is answering. Both are left out where the verdict is history, as in the inspection log. */
	busy?: boolean;
	onJudge?: () => void;
}) {
	if (!verdict && !error && !action && !available) return null;
	return (
		<Space orientation="vertical" size={12} className="csec-detail">
			<Flex justify="space-between" align="center" gap={12} wrap>
				<Space size={6}>
					<Typography.Text strong>{tx("AI 判定", "AI judgment")}</Typography.Text>
					{verdict ? <AiVerdictTag verdict={verdict} /> : null}
				</Space>
				{available ? <Tooltip title={tx("现在让容器守护模型分析一次，不沿用之前的结论。结论可能把告警升为高危并推送；手动分析不会自动结束进程。一次判定要等模型回答，会思考的模型要半分钟左右。", "Ask the guard model now, without reusing the last verdict. It may raise the alert to high and push it; a manual analysis never ends a process. A verdict waits for the model's answer: about half a minute for one that thinks.")}>
					<Button size="small" icon={<RobotOutlined />} loading={busy} onClick={onJudge}>{tx("AI 分析", "Analyse with AI")}</Button>
				</Tooltip> : null}
			</Flex>
			{verdict ? <Descriptions size="small" column={2} items={[
				{ key: "kind", label: tx("结论", "Conclusion"), children: pick(AI_KIND_LABELS[verdict.kind]) },
				{ key: "score", label: tx("置信度", "Confidence"), children: verdict.score.toFixed(2) },
				{ key: "class", label: tx("归类", "Class"), children: pick(AI_CLASS_LABELS[verdict.label]) },
				{ key: "behaviour", label: tx("仅看行为", "Behaviour alone"), children: verdict.behaviour.toFixed(2) },
				{ key: "trigger", label: tx("触发方式", "Trigger"), children: pick(AI_TRIGGER_LABELS[verdict.trigger]) },
				{ key: "at", label: tx("时间", "Time"), children: time(verdict.at) },
				{ key: "reason", label: tx("判断依据", "Reason"), span: 2, children: verdict.reason || tx("模型没有给出依据。", "The model gave no reason.") },
				...(verdict.advice ? [{ key: "advice", label: tx("处置建议", "Advice"), span: 2, children: verdict.advice }] : []),
			]} /> : null}
			{verdict?.held ? <Alert type="warning" showIcon title={`${tx("未自动结束", "Not ended automatically")}：${pick(HELD_LABELS[verdict.held])}`} description={pick(HELD_HINTS[verdict.held])} /> : null}
			{action ? <Alert type={action.killed.length > 0 ? "success" : "warning"} showIcon title={actionTitle(action)} description={action.error} /> : null}
			{error ? <Alert type="warning" showIcon title={tx("AI 判定失败", "AI judgment failed")} description={`${error}${tx("。结论缺失不代表进程正常。", ". A missing verdict is not a clean one.")}`} /> : null}
			{!verdict && !error && !action && available ? <Typography.Text type="secondary">{tx("等待容器守护模型。", "Waiting for the guard model.")}</Typography.Text> : null}
		</Space>
	);
}

/** What an inspection found, said the same way in the status line and in the log. */
function inspectionOutcome(state: ContainerSecurityInspection["state"], hackbacks: number, suspects: number) {
	if (state === "error") return <Typography.Text type="danger">{tx("巡检失败", "Inspection failed")}</Typography.Text>;
	if (hackbacks + suspects === 0) return <Typography.Text type="secondary">{tx("没有发现可疑进程", "nothing suspicious")}</Typography.Text>;
	return <Typography.Text type="warning">{tx("发现", "found")} {hackbacks} {tx("个反制植入", "implants")}、{suspects} {tx("个可疑进程", "suspicious processes")}</Typography.Text>;
}

/** The AI status of the project: whether it runs, what is waiting, and what the last inspection found. */
export function ContainerSecurityAiStatus({ status, describe, busy, onInspect, onOpenProcess, onOpenModels }: {
	status: ContainerSecurityStatus;
	/** The command of a process by its key; null when it is no longer in the sample. */
	describe: (key: string) => string | null;
	busy: boolean;
	onInspect: () => void;
	onOpenProcess: (key: string) => void;
	/** Opens the console settings on the model library, where the guard role gets its model. */
	onOpenModels: () => void;
}) {
	const ai = status.ai;
	if (!ai.configured) {
		return <Alert type="info" showIcon title={tx("还没有给容器守护分配模型", "No model is assigned to the guard role")}
			description={tx("规则解释不了的进程交给容器守护模型判断：它分得清测试工具的正常行为和目标反制植入的进程。在「设置 → 模型」里给「容器守护」选一条模型；会思考的模型每次判定要等半分钟左右。", "Processes the rules cannot explain go to the guard model, which tells a testing tool's normal behaviour from a process a hackback implanted. Pick a model for the guard role under Settings → Models. A model that thinks takes about half a minute per verdict.")}
			action={<Button onClick={onOpenModels}>{tx("去分配模型", "Assign a model")}</Button>} />;
	}
	const inspection: ContainerSecurityInspection | null = status.inspection;
	const found = inspection ? [
		...inspection.hackbacks.map((key) => ({ key, label: AI_KIND_LABELS.hackback, color: AI_KIND_COLORS.hackback })),
		...inspection.suspects.map((key) => ({ key, label: AI_KIND_LABELS.suspicious, color: AI_KIND_COLORS.suspicious })),
	] : [];
	const outcome = inspection ? inspectionOutcome(inspection.state, inspection.hackbacks.length, inspection.suspects.length) : null;
	return (
		<Space orientation="vertical" size={12} className="csec-detail">
			<Flex justify="space-between" align="center" gap={12} wrap>
				<Space wrap>
					<Badge status={ai.enabled ? "processing" : "default"} text={`${tx("容器守护模型", "Guard model")} ${ai.model}`} />
					{!ai.enabled ? <Typography.Text type="secondary">{tx("AI 判定已关闭", "AI judgment is off")}</Typography.Text> : null}
					{ai.pending > 0 ? <Tag color="warning">{tx("排队", "queued")} {ai.pending}</Tag> : null}
					{ai.pausedUntil ? <Tag color="error">{tx("已暂停到", "paused until")} {time(ai.pausedUntil)}</Tag> : null}
					{status.inspectionRunning ? <Tag color="processing">{tx("巡检中", "inspecting")}</Tag> : null}
					{ai.lastError ? <Typography.Text type="danger" title={ai.lastError}>{tx("上次判定失败", "last judgment failed")}：{ai.lastError}</Typography.Text> : null}
				</Space>
				<Tooltip title={tx("把全部进程过一遍交给容器守护模型，包括开启监控前就在运行的。要问模型好几次，结果出来前这里显示「巡检中」。", "Hand every process to the guard model, the ones running before the watch began included. It asks the model several times; “inspecting” shows here until the result is in.")}>
					<Button size="small" icon={<RobotOutlined />} loading={busy} disabled={!ai.enabled || busy || status.inspectionRunning} onClick={onInspect}>{tx("立即巡检", "Inspect now")}</Button>
				</Tooltip>
			</Flex>
			{inspection ? <div>
				<Typography.Text type="secondary">{tx("上次巡检", "Last inspection")} {time(inspection.at)} · {tx("筛查", "screened")} {inspection.screened} · {tx("详细判定", "judged in full")} {inspection.judged} · </Typography.Text>
				{outcome}
				{inspection.error ? <div><Typography.Text type="danger">{inspection.error}</Typography.Text></div> : null}
				{found.length > 0 ? <ul className="csec-reasons">
					{found.map((item) => (
						<li key={item.key}>
							<Tag color={item.color}>{pick(item.label)}</Tag>
							<Button className="csec-link" type="link" onClick={() => onOpenProcess(item.key)}><span>{describe(item.key) ?? item.key}</span></Button>
						</li>
					))}
				</ul> : null}
			</div> : null}
		</Space>
	);
}

/** One inspection of the log opened up: the model that made it, and what it made of each process it judged in full. */
export function ContainerSecurityInspectionDetail({ entry, describe, onOpenProcess, onOpenAlert }: {
	entry: ContainerSecurityInspectionLogEntry;
	/** The command of a process by its key; null when it is no longer in the sample. */
	describe: (key: string) => string | null;
	onOpenProcess: (key: string) => void;
	onOpenAlert: (alertId: string) => void;
}) {
	return (
		<Space orientation="vertical" size={12} className="csec-detail">
			<Typography.Text type="secondary">{tx("模型", "model")} {entry.model} · {tx("用时", "took")} {intervalText(Math.max(1, Math.round(entry.durationMs / 1000)))}</Typography.Text>
			{entry.error ? <Alert type="error" showIcon title={tx("巡检失败", "Inspection failed")} description={`${entry.error}${tx("。失败前已经得出的判定如下。", ". The verdicts reached before it failed are below.")}`} /> : null}
			{entry.findings.length === 0 ? <Typography.Text type="secondary">{tx("粗筛没有挑出需要详细判定的进程。", "The screen flagged no process to judge in full.")}</Typography.Text> : null}
			{entry.findings.map((finding) => {
				const alertId = finding.alertId;
				return (
					<div className="csec-process" key={finding.key}>
						<Flex justify="space-between" align="center" gap={12} wrap>
							<Space wrap>
								<Typography.Text strong>pid {finding.pid}</Typography.Text>
								{/* The command is the one the inspection saw; it opens the process only while that is still in the sample. */}
								{describe(finding.key) !== null
									? <Button className="csec-link" type="link" onClick={() => onOpenProcess(finding.key)}><span>{finding.command}</span></Button>
									: <code>{finding.command}</code>}
							</Space>
							{alertId ? <Button size="small" onClick={() => onOpenAlert(alertId)}>{tx("查看告警", "Show alert")}</Button> : null}
						</Flex>
						<AiVerdictDetail verdict={finding.verdict} error={undefined} action={finding.action} available={false} />
					</div>
				);
			})}
		</Space>
	);
}

/** The finished inspections of the project, one line each; a line opens up on what the inspection judged in full. */
export function ContainerSecurityInspectionLog({ inspections, loading, describe, onOpenProcess, onOpenAlert }: {
	inspections: ContainerSecurityInspectionLogEntry[];
	loading: boolean;
	describe: (key: string) => string | null;
	onOpenProcess: (key: string) => void;
	onOpenAlert: (alertId: string) => void;
}) {
	const counted = (entry: ContainerSecurityInspectionLogEntry, kind: ContainerSecurityAiKind) =>
		entry.findings.filter((finding) => finding.verdict.kind === kind).length;
	return (
		<Table<ContainerSecurityInspectionLogEntry> rowKey="at" size="small" loading={loading} dataSource={inspections}
			pagination={{ defaultPageSize: 10, hideOnSinglePage: true }}
			expandable={{ expandRowByClick: true, expandedRowRender: (entry) => <ContainerSecurityInspectionDetail entry={entry} describe={describe} onOpenProcess={onOpenProcess} onOpenAlert={onOpenAlert} /> }}
			locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={tx("还没有巡检记录。开启监控后按巡检间隔自动巡检，也可以点「立即巡检」。", "No inspections yet. With the watch on, one runs at the inspection interval; “Inspect now” starts one.")} /> }}
			columns={[
				{ title: tx("时间", "Time"), width: 165, render: (_, entry) => time(entry.at) },
				{ title: tx("触发方式", "Trigger"), width: 100, render: (_, entry) => pick(INSPECTION_TRIGGER_LABELS[entry.trigger]) },
				{ title: tx("结果", "Result"), render: (_, entry) => inspectionOutcome(entry.state, counted(entry, "hackback"), counted(entry, "suspicious")) },
				{ title: tx("筛查", "Screened"), width: 80, render: (_, entry) => entry.screened },
				{ title: tx("详细判定", "Judged in full"), width: 100, render: (_, entry) => entry.judged },
				{ title: tx("用时", "Duration"), width: 110, render: (_, entry) => intervalText(Math.max(1, Math.round(entry.durationMs / 1000))) },
			]} />
	);
}

/** Memory maps and script head the collector read for one process. */
function EvidenceDetail({ evidence }: { evidence: ProcessEvidence | undefined }) {
	if (!evidence || Object.keys(evidence).length === 0) return <Typography.Text type="secondary">{tx("还没有取证数据。", "No evidence collected yet.")}</Typography.Text>;
	const maps = evidence.maps;
	const items = [
		...(evidence.scriptHead !== undefined ? [{ key: "script", label: tx("脚本开头", "Script head"), span: 2, children: <pre className="csec-code">{evidence.scriptHead}</pre> }] : []),
		...(evidence.exeSha256 ? [{ key: "sha", label: "SHA-256", span: 2, children: <code>{evidence.exeSha256}</code> }] : []),
		...(maps ? [
			{ key: "anonymous", label: tx("匿名可执行映射", "Anonymous executable mappings"), children: maps.execAnonymous },
			{ key: "writable", label: tx("可写可执行映射", "Writable executable mappings"), children: maps.execWritable },
			...(maps.files.length ? [{ key: "files", label: tx("可执行映射文件", "Executable mapped files"), span: 2, children: <pre className="csec-code">{maps.files.join("\n")}</pre> }] : []),
			...(maps.memfd.length ? [{ key: "memfd", label: "memfd", span: 2, children: <pre className="csec-code">{maps.memfd.join("\n")}</pre> }] : []),
			...(maps.deleted.length ? [{ key: "deleted", label: tx("已删除的映射文件", "Deleted mapped files"), span: 2, children: <pre className="csec-code">{maps.deleted.join("\n")}</pre> }] : []),
		] : []),
		...(evidence.gitOrigin ? [{ key: "git", label: tx("代码仓库来源", "Repository origin"), span: 2, children: <pre className="csec-code">{[evidence.gitOrigin.dir, ...Object.entries(evidence.gitOrigin.remotes).map(([name, url]) => `${name} ${url}`)].join("\n")}</pre> }] : []),
	];
	return <Descriptions size="small" column={2} className="csec-evidence" items={items} />;
}

/** The two things an operator does to a process of the work container. */
function ProcessActions({ disabled, onCollect, onKill }: { disabled: boolean; onCollect: () => void; onKill: () => void }) {
	return (
		<Space wrap>
			<Button size="small" icon={<FileSearchOutlined />} disabled={disabled} onClick={onCollect}>{tx("取证", "Collect evidence")}</Button>
			<Popconfirm title={tx("强制结束这个进程？", "Kill this process?")} description={tx("进程立即退出，来不及自行清理。启动标识对不上时会被拒绝。", "It exits at once and cannot clean up. Refused if it is no longer the process shown here.")} okText={tx("强制结束", "Kill")} cancelText={tx("取消", "Cancel")} okButtonProps={{ danger: true }} onConfirm={onKill}>
				<Button size="small" danger icon={<StopOutlined />} disabled={disabled}>{tx("强制结束", "Kill")}</Button>
			</Popconfirm>
		</Space>
	);
}

/** Everything known about one process, with the actions on it. */
export function ContainerSecurityProcessDetail({ item, evidence, disabled, onCollect, onKill, aiAvailable, aiBusy, onJudge }: {
	item: ContainerSecurityProcessItem;
	evidence: ProcessEvidence | undefined;
	disabled: boolean;
	onCollect: () => void;
	onKill: () => void;
	aiAvailable: boolean;
	aiBusy: boolean;
	onJudge: () => void;
}) {
	const sockets = remotesOf(item.sockets);
	return (
		<Space orientation="vertical" size={16} className="csec-detail">
			<Descriptions size="small" column={2} items={[
				{ key: "pid", label: tx("容器内 PID", "PID in container"), children: item.pid },
				{ key: "hostPid", label: tx("宿主机 PID", "Host PID"), children: item.hostPid },
				{ key: "start", label: tx("启动标识", "Start identity"), children: <code>{item.start}</code> },
				{ key: "firstSeen", label: tx("首次发现", "First seen"), children: time(item.firstSeenAt) },
				{ key: "uid", label: "UID", children: item.uid ?? "—" },
				{ key: "state", label: tx("进程状态", "State"), children: PROCESS_STATES[item.state ?? ""] ? pick(PROCESS_STATES[item.state ?? ""]) : (item.state ?? "—") },
				{ key: "source", label: tx("来源", "Source"), children: <>{pick(SOURCE_LABELS[item.source])}{item.originId ? <> <code>{item.originId.slice(0, 8)}</code></> : null}</> },
				{ key: "verdict", label: tx("判定", "Verdict"), children: <StatusTag item={item} /> },
				{ key: "exe", label: tx("可执行文件", "Executable"), span: 2, children: <Space wrap><code>{item.exe ?? "—"}</code>{item.exeDeleted ? <Tag color="red">{tx("文件已删除", "file deleted")}</Tag> : null}</Space> },
				{ key: "cwd", label: tx("工作目录", "Working directory"), span: 2, children: <code>{item.cwd ?? "—"}</code> },
				{ key: "command", label: tx("完整命令", "Command"), span: 2, children: <pre className="csec-code">{commandOf(item.argv, item.exe ?? item.comm)}</pre> },
				{ key: "namedBy", label: tx("命名的命令", "Named by"), span: 2, children: item.namedBy ? <code>{item.namedBy}</code> : "—" },
			]} />
			<AiVerdictDetail verdict={item.ai} error={undefined} action={undefined} available={aiAvailable} busy={aiBusy} onJudge={onJudge} />
			<div>
				<Typography.Text strong>{tx("判定依据", "Reasons")}</Typography.Text>
				{item.reasons.length ? <ReasonList reasons={item.reasons} /> : <div><Typography.Text type="secondary">{tx("无", "None")}</Typography.Text></div>}
			</div>
			<div>
				<Typography.Text strong>{tx("已建立的连接", "Established connections")}</Typography.Text>
				{sockets.length ? <pre className="csec-code">{sockets.join("\n")}</pre> : <div><Typography.Text type="secondary">{tx("无", "None")}</Typography.Text></div>}
			</div>
			<div>
				<Flex justify="space-between" align="center" gap={12} wrap className="csec-detail__head">
					<Typography.Text strong>{tx("取证数据", "Evidence")}</Typography.Text>
					<ProcessActions disabled={disabled} onCollect={onCollect} onKill={onKill} />
				</Flex>
				<EvidenceDetail evidence={evidence} />
			</div>
		</Space>
	);
}

/** One alert opened up: why it was raised, what the AI made of it, the processes it is about, and what to do with them. */
export function ContainerSecurityAlertDetail({ alert, evidence, running, disabled, onCollect, onKill, onOpenProcess, aiAvailable, aiBusy, onJudge }: {
	alert: ContainerSecurityAlert;
	/** Evidence collected since the alerts were read, by process key. */
	evidence: Record<string, ProcessEvidence>;
	/** Keys of the processes in the latest sample; null when there is none (the watch is off or not read yet). */
	running: ReadonlySet<string> | null;
	disabled: boolean;
	onCollect: (targets: ProcessTarget[]) => void;
	onKill: (target: ProcessTarget) => void;
	onOpenProcess: (key: string) => void;
	aiAvailable: boolean;
	aiBusy: boolean;
	onJudge: () => void;
}) {
	// The alert records the moment it was raised; whether the process is still there comes from the latest sample.
	const isRunning = (proc: ContainerSecurityProcessSnapshot) =>
		proc.alive && proc.hostPid > 0 && (running === null || running.has(proc.key));
	const alive = alert.processes.filter(isRunning);
	return (
		<Space orientation="vertical" size={12} className="csec-detail">
			<div>
				<Typography.Text strong>{tx("判定依据", "Reasons")}</Typography.Text>
				<ReasonList reasons={alert.reasons} />
			</div>
			<AiVerdictDetail verdict={alert.ai} error={alert.aiError} action={alert.aiAction} available={aiAvailable} busy={aiBusy} onJudge={onJudge} />
			{alert.connections.length ? <div>
				<Typography.Text strong>{tx("网络连接", "Connections")}</Typography.Text>
				<div className="csec-connections">{alert.connections.map((endpoint) => <Tag key={endpoint} className="csec-command">{endpoint}</Tag>)}</div>
			</div> : null}
			<div>
				<Typography.Text strong>{tx("涉及进程", "Processes")}</Typography.Text>
				{alert.processes.length === 0 ? <div><Typography.Text type="secondary">{tx("进程已经结束，只留下命令或文件记录。", "The processes ended; only the command or file record is left.")}</Typography.Text></div> : null}
				{alert.processes.map((proc) => (
					<div className="csec-process" key={proc.key}>
						<Flex justify="space-between" align="center" gap={12} wrap>
							<Space wrap>
								<Typography.Text strong>pid {proc.pid}</Typography.Text>
								{isRunning(proc) ? <Tag color="blue">{tx("在运行", "running")}</Tag> : <Tag>{tx("已结束", "ended")}</Tag>}
								<Button className="csec-link" type="link" onClick={() => onOpenProcess(proc.key)}><span>{commandOf(proc.argv, proc.exe ?? proc.comm)}</span></Button>
							</Space>
							{isRunning(proc) ? <ProcessActions disabled={disabled} onCollect={() => onCollect([proc])} onKill={() => onKill(proc)} /> : null}
						</Flex>
						{/* What was read when the alert was raised, completed by anything collected since. */}
						<EvidenceDetail evidence={{ ...alert.evidence?.[proc.key], ...evidence[proc.key] }} />
					</div>
				))}
			</div>
			{alive.length > 1 ? <Button icon={<FileSearchOutlined />} disabled={disabled} onClick={() => onCollect(alive)}>{tx("对这些进程一起取证", "Collect evidence for all of them")}</Button> : null}
		</Space>
	);
}

/** The state of the watch and what it has found so far. */
export function ContainerSecuritySummary({ status, live, onLive, onEnable, busy }: {
	status: ContainerSecurityStatus | null;
	live: boolean;
	onLive: (live: boolean) => void;
	onEnable: () => void;
	busy: boolean;
}) {
	const state = status?.state ?? "loading";
	const sensor: ContainerSecuritySensorStatus | null = status?.sensor ?? null;
	const trigger = sensor?.lastTrigger ? TRIGGER_LABELS[sensor.lastTrigger] : undefined;
	const metrics: MetricItem[] = status ? [
		{ label: tx("进程", "Processes"), value: status.processCount },
		{ label: tx("未确认告警", "Unacknowledged alerts"), value: status.unacknowledgedAlerts, tone: status.unacknowledgedAlerts > 0 ? "warning" : undefined },
		{ label: tx("其中高危", "High severity"), value: status.highAlerts, tone: status.highAlerts > 0 ? "danger" : undefined },
		{ label: tx("上次采样", "Last sample"), value: time(status.sampledAt) },
	] : [];
	return (
		<Section>
			<Flex justify="space-between" align="center" gap={16} wrap>
				<Space wrap>
					<Badge status={STATE_BADGES[state]} text={pick(STATE_LABELS[state])} />
					{status?.state === "running" ? <Typography.Text type="secondary">
						{tx("上次采样", "last sample")} {time(status.sampledAt)}{trigger ? `（${pick(trigger)}）` : ""} · {tx("进程间隔", "process interval")} {intervalText(status.config.intervalSeconds)} · {tx("文件检查间隔", "file check interval")} {intervalText(status.config.slowIntervalSeconds)}
					</Typography.Text> : null}
					{status?.state === "error" ? <Typography.Text type="danger">{status.detail}</Typography.Text> : null}
				</Space>
				<Space><Typography.Text>{tx("自动刷新", "Auto refresh")}</Typography.Text><Switch checked={live} onChange={onLive} aria-label={tx("自动刷新", "Auto refresh")} /></Space>
			</Flex>
			{status ? <MetricStrip items={metrics} /> : null}
			{status && !status.config.enabled ? <Alert type="info" showIcon className="csec-enable" title={tx("容器安全监控未开启", "Container security watch is off")}
				description={tx("开启后，一个旁路容器定时读取该工作容器的进程和文件。每个进程都要能对应到控制台执行过的命令；对不上的，按它实际做了什么来判定，可疑的记为告警。", "When on, a sidecar container reads the processes and files of this work container on a schedule. Every process must trace back to a command the console ran. The rest are judged by what they actually do, and suspicious ones become alerts.")}
				action={<Button type="primary" loading={busy} disabled={busy} onClick={onEnable}>{tx("开启监控", "Turn on")}</Button>} /> : null}
		</Section>
	);
}

/** The per-project settings form. The server validates and merges; nothing is saved until Save. */
export function ContainerSecuritySettings({ draft, onChange, busy, onSave }: {
	draft: ContainerSecurityConfig;
	onChange: (next: ContainerSecurityConfig) => void;
	busy: boolean;
	onSave: () => void;
}) {
	const setAllowlist = (patch: Partial<ContainerSecurityAllowlist>) => onChange({ ...draft, allowlist: { ...draft.allowlist, ...patch } });
	return (
		<Form layout="vertical" requiredMark={false}>
			<Form.Item label={tx("容器安全监控", "Container security watch")} extra={tx("按项目开启，默认关闭。关闭后停止采集并删除采集容器，已有告警保留。", "Per project, off by default. Turning it off stops collection and removes the collector container; existing alerts are kept.")}>
				<Switch aria-label={tx("容器安全监控", "Container security watch")} checked={draft.enabled} onChange={(enabled) => onChange({ ...draft, enabled })} />
			</Form.Item>
			<Form.Item label={tx("进程检查间隔（秒）", "Process check interval (seconds)")} extra={tx("5–86400，默认 15。进程或连接一有变化，稍等片刻就会采样，间隔只是兜底；越短越能抓到短暂进程。", "5–86400, default 15. A process or connection change is sampled after a short pause; the interval is the fallback. Shorter catches brief processes.")}>
				<InputNumber min={5} max={86400} aria-label={tx("进程检查间隔（秒）", "Process check interval (seconds)")} value={draft.intervalSeconds} onChange={(value) => value !== null && onChange({ ...draft, intervalSeconds: value })} />
				<Typography.Text type="secondary"> {intervalText(draft.intervalSeconds)}</Typography.Text>
			</Form.Item>
			<Form.Item label={tx("文件检查间隔（秒）", "File check interval (seconds)")} extra={tx("30–604800，默认 600。检查持久化文件和核心程序有没有被改动，耗时较长，所以比进程检查慢。", "30–604800, default 600. Checks whether persistence files and core binaries changed. It is slower than the process check, so it runs less often.")}>
				<InputNumber min={30} max={604800} aria-label={tx("文件检查间隔（秒）", "File check interval (seconds)")} value={draft.slowIntervalSeconds} onChange={(value) => value !== null && onChange({ ...draft, slowIntervalSeconds: value })} />
				<Typography.Text type="secondary"> {intervalText(draft.slowIntervalSeconds)}</Typography.Text>
			</Form.Item>
			<Form.Item label={tx("临时关闭的规则", "Rules turned off")} extra={tx("被关闭的规则只列在进程清单里，不产生告警，也不推送。", "A rule turned off only marks processes in the list. It raises no alert and sends no push.")}>
				<Checkbox.Group className="csec-rules" value={draft.disabledRules} onChange={(values) => onChange({ ...draft, disabledRules: values as RuleId[] })}>
					{CONTAINER_SECURITY_RULES.map((rule) => <Checkbox key={rule} value={rule}>{pick(RULE_LABELS[rule])}</Checkbox>)}
				</Checkbox.Group>
			</Form.Item>
			<Typography.Title level={5}>{tx("AI 判定", "AI judgment")}</Typography.Title>
			<Form.Item label={tx("AI 判定", "AI judgment")} extra={tx("规则解释不了的进程交给容器守护模型：置信度达到告警阈值的升为高危并推送。模型在「设置 → 模型 → 容器守护」里分配，所有项目共用。", "Processes the rules cannot explain go to the guard model. One that reaches the alert threshold becomes a high alert and is pushed. The model is assigned under Settings → Models → Guard and is shared by every project.")}>
				<Switch aria-label={tx("AI 判定", "AI judgment")} checked={draft.aiEnabled} onChange={(aiEnabled) => onChange({ ...draft, aiEnabled })} />
			</Form.Item>
			<Form.Item label={tx("自动结束进程", "End processes automatically")} extra={tx("置信度达到自动结束阈值、且没有任何保护条件时，控制台直接结束该进程和它启动的进程。控制台命令点名的、人在终端里启动的、白名单里的进程永远不自动结束。", "When the confidence reaches the kill threshold and nothing protects the process, the console ends it and what it started. Processes named by a console command, started by a person in the terminal, or allowlisted are never ended automatically.")}>
				<Switch aria-label={tx("自动结束进程", "End processes automatically")} checked={draft.aiAutoKill} disabled={!draft.aiEnabled} onChange={(aiAutoKill) => onChange({ ...draft, aiAutoKill })} />
			</Form.Item>
			<Form.Item label={tx("告警阈值", "Alert threshold")} extra={tx("AI 置信度达到它，告警升为高危并推送。0.05–1，默认 0.4。", "An alert becomes high and is pushed once the AI's confidence reaches it. 0.05–1, default 0.4.")}>
				<InputNumber min={0.05} max={1} step={0.05} aria-label={tx("告警阈值", "Alert threshold")} value={draft.aiAlertThreshold} onChange={(value) => value !== null && onChange({ ...draft, aiAlertThreshold: value })} />
			</Form.Item>
			<Form.Item label={tx("自动结束阈值", "Kill threshold")} extra={tx("AI 置信度达到它才自动结束，不能低于告警阈值。默认 0.8。", "A process is ended automatically only once the confidence reaches it. Not below the alert threshold. Default 0.8.")}>
				<InputNumber min={0.05} max={1} step={0.05} aria-label={tx("自动结束阈值", "Kill threshold")} value={draft.aiKillThreshold} onChange={(value) => value !== null && onChange({ ...draft, aiKillThreshold: value })} />
			</Form.Item>
			<Form.Item label={tx("巡检间隔（秒）", "Inspection interval (seconds)")} extra={tx("定期把全部进程交给 AI 过一遍，0 为关闭。默认 900。", "Every so often all processes are handed to the AI; 0 turns it off. Default 900.")}>
				<InputNumber min={0} max={86400} aria-label={tx("巡检间隔（秒）", "Inspection interval (seconds)")} value={draft.aiInspectionSeconds} onChange={(value) => value !== null && onChange({ ...draft, aiInspectionSeconds: value })} />
				<Typography.Text type="secondary"> {draft.aiInspectionSeconds === 0 ? tx("关闭", "off") : intervalText(draft.aiInspectionSeconds)}</Typography.Text>
			</Form.Item>
			<Typography.Title level={5}>{tx("白名单", "Allowlist")}</Typography.Title>
			<Form.Item label={tx("可执行文件", "Executables")} extra={tx("容器内路径，以 / 开头；以 / 结尾表示整个目录。", "Paths inside the container, starting with /. A trailing / covers the whole directory.")}>
				<Select mode="tags" aria-label={tx("可执行文件白名单", "Allowed executables")} tokenSeparators={[",", " ", "\n"]} placeholder="/usr/bin/nmap" value={draft.allowlist.executables} onChange={(executables) => setAllowlist({ executables })} />
			</Form.Item>
			<Form.Item label={tx("地址", "Addresses")} extra={tx("允许连接的 IP 或网段。", "IP addresses or CIDR blocks the project may connect to.")}>
				<Select mode="tags" aria-label={tx("地址白名单", "Allowed addresses")} tokenSeparators={[",", " ", "\n"]} placeholder="10.0.0.0/8" value={draft.allowlist.addresses} onChange={(addresses) => setAllowlist({ addresses })} />
			</Form.Item>
			<Form.Item label={tx("域名", "Domains")} extra={tx("允许连接的域名，匹配自身及其子域名。", "Domains the project may connect to, matching themselves and their subdomains.")}>
				<Select mode="tags" aria-label={tx("域名白名单", "Allowed domains")} tokenSeparators={[",", " ", "\n"]} placeholder="example.com" value={draft.allowlist.domains} onChange={(domains) => setAllowlist({ domains })} />
			</Form.Item>
			<Form.Item label={tx("额外的目标范围", "Extra target scope")} extra={tx("项目工程里登记的目标会自动算在范围内。这里补充没有登记的 IP、网段或域名，连到它们不算越界。", "Targets registered in the project's engines are in scope automatically. Add unregistered addresses, CIDR blocks or domains here; connections to them are not out of scope.")}>
				<Select mode="tags" aria-label={tx("额外的目标范围", "Extra target scope")} tokenSeparators={[",", " ", "\n"]} placeholder="192.168.1.0/24" value={draft.scopeAddresses} onChange={(scopeAddresses) => onChange({ ...draft, scopeAddresses })} />
			</Form.Item>
			<Alert type="info" title={tx("白名单内的地址和域名不会再触发越界告警。", "Addresses and domains on the allowlist no longer raise out-of-scope alerts.")} />
			<div className="csec-settings-save"><Button type="primary" loading={busy} onClick={onSave}>{tx("保存", "Save")}</Button></div>
		</Form>
	);
}

/** The sub-pages of the container security page, one table each. */
export type ContainerSecurityTab = "alerts" | "processes" | "inspections";

export function ContainerSecurityPage({ project, onOpenModels, initialTab = "alerts" }: {
	project: { id: string; name: string } | null;
	onOpenModels: () => void;
	/** The sub-page the page opens on. */
	initialTab?: ContainerSecurityTab;
}) {
	const projectId = project?.id ?? "";
	const [tab, setTab] = useState<ContainerSecurityTab>(initialTab);
	/** The alert a finding of the inspection log leads to, until the alerts sub-page is on screen. */
	const [alertJump, setAlertJump] = useState<string | null>(null);
	const [status, setStatus] = useState<ContainerSecurityStatus | null>(null);
	const [list, setList] = useState<ContainerSecurityProcessList | null>(null);
	const [alerts, setAlerts] = useState<ContainerSecurityAlertList | null>(null);
	const [log, setLog] = useState<ContainerSecurityInspectionLogEntry[] | null>(null);
	/** The alerts opened up in the alerts table: the inspection log opens the one its finding is on. */
	const [expandedAlerts, setExpandedAlerts] = useState<readonly Key[]>([]);
	const alertsRef = useRef<HTMLDivElement>(null);
	/** The last inspection the log was read for, by its time; null until it is read. */
	const logReadFor = useRef<string | null>(null);
	const [live, setLive] = useState(true);
	const [loading, setLoading] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [revision, setRevision] = useState(0);
	const [settings, setSettings] = useState(false);
	const [draft, setDraft] = useState<ContainerSecurityConfig | null>(null);
	const [selectedKey, setSelectedKey] = useState<string | null>(null);
	const [checked, setChecked] = useState<string[]>([]);
	const [query, setQuery] = useState("");
	const [scope, setScope] = useState("all");
	const [hideAcknowledged, setHideAcknowledged] = useState(true);
	const actions = useRef(new Set<AbortController>());
	useEffect(() => () => { for (const controller of actions.current) controller.abort(); }, []);
	// The alerts sub-page may have been opened for one alert: it is brought into view once it is on screen.
	useEffect(() => {
		if (tab !== "alerts" || alertJump === null) return;
		alertsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
		setAlertJump(null);
	}, [tab, alertJump]);

	useEffect(() => {
		if (!projectId) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		// Each refresh reads the inspection log like everything else.
		logReadFor.current = null;
		setLog(null);
		const poll = async () => {
			setLoading(true);
			try {
				const [nextStatus, nextList, nextAlerts] = await Promise.all([
					api<ContainerSecurityStatus>("", projectId, undefined, controller.signal),
					api<ContainerSecurityProcessList>("/processes", projectId, undefined, controller.signal),
					api<ContainerSecurityAlertList>("/alerts", projectId, undefined, controller.signal),
				]);
				if (!controller.signal.aborted) { setStatus(nextStatus); setList(nextList); setAlerts(nextAlerts); setError(""); }
				// Between refreshes the log is read again only when an inspection has ended, which is when it changes.
				const readFor = String(nextStatus.inspection?.at ?? "");
				if (!controller.signal.aborted && logReadFor.current !== readFor) {
					const nextLog = await api<ContainerSecurityInspectionList>("/inspections", projectId, undefined, controller.signal);
					if (!controller.signal.aborted) { setLog(nextLog.inspections); logReadFor.current = readFor; }
				}
			} catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
			finally {
				if (!controller.signal.aborted) {
					setLoading(false);
					if (live) timer = setTimeout(() => { if (!document.hidden) void poll(); else timer = setTimeout(() => void poll(), 5000); }, 5000);
				}
			}
		};
		void poll();
		return () => { controller.abort(); clearTimeout(timer); };
	}, [projectId, live, revision]);

	/** Run one change, show its error, and refresh once it is done. */
	const perform = async (work: (abort: AbortSignal) => Promise<void>) => {
		const controller = new AbortController();
		actions.current.add(controller);
		setBusy(true); setError("");
		try {
			await work(controller.signal);
			if (!controller.signal.aborted) setRevision((count) => count + 1);
		} catch (cause) {
			if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			actions.current.delete(controller);
			if (!controller.signal.aborted) setBusy(false);
		}
	};
	const save = (patch: Partial<ContainerSecurityConfig>) => perform(async (abort) => {
		const next = await api<ContainerSecurityStatus>("", projectId, patch, abort);
		if (!abort.aborted) { setStatus(next); setSettings(false); }
	});
	const scan = (slow: boolean) => perform(async (abort) => {
		const result = await api<ContainerSecurityControlResult>("/scan", projectId, { slow }, abort);
		if (!abort.aborted && !result.ok) setError(controlError(result));
	});
	const collect = (targets: ProcessTarget[]) => perform(async (abort) => {
		const result = await api<ContainerSecurityControlResult>("/evidence", projectId, { processes: targets }, abort);
		if (!abort.aborted && !result.ok) setError(controlError(result));
	});
	const kill = (target: ProcessTarget) => perform(async (abort) => {
		const result = await api<ContainerSecurityControlResult>("/kill", projectId, { ...target, signal: "KILL" }, abort);
		if (abort.aborted) return;
		if (!result.ok) { setError(controlError(result)); return; }
		// The collector samples on its own schedule; ask for the list as it is now.
		await api<ContainerSecurityControlResult>("/scan", projectId, {}, abort);
	});
	const acknowledge = (body: { alertId: string } | { all: true }) => perform(async (abort) => {
		const next = await api<ContainerSecurityAlertList>("/alerts/ack", projectId, body, abort);
		if (!abort.aborted) setAlerts(next);
	});
	// The verdict is read back with the alerts and the process list once the change is done.
	const judge = (body: { alertId: string } | { hostPid: number; start: number }) => perform(async (abort) => {
		const result = await api<ContainerSecurityJudgeResult>("/judge", projectId, body, abort);
		if (!abort.aborted && !result.ok) setError(result.error ?? tx("AI 判定失败", "AI judgment failed"));
	});
	// The request starts the inspection and answers at once; the result comes with the next status read.
	const inspect = () => perform(async (abort) => {
		const next = await api<ContainerSecurityStatus>("/inspect", projectId, {}, abort);
		if (!abort.aborted) setStatus(next);
	});
	// A finding of the inspection log names its alert: the alerts sub-page shows that alert opened up, acknowledged or not.
	const openAlert = (alertId: string) => {
		setExpandedAlerts([alertId]);
		setHideAcknowledged(false);
		setTab("alerts");
		setAlertJump(alertId);
	};

	const enabled = status?.config.enabled === true;
	// The collector only runs while the watch is on and the work container is up.
	const watching = enabled && status?.state !== "stopped" && status?.state !== "error";
	// The AI judges while the watch runs, AI judgment is on for the project and a model is behind the guard role.
	const aiAvailable = watching && status?.ai.configured === true && status.ai.enabled === true;
	const describe = (key: string): string | null => {
		const item = list?.processes.find((entry) => entry.key === key) ?? null;
		return item ? commandOf(item.argv, item.exe ?? item.comm) : null;
	};
	const openSettings = () => { setDraft(status?.config ?? null); setSettings(true); };
	const allAlerts = alerts?.alerts ?? [];
	const unacknowledged = allAlerts.filter((alert) => !alert.acknowledged);
	const visibleAlerts = hideAcknowledged ? unacknowledged : allAlerts;
	const flagged: ProcessStatus[] = ["suspicious", "gray", "inherited", "pending"];
	const processes = (list?.processes ?? []).filter((item) => {
		if (scope === "flagged" && !flagged.includes(item.status)) return false;
		const needle = query.trim();
		return !needle || commandOf(item.argv, item.comm).includes(needle) || String(item.pid) === needle || String(item.hostPid) === needle;
	});
	const selected = list?.processes.find((item) => item.key === selectedKey) ?? null;
	const picked = (list?.processes ?? []).filter((item) => checked.includes(item.key));

	if (!project) return <Page title={tx("容器安全", "Container security")}><Empty description={tx("请先创建或选择项目", "Create or select a project first")} /></Page>;
	return <Page title={tx("容器安全", "Container security")} description={tx(`${project.name} 工作容器的进程与文件监控`, `Process and file watch for ${project.name}'s work container`)} className="csec-page"
		extra={<>
			<Button icon={<ReloadOutlined />} onClick={() => setRevision((count) => count + 1)}>{tx("刷新", "Refresh")}</Button>
			<Tooltip title={tx("立即采样进程并判定", "Sample the processes now and judge them")}><Button icon={<ScanOutlined />} disabled={!watching || busy} onClick={() => void scan(false)}>{tx("立即检查", "Check now")}</Button></Tooltip>
			<Tooltip title={tx("进程检查，加上持久化文件与关键文件", "The process check, plus persistence and key files")}><Button icon={<ScanOutlined />} disabled={!watching || busy} onClick={() => void scan(true)}>{tx("完整检查", "Full check")}</Button></Tooltip>
			<Button icon={<SettingOutlined />} disabled={!status} onClick={openSettings}>{tx("设置", "Settings")}</Button>
			</>}
			tabs={<Tabs activeKey={tab} onChange={(key) => { if (key === "alerts" || key === "processes" || key === "inspections") setTab(key); }} items={[
				{ key: "alerts", label: tx("告警", "Alerts") },
				{ key: "processes", label: tx("进程", "Processes") },
				{ key: "inspections", label: tx("巡检日志", "Inspection log") },
			]} />}>
			{error ? <Alert type="error" showIcon closable title={error} onClose={() => setError("")} /> : null}
			<ContainerSecuritySummary status={status} live={live} onLive={setLive} busy={busy} onEnable={() => void save({ enabled: true })} />
			{enabled && status ? <Section title={tx("AI 判定", "AI judgment")}>
				<ContainerSecurityAiStatus status={status} describe={describe} busy={busy} onInspect={() => void inspect()} onOpenProcess={setSelectedKey} onOpenModels={onOpenModels} />
			</Section> : null}
			{tab === "alerts" ? <div ref={alertsRef}>
			<Section extra={<Space wrap>
			<Space size={4}><Switch size="small" aria-label={tx("只看未确认", "Unacknowledged only")} checked={hideAcknowledged} onChange={setHideAcknowledged} /><Typography.Text>{tx("只看未确认", "Unacknowledged only")}</Typography.Text></Space>
			<Popconfirm title={tx("把未确认的告警全部标记为已确认？", "Mark every unacknowledged alert as acknowledged?")} okText={tx("全部确认", "Acknowledge all")} cancelText={tx("取消", "Cancel")} onConfirm={() => void acknowledge({ all: true })}>
				<Button disabled={busy || unacknowledged.length === 0}>{tx("全部确认", "Acknowledge all")}</Button>
			</Popconfirm>
		</Space>}>
			<Table<ContainerSecurityAlert> rowKey="id" size="small" loading={loading && !alerts} dataSource={visibleAlerts} scroll={{ x: 1150 }}
				expandable={{ expandRowByClick: true, expandedRowKeys: expandedAlerts, onExpandedRowsChange: setExpandedAlerts, expandedRowRender: (alert) => <ContainerSecurityAlertDetail alert={alert} evidence={list?.evidence ?? {}} running={watching && list ? new Set(list.processes.map((item) => item.key)) : null} disabled={busy || !watching} onCollect={(targets) => void collect(targets)} onKill={(target) => void kill(target)} onOpenProcess={setSelectedKey} aiAvailable={aiAvailable} aiBusy={busy} onJudge={() => void judge({ alertId: alert.id })} /> }}
				locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={enabled ? tx("暂无告警。对不上命令的可疑进程和文件变化会出现在这里。", "No alerts. Suspicious processes no command explains, and file changes, appear here.") : tx("暂无告警记录。", "No alerts recorded.")} /> }}
				columns={[
					{ title: tx("时间", "Time"), width: 165, render: (_, row) => time(row.at) },
					{ title: tx("等级", "Severity"), width: 125, render: (_, row) => <Space size={4}><Tag color={SEVERITY_COLORS[row.severity]}>{pick(SEVERITY_LABELS[row.severity])}</Tag>{row.notified ? <Tag color="blue">{tx("已推送", "pushed")}</Tag> : null}</Space> },
					{ title: "AI", width: 200, render: (_, row) => <Space size={4} wrap>
						{row.ai ? <AiVerdictTag verdict={row.ai} /> : null}
						{row.aiError ? <Tag color="warning" title={row.aiError}>{tx("判定失败", "failed")}</Tag> : null}
						{row.aiAction ? <Tag color={row.aiAction.killed.length > 0 ? "green" : "default"} title={actionTitle(row.aiAction)}>{row.aiAction.killed.length > 0 ? `${tx("已结束", "ended")} ${row.aiAction.killed.join("、")}` : tx("未能结束", "not ended")}</Tag> : null}
					</Space> },
					{ title: tx("规则", "Rule"), width: 200, render: (_, row) => pick(RULE_LABELS[row.rule]) },
					{ title: tx("对象", "Subject"), ellipsis: true, render: (_, row) => <span className="csec-command">{row.subjectText || row.subject}</span> },
					{ title: tx("进程", "PIDs"), width: 110, render: (_, row) => (row.processes.length === 0 ? "—" : row.processes.map((proc) => proc.pid).join(", ")) },
					{ title: tx("状态", "Status"), width: 130, render: (_, row) => row.acknowledged ? <Badge status="default" text={tx("已确认", "Acknowledged")} /> : <Button size="small" disabled={busy} onClick={(event) => { event.stopPropagation(); void acknowledge({ alertId: row.id }); }}>{tx("确认", "Acknowledge")}</Button> },
				]} />
			</Section>
			</div> : null}
			{tab === "processes" ? <Section extra={<Space wrap className="csec-toolbar">
			<Input.Search allowClear className="csec-search" placeholder={tx("搜索命令或 PID", "Search command or PID")} aria-label={tx("搜索进程", "Search processes")} onSearch={(value) => setQuery(value)} />
			<Segmented size="small" value={scope} onChange={(value) => setScope(value === "flagged" ? "flagged" : "all")} options={[{ value: "all", label: tx("全部", "All") }, { value: "flagged", label: tx("待确认与可疑", "Pending and flagged") }]} />
			<Button icon={<FileSearchOutlined />} disabled={busy || !watching || picked.length === 0} onClick={() => void collect(picked)}>{tx("取证", "Collect evidence")}{picked.length ? ` (${picked.length})` : ""}</Button>
		</Space>}>
			<Table<ContainerSecurityProcessItem> rowKey="key" size="small" loading={loading && !list} dataSource={processes} scroll={{ x: 1100 }} pagination={{ defaultPageSize: 20, showSizeChanger: true }}
				rowSelection={{ selectedRowKeys: checked, onChange: (keys) => setChecked(keys.map(String)) }}
				onRow={(row) => ({ onClick: () => setSelectedKey(row.key), style: { cursor: "pointer" } })}
				locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={enabled ? tx("没有符合条件的进程。", "No matching processes.") : tx("开启监控后，工作容器里的进程会列在这里。", "Once the watch is on, the processes of the work container are listed here.")} /> }}
				columns={[
					{ title: "PID", width: 90, render: (_, row) => row.pid },
					{ title: tx("进程", "Process"), ellipsis: true, render: (_, row) => <span className="csec-command" title={commandOf(row.argv, row.exe ?? row.comm)}>{commandOf(row.argv, row.exe ?? row.comm)}</span> },
					{ title: tx("来源", "Source"), width: 120, render: (_, row) => pick(SOURCE_LABELS[row.source]) },
					{ title: tx("判定", "Verdict"), width: 260, render: (_, row) => <StatusTag item={row} /> },
					{ title: "AI", width: 150, render: (_, row) => row.ai ? <AiVerdictTag verdict={row.ai} /> : "—" },
					{ title: tx("已建立的连接", "Established connections"), width: 260, render: (_, row) => { const remotes = remotesOf(row.sockets); return remotes.length === 0 ? "—" : <Space size={4} wrap>{remotes.slice(0, 3).map((remote) => <Tag key={remote} className="csec-command">{remote}</Tag>)}{remotes.length > 3 ? `+${remotes.length - 3}` : null}</Space>; } },
					{ title: tx("首次发现", "First seen"), width: 165, render: (_, row) => time(row.firstSeenAt) },
				]} />
		</Section> : null}
		{tab === "inspections" ? <Section>
			<ContainerSecurityInspectionLog inspections={log ?? []} loading={loading && log === null} describe={describe} onOpenProcess={setSelectedKey} onOpenAlert={openAlert} />
		</Section> : null}
		<Drawer title={selected ? `${tx("进程", "Process")} ${selected.pid}` : tx("进程详情", "Process details")} open={selectedKey !== null} onClose={() => setSelectedKey(null)} size={760} destroyOnHidden>
			{selected ? <ContainerSecurityProcessDetail item={selected} evidence={list?.evidence[selected.key]} disabled={busy || !watching} onCollect={() => void collect([selected])} onKill={() => void kill(selected)} aiAvailable={aiAvailable} aiBusy={busy} onJudge={() => void judge({ hostPid: selected.hostPid, start: selected.start })} /> : list ? <Empty description={tx("这个进程已经不在最新采样里。", "This process is no longer in the latest sample.")} /> : <Spin />}
		</Drawer>
		<Drawer title={tx("容器安全设置", "Container security settings")} open={settings} onClose={() => setSettings(false)} size={520} destroyOnHidden>
			{draft ? <ContainerSecuritySettings draft={draft} onChange={setDraft} busy={busy} onSave={() => void save(draft)} /> : null}
		</Drawer>
	</Page>;
}
