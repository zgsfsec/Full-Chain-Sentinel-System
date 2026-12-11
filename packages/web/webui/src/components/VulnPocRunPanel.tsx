/**
 * A finding's POC running in the terminal overlay.
 *
 * The detail drawer closes for it — the overlay is drawn under antd's drawers,
 * and the output wants the width. On top of the terminal sits what a bare terminal
 * lacks: which record this is, what it is running, and whether it still is. Under
 * it sits what the output is read against: the record's success criteria, and the
 * output the agent submitted.
 *
 * The console does not say whether the flaw reproduced. It shows the exit code and
 * leaves the comparison to the operator, the way the rest of the hub leaves the
 * rating to them.
 *
 * Like the terminal panel, this one is a plain xterm; the pty is the server's (see
 * `packages/web/src/vuln-poc-run.ts`). Closing the overlay does not stop the run,
 * and the drawer's 「上次运行」 line brings its output back.
 *
 * 「流量审计」 leaves the way closing does: the overlay covers every page, so it
 * goes, and the audit opens on the target's requests. The run goes on regardless.
 */

import { ApiOutlined, CaretRightOutlined, StopOutlined } from "@ant-design/icons";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import "@xterm/xterm/css/xterm.css";
import { Alert, Badge, Button, Modal, Space, Tag, Typography } from "antd";
import { t } from "../i18n.ts";
import { SENTINEL_VULN_SEVERITY_LABELS, type SentinelVulnerability } from "../types.ts";
import {
	diagnosePocFailure,
	lastRunOf,
	pocRunBar,
	pocRunCommand,
	pocRunFolder,
	pocRunTrafficQuery,
	stripAnsi,
	type VulnPocRuns,
} from "../vuln-poc-runs.ts";
import { CopyButton, PocRunStatus, SEVERITY_COLORS, useNow } from "./VulnPage.tsx";
import { Overlay } from "./Overlay.tsx";
import { terminalFont, terminalTheme } from "./TerminalPanel.tsx";
import "./vuln-poc-run.css";

const { Text } = Typography;

/** How many frames a start waits for its terminal to be laid out before giving up on measuring it. */
const MEASURE_FRAMES = 30;

/** What the confirmation says, exported so that it can be rendered on its own. */
export function VulnPocRunConfirmBody({
	record,
	projectName,
	container,
}: {
	record: SentinelVulnerability;
	projectName: string;
	container: string | null;
}) {
	const command = pocRunCommand(record);
	const folder = pocRunFolder(record);
	if (!record.poc || !command || !folder) return null;
	return (
		<div className="poc-run-confirm">
			<Space size={8} wrap>
				<Tag color={SEVERITY_COLORS[record.severity]} variant="filled">
					{SENTINEL_VULN_SEVERITY_LABELS[record.severity]}
				</Tag>
				<Text code>{record.label}</Text>
				<Text strong>{record.title}</Text>
			</Space>
			<Text type="secondary">{t("详情会先收起，这条命令在终端里执行，输出实时显示在那里。")}</Text>
			<div className="vulnhub-poc__block">
				<Text className="vulnhub-poc__label">{t("实际执行的命令")}</Text>
				<pre className="vulnhub-pre">{command}</pre>
			</div>
			<dl className="poc-run-facts">
				<dt>{t("运行位置")}</dt>
				<dd>{`${projectName} · ${container ?? ""} · /work`}</dd>
				<dt>{t("脚本来源")}</dt>
				<dd>{t("这条记录保存的脚本。每次运行前写入 {folder}，不用容器里的同名文件。", { folder })}</dd>
				<dt>{t("目标")}</dt>
				<dd>
					<Text code>{record.target}</Text>
				</dd>
			</dl>
			<Alert type="warning" showIcon title={t("脚本由 Agent 提交，会真实访问目标。请确认目标在授权范围内。")} />
		</div>
	);
}

/**
 * The confirmation every start goes through, from the drawer and from the panel
 * alike — a re-run too. A POC attacks a real target, and the command that runs is
 * not the one stored, so the operator sees exactly what will run, and where,
 * before anything does.
 */
export function VulnPocRunConfirm({
	vuln,
	projectName,
	container,
	onRun,
	onCancel,
}: {
	/** The record whose POC is about to run; null when no dialog is open. */
	vuln: SentinelVulnerability | null;
	projectName: string;
	container: string | null;
	onRun: (vuln: SentinelVulnerability) => void;
	onCancel: () => void;
}) {
	// Kept while the dialog closes, so that its content does not blank out mid-motion.
	const shown = useRef(vuln);
	if (vuln) shown.current = vuln;
	const record = shown.current;
	if (!record?.poc) return null;
	return (
		<Modal
			open={vuln !== null}
			// Inline, like the hub's other dialogs, and above the detail drawer and the
			// terminal overlay whichever order they were created in.
			getContainer={false}
			zIndex={1010}
			width={560}
			title={t("运行复现 POC")}
			okText={t("开始运行")}
			cancelText={t("取消")}
			okButtonProps={{ icon: <CaretRightOutlined /> }}
			onOk={() => onRun(record)}
			onCancel={onCancel}
			destroyOnHidden
		>
			<VulnPocRunConfirmBody record={record} projectName={projectName} container={container} />
		</Modal>
	);
}

