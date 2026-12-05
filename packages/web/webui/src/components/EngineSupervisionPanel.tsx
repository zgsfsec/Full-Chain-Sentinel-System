/**
 * 工程监督面板：工程页顶部的「工程监督」入口打开的抽屉。
 *
 * 一个开关管住整轮工程：开启后每个 worker 会话都被任务级监督，跨任务观察者
 * 按小时预算分析整轮工程，指出重复劳动，并给出给指挥官的下一步建议。
 * 面板只读服务端推来的视图，设置改动都通过 engine_supervision_set 回写。
 */

import { Alert, Button, Descriptions, Empty, Input, Segmented, Space, Switch, Tag, Typography } from "antd";
import { useEffect, useState } from "react";
import {
	SUPERVISION_MODES,
	initialSupervisionStrategies,
	supervisionLaunchSettings,
	type SupervisionLaunchMode,
} from "../engine-supervision.ts";
import { t } from "../i18n.ts";
import { SUPERVISOR_STRATEGY_OPTIONS, supervisorStrategyKey, supervisorStrategyLabel } from "../supervisor-strategy.ts";
import type {
	SentinelEngineSupervisionAdvice,
	SentinelEngineSupervisionKind,
	SentinelEngineSupervisionTarget,
	SentinelEngineSupervisionView,
	SentinelEngineTask,
	SentinelSupervisorAdviceStatus,
	SentinelSupervisorDelivery,
	SentinelSupervisorMode,
	SentinelSupervisorProgress,
	SentinelSupervisorStrategyRef,
} from "../types.ts";
import "./engine-supervision.css";

const { Text } = Typography;

const PROGRESS_LABELS: Record<SentinelSupervisorProgress, string> = {
	advancing: t("有进展"),
	stalled: t("停滞"),
	looping: t("循环"),
	unknown: t("未判断"),
};

const PROGRESS_COLORS: Record<SentinelSupervisorProgress, string> = {
	advancing: "green",
	stalled: "orange",
	looping: "red",
	unknown: "default",
};

const TARGET_LABELS: Record<SentinelEngineSupervisionTarget, string> = {
	commander: t("指挥官"),
	task: t("任务"),
};

const KIND_LABELS: Record<SentinelEngineSupervisionKind, string> = {
	duplicate: t("重复劳动"),
	"off-track": t("偏离目标"),
	rethink: t("需要换思路"),
	"wrap-up": t("可以收尾"),
	other: t("其他"),
};

const ADVICE_STATUS_LABELS: Record<SentinelSupervisorAdviceStatus, string> = {
	pending: t("待确认"),
	sent: t("已发送"),
	ignored: t("已忽略"),
};

const ADVICE_STATUS_COLORS: Record<SentinelSupervisorAdviceStatus, string> = {
	pending: "orange",
	sent: "green",
	ignored: "default",
};

/** The run's supervision, as the drawer shows it; every change goes back through `engine_supervision_set`. */
export function EngineSupervisionPanel({
	engineId,
	view,
	defaultStrategies,
	tasks,
	onSend,
}: {
	engineId: string;
	/** The live view; null while the run has no supervision. */
	view: SentinelEngineSupervisionView | null;
	/** The global default strategies, used when the run has none yet. */
	defaultStrategies: SentinelSupervisorStrategyRef[];
	/** The run's tasks, so an advice about a task can name it. */
	tasks?: SentinelEngineTask[];
	onSend: (message: unknown) => void;
}) {
	const [note, setNote] = useState(view?.note ?? "");
	// A pushed view is the server's truth: it overwrites what is on screen.
	useEffect(() => {
		setNote(view?.note ?? "");
	}, [view?.note]);

	const fallback = initialSupervisionStrategies(defaultStrategies);
	const strategies = view && view.strategies.length > 0 ? view.strategies : fallback;
	const launchMode: SupervisionLaunchMode = !view
		? "auto"
		: view.mode === "observe"
			? "observe"
			: view.delivery === "auto"
				? "auto"
				: "confirm";

	const sendSettings = (next: {
		mode: SentinelSupervisorMode;
		delivery: SentinelSupervisorDelivery;
		strategies: SentinelSupervisorStrategyRef[];
		note: string;
	}): void => {
		onSend({
			type: "engine_supervision_set",
			engineId,
			supervision: {
				enabled: true,
				mode: next.mode,
				delivery: next.delivery,
				strategies: next.strategies,
				note: next.note,
			},
		});
	};

	const toggle = (checked: boolean): void => {
		if (!checked) {
			onSend({ type: "engine_supervision_set", engineId, supervision: null });
			return;
		}
		// Turning the switch on starts with advice sent automatically and reviewed
		// afterwards; the operator can still switch to observe or confirm.
		const { mode, delivery } = supervisionLaunchSettings("auto");
		sendSettings({ mode, delivery, strategies: fallback, note: "" });
	};

	const changeMode = (value: SupervisionLaunchMode): void => {
		if (!view) return;
		const { mode, delivery } = supervisionLaunchSettings(value);
		sendSettings({ mode, delivery, strategies, note: note.trim() });
	};

	const toggleStrategy = (ref: SentinelSupervisorStrategyRef): void => {
		if (!view) return;
		const key = supervisorStrategyKey(ref);
		const selected = strategies.some((entry) => supervisorStrategyKey(entry) === key);
		const next = selected
			? strategies.filter((entry) => supervisorStrategyKey(entry) !== key)
			: [...strategies, ref];
		if (next.length === 0) return;
		sendSettings({ mode: view.mode, delivery: view.delivery, strategies: next, note: note.trim() });
	};

	const saveNote = (): void => {
		if (!view || note.trim() === view.note) return;
		sendSettings({ mode: view.mode, delivery: view.delivery, strategies, note: note.trim() });
	};

	const taskTitle = (taskId: string | null): string | null => {
		if (!taskId) return null;
		return tasks?.find((task) => task.id === taskId)?.title ?? null;
	};

	const state = view?.state;
	const advice = view?.advice ?? [];

	return (
		<div className="engine-supervision">
			<Space size={8} wrap className="engine-supervision__switch">
				<Switch checked={view !== null} onChange={toggle} />
				<Text strong>{t("开启工程监督")}</Text>
				{view ? (
					<Tag color={view.running ? "processing" : "default"} variant="filled">
						{view.running ? t("分析中") : t("已开启")}
					</Tag>
				) : null}
			</Space>
			<Text type="secondary">
				{t("开启后每个 worker 会话都被任务级监督，跨任务观察者按小时预算分析整轮工程。")}
			</Text>

			{view ? (
				<>
					<Segmented
						size="small"
						block
						value={launchMode}
						onChange={(value) => changeMode(value as SupervisionLaunchMode)}
						options={SUPERVISION_MODES.map((entry) => ({ value: entry.value, label: entry.label }))}
					/>
					<Text type="secondary">
						{SUPERVISION_MODES.find((entry) => entry.value === launchMode)?.description}
					</Text>

					<div className="engine-supervision__section">
						<Space size={8} wrap>
							<Text strong>{t("监督策略")}</Text>
							<Text type="secondary">{t("{count} 个", { count: strategies.length })}</Text>
						</Space>
						<Space size={6} wrap>
							{SUPERVISOR_STRATEGY_OPTIONS.map((option) => {
								const ref: SentinelSupervisorStrategyRef = { strategy: option.id, customStrategyId: null };
								const selected = strategies.some(
									(entry) => supervisorStrategyKey(entry) === supervisorStrategyKey(ref),
								);
								return (
									<Button
										key={option.id}
										size="small"
										type={selected ? "primary" : "default"}
										onClick={() => toggleStrategy(ref)}
									>
										{option.label}
									</Button>
								);
							})}
						</Space>
						<Text type="secondary">
							{strategies.map((entry) => supervisorStrategyLabel(entry.strategy)).join(" + ")}
						</Text>
					</div>

					<div className="engine-supervision__section">
						<Text strong>{t("补充说明 · 可选")}</Text>
						<Input.TextArea
							value={note}
							maxLength={200}
							rows={2}
							onChange={(event) => setNote(event.target.value)}
							onBlur={saveNote}
							placeholder={t("例如：只允许测试 10.0.0.5，禁止删除业务数据")}
						/>
					</div>

					{view.lastError ? (
						<Alert type="error" showIcon className="ui-page__alert" title={view.lastError} />
					) : null}

					<Descriptions
						size="small"
						column={2}
						bordered
						className="engine-supervision__desc"
						items={[
							{
								key: "progress",
								label: t("进度"),
								children: (
									<Tag color={PROGRESS_COLORS[state?.progress ?? "unknown"]} variant="filled">
										{PROGRESS_LABELS[state?.progress ?? "unknown"]}
									</Tag>
								),
							},
							{
								key: "budget",
								label: t("本小时预算"),
								children: t("已用 {used} / {limit} 次", {
									used: view.budget.used,
									limit: view.budget.limit,
								}),
							},
							{
								key: "analyses",
								label: t("分析次数"),
								children: view.analysisCount,
							},
							{
								key: "model",
								label: t("监督模型"),
								children: view.model?.modelId ?? t("未配置模型"),
							},
						]}
					/>

					<div className="engine-supervision__section">
						<Text strong>{t("结论")}</Text>
						<Text>{state?.summary || t("还没有分析结果。")}</Text>
					</div>

					{state && state.findings.length > 0 ? (
						<div className="engine-supervision__section">
							<Text strong>{t("跨任务观察")}</Text>
							<ul className="engine-supervision__list">
								{state.findings.map((item, index) => (
									<li key={index}>{item}</li>
								))}
							</ul>
						</div>
					) : null}

					{state && state.duplicateWork.length > 0 ? (
						<div className="engine-supervision__section">
							<Text strong>{t("重复劳动")}</Text>
							<ul className="engine-supervision__list">
								{state.duplicateWork.map((item, index) => (
									<li key={index}>{item}</li>
								))}
							</ul>
						</div>
					) : null}

					{state && state.nextActions.length > 0 ? (
						<div className="engine-supervision__section">
							<Text strong>{t("给指挥官的建议")}</Text>
							<ul className="engine-supervision__list">
								{state.nextActions.map((item, index) => (
									<li key={index}>{item}</li>
								))}
							</ul>
						</div>
					) : null}

					<div className="engine-supervision__section">
						<Space size={8} wrap>
							<Text strong>{t("建议")}</Text>
							<Text type="secondary">{t("{count} 条", { count: advice.length })}</Text>
						</Space>
						{advice.length === 0 ? (
							<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("还没有建议。")} />
						) : (
							advice.map((entry) => (
								<AdviceCard
									key={entry.id}
									advice={entry}
									taskTitle={taskTitle(entry.taskId)}
									onAction={(action) =>
										onSend({ type: "engine_supervision_advice_action", engineId, id: entry.id, action })
									}
								/>
							))
						)}
					</div>

					<Space size={8} wrap>
						<Button
							size="small"
							loading={view.running}
							disabled={view.running}
							onClick={() => onSend({ type: "engine_supervision_run_now", engineId })}
						>
							{view.running ? t("分析中…") : t("立即分析")}
						</Button>
					</Space>
				</>
			) : null}
		</div>
	);
}

function AdviceCard({
	advice,
	taskTitle,
	onAction,
}: {
	advice: SentinelEngineSupervisionAdvice;
	taskTitle: string | null;
	onAction: (action: "send" | "ignore") => void;
}) {
	return (
		<section className="engine-supervision__advice">
			<Space size={6} wrap>
				<Tag variant="filled">{TARGET_LABELS[advice.target]}</Tag>
				<Tag variant="filled">{KIND_LABELS[advice.kind]}</Tag>
				<Tag color={ADVICE_STATUS_COLORS[advice.status]} variant="filled">
					{ADVICE_STATUS_LABELS[advice.status]}
				</Tag>
				{taskTitle ? <Text type="secondary">{taskTitle}</Text> : null}
			</Space>
			<pre className="engine-supervision__text">{advice.text}</pre>
			{advice.status === "pending" ? (
				<Space size={8}>
					<Button size="small" type="primary" onClick={() => onAction("send")}>
						{t("发送")}
					</Button>
					<Button size="small" onClick={() => onAction("ignore")}>
						{t("忽略")}
					</Button>
				</Space>
			) : null}
		</section>
	);
}