export function VulnPocRunPanel({
	vuln,
	projectName,
	container,
	runs,
	startToken,
	failure,
	onStart,
	onInput,
	onStop,
	onRequestRun,
	onClose,
	onShowTraffic,
}: {
	/** The record whose POC this overlay shows. */
	vuln: SentinelVulnerability;
	projectName: string;
	container: string | null;
	runs: VulnPocRuns;
	/** Counts the starts asked of this overlay. Each one measures the terminal and calls `onStart`; 0 only shows a run already made. */
	startToken: number;
	/** Why the last start began nothing; null while none did. */
	failure: string | null;
	onStart: (cols: number, rows: number) => void;
	onInput: (runId: string, data: string) => void;
	onStop: (runId: string) => void;
	/** Ask to run again; the console confirms before anything starts. */
	onRequestRun: () => void;
	/** Back to the detail drawer. The run itself keeps going. */
	onClose: () => void;
	/** To the traffic audit, which opens on the record's target in place of the overlay. The run keeps going too. */
	onShowTraffic?: () => void;
}) {
	const snapshot = useSyncExternalStore(runs.subscribe, runs.snapshot, runs.snapshot);
	const view = lastRunOf(snapshot, vuln.id);
	/** A start this overlay has asked the server for that no run has answered yet. */
	const [asked, setAsked] = useState(false);
	const bar = pocRunBar(asked, startToken, failure, view);
	const live = bar === "live";
	const now = useNow(live);
	const [compare, setCompare] = useState(false);
	const hostRef = useRef<HTMLDivElement | null>(null);
	const terminalRef = useRef<Terminal | null>(null);
	const fitRef = useRef<FitAddon | null>(null);
	/** The run whose output is on screen: a new run starts from an empty screen, and the same one is not written twice. */
	const shownRef = useRef<string | null>(null);
	// The effects below run once, so what they need is read through a ref rather
	// than by re-creating the terminal on every render.
	const latest = useRef({ vulnId: vuln.id, runs, onStart, onInput });
	latest.current = { vulnId: vuln.id, runs, onStart, onInput };

	/** Measure the terminal and ask for a run at that size; false when it has not been laid out yet. */
	const requestStart = (): boolean => {
		const term = terminalRef.current;
		const fit = fitRef.current;
		if (!term || !fit) return false;
		fit.fit();
		// A host that has not been laid out yet measures as zero columns. Asking then
		// would size the pty by the server's default instead of by the panel.
		if (term.cols < 20 || term.rows < 5) return false;
		latest.current.onStart(term.cols, term.rows);
		setAsked(true);
		return true;
	};

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const term = new Terminal({
			theme: terminalTheme(),
			fontFamily: terminalFont(),
			fontSize: 12,
			lineHeight: 1.2,
			cursorBlink: true,
			scrollback: 5000,
			// The pty is created at the size measured here and cannot be resized
			// afterwards; xterm keeps that geometry so the two never disagree.
			convertEol: false,
		});
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.open(host);
		fit.fit();
		terminalRef.current = term;
		fitRef.current = fit;
		const disposeData = term.onData((data) => {
			const runId = shownRef.current;
			if (runId) latest.current.onInput(runId, data);
		});
		const show = (runId: string): void => {
			if (shownRef.current === runId) return;
			shownRef.current = runId;
			term.reset();
			// A reset does not bring back a cursor that was turned off (see the exit
			// below); this run has one, so it is turned on for it.
			term.write("\x1b[?25h");
			term.write(latest.current.runs.outputOf(runId));
			term.focus();
		};
		// Opened to see a run that was already made (「查看输出」): its output is in the store.
		const known = latest.current.runs.last(latest.current.vulnId);
		if (known) show(known.info.runId);
		const unsubscribe = latest.current.runs.onEvent((event) => {
			if (event.kind === "started") {
				// Only the newest run of this record changes the screen: another record's
				// leaves it alone. The announcement answers a start that was asked for
				// whichever run it names — the server joins a second request to a run
				// that is already going, and says so with that run.
				const newest = latest.current.runs.last(latest.current.vulnId);
				if (event.vulnId === latest.current.vulnId && newest?.info.runId === event.runId) {
					setAsked(false);
					show(event.runId);
				}
				return;
			}
			if (event.runId === shownRef.current) term.write(event.data);
		});
		return () => {
			unsubscribe();
			disposeData.dispose();
			term.dispose();
			terminalRef.current = null;
			fitRef.current = null;
		};
		// Mount once: the terminal instance is what the panel is.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	useEffect(() => {
		if (startToken === 0) return;
		// The overlay has just been inserted. Measure at once, and for a few frames more
		// if the browser has not laid it out yet. The first try does not wait on a
		// frame: a tab in the background is given none, and the operator has already
		// said to run.
		let frame = 0;
		const attempt = (left: number): void => {
			if (requestStart() || left === 0) return;
			frame = requestAnimationFrame(() => attempt(left - 1));
		};
		attempt(MEASURE_FRAMES);
		return () => cancelAnimationFrame(frame);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [startToken]);

	// A run that is over takes no input, and the cursor would say it does. The server
	// sends the exit after the last of the output, and writes keep their order. A reset
	// does not undo it, so the next run turns the cursor back on when it is shown.
	const exit = view?.exit ?? null;
	useEffect(() => {
		if (exit) terminalRef.current?.write("\x1b[?25l");
	}, [exit]);

	const command = view?.info.command ?? pocRunCommand(vuln) ?? "";
	// The screen holds a run that is over, and nothing is happening to it: it can be copied
	// and run again — also when the start after it began nothing.
	const result = Boolean(view?.exit) && (bar === "over" || bar === "failed");
	// A non-zero exit is read off the output for the one failure that has a fix to offer.
	const diagnosis =
		view?.exit && bar === "over" && view.exit.code !== 0 && !view.exit.stopped
			? diagnosePocFailure(runs.outputOf(view.info.runId))
			: null;
	// The audit searches for the target's host where the target has one; the button says which it will be.
	const trafficHost = pocRunTrafficQuery(vuln.target);

	return (
		<Overlay
			title={t("终端")}
			subtitle={[projectName, container].filter(Boolean).join(" · ")}
			className="poc-run-panel"
			onClose={onClose}
			actions={
				<>
					{onShowTraffic ? (
						<Button
							size="small"
							icon={<ApiOutlined />}
							onClick={onShowTraffic}
							title={
								trafficHost
									? t("面板收起，到流量审计里按 {host} 筛选请求；运行不会中断。", { host: trafficHost })
									: t("面板收起，到流量审计里看这个项目的请求；运行不会中断。")
							}
						>
							{t("流量审计")}
						</Button>
					) : null}
					<Button size="small" onClick={onClose}>
						{t("回到漏洞详情")}
					</Button>
				</>
			}
		>
			<div className="poc-run">
				<div className={`poc-run-bar${live ? " is-live" : ""}`}>
					<div className="poc-run-bar__vuln">
						<Tag color={SEVERITY_COLORS[vuln.severity]} variant="filled">
							{SENTINEL_VULN_SEVERITY_LABELS[vuln.severity]}
						</Tag>
						<Text code>{vuln.label}</Text>
						<Text strong className="poc-run-bar__title" title={vuln.title}>
							{vuln.title}
						</Text>
					</div>
					<div className="poc-run-bar__line">
						{bar === "starting" ? <Badge status="processing" text={t("正在启动…")} /> : null}
						{bar === "failed" ? <Badge status="warning" text={t("没有启动")} /> : null}
						{view && (bar === "live" || bar === "over") ? <PocRunStatus view={view} now={now} /> : null}
						<span className="poc-run-cmd" title={command}>
							{command}
						</span>
						{live && view ? (
							<Button size="small" danger icon={<StopOutlined />} onClick={() => onStop(view.info.runId)}>
								{t("停止")}
							</Button>
						) : null}
						{result && view ? (
							<>
								{/* Named, not only an icon: the terminal is where the mouse is not. */}
								<CopyButton text={stripAnsi(runs.outputOf(view.info.runId))} label={t("复制输出")} />
								<Button size="small" onClick={onRequestRun}>
									{t("重新运行")}
								</Button>
							</>
						) : null}
					</div>
				</div>
				<div className="poc-run-term">
					<div ref={hostRef} className="poc-run-term__host" />
				</div>
				{bar === "failed" && failure ? (
					<Alert
						type="warning"
						showIcon
						className="poc-run-hint"
						title={failure}
						description={t("POC 在项目容器里执行。到「项目」页启动或重建工作容器后，再回来运行。")}
						action={
							<Button size="small" onClick={requestStart}>
								{t("重试")}
							</Button>
						}
					/>
				) : null}
				{diagnosis ? (
					<Alert
						type="error"
						showIcon
						className="poc-run-hint"
						title={diagnosis.title}
						description={t("装好依赖后重新运行。安装命令可以复制到终端里执行。")}
						action={
							<CopyButton text={diagnosis.fix} label={t("复制 {command}", { command: diagnosis.fix })} />
						}
					/>
				) : null}
				<div className="poc-run-criteria">
					<Text type="secondary" className="poc-run-criteria__label">
						{t("成功判定")}
					</Text>
					<span className="poc-run-criteria__text">{vuln.poc?.successCriteria}</span>
					<Button
						type="link"
						size="small"
						className="poc-run-criteria__compare"
						onClick={() => setCompare((value) => !value)}
					>
						{compare ? t("收起提交时输出") : t("提交时输出")}
					</Button>
				</div>
				{compare ? <pre className="vulnhub-pre poc-run-criteria__recorded">{vuln.poc?.output}</pre> : null}
				<Text type="secondary" className="poc-run-note">
					{t("输出实时来自项目容器里的独立进程，不进会话记录。脚本提问时可以直接在这里输入；关掉面板不会停止运行。")}
				</Text>
			</div>
		</Overlay>
	);
}
