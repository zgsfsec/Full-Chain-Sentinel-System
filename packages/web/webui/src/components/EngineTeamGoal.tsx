/**
 * The coordinator-only Goal of a generic Swarm team (kind: "team").
 *
 * The operator sees a compact status pill in the Coordinator panel's header.
 * Opening it slides a details drawer over that panel: objective, acceptance
 * criteria, progress, rounds, completion evidence and blockers. Members never
 * see any of this; the Goal belongs to the coordinator's view only.
 */

import {
	AimOutlined,
	CheckCircleFilled,
	ClockCircleOutlined,
	CloseOutlined,
	DownOutlined,
	ExclamationCircleFilled,
} from "@ant-design/icons";
import { Button, Space, Tag, Typography } from "antd";
import type { Ref } from "react";
import { t } from "../i18n.ts";
import type { SentinelTeamGoal, SentinelTeamGoalPauseReason } from "../types.ts";

const { Text } = Typography;

export function teamGoalStatusLabel(status: SentinelTeamGoal["status"]): string {
	if (status === "active") return t("进行中");
	if (status === "completed") return t("已完成");
	return t("已阻塞");
}

function teamGoalStatusColor(status: SentinelTeamGoal["status"]): "processing" | "success" | "warning" {
	if (status === "active") return "processing";
	if (status === "completed") return "success";
	return "warning";
}

function teamGoalPauseLabel(reason: SentinelTeamGoalPauseReason | undefined): string {
	if (reason === "limit") return t("轮数上限");
	if (reason === "no-progress") return t("空转熔断");
	return "";
}

type TeamGoalProgressTone = "done" | "todo" | "blocked";

function TeamGoalProgressBar({ goal }: { goal: SentinelTeamGoal }) {
	const done = goal.progress.done.length;
	const todo = goal.progress.todo.length;
	const blocked = goal.progress.blockers.length;
	const total = done + todo + blocked;
	const segment = (tone: TeamGoalProgressTone, count: number) =>
		count > 0 ? (
			<span
				key={tone}
				className={`engine-team-goal__bar-seg is-${tone}`}
				style={{ width: `${(count / Math.max(total, 1)) * 100}%` }}
			/>
		) : null;
	return (
		<div
			className="engine-team-goal__bar"
			role="img"
			aria-label={`${t("已完成")} ${done} · ${t("待办")} ${todo} · ${t("阻塞")} ${blocked}`}
		>
			{segment("done", done)}
			{segment("todo", todo)}
			{segment("blocked", blocked)}
		</div>
	);
}

function TeamGoalLegend({ goal }: { goal: SentinelTeamGoal }) {
	return (
		<div className="engine-team-goal__legend">
			<span>
				<i className="engine-team-goal__dot is-done" />
				{t("已完成")} <b>{goal.progress.done.length}</b>
			</span>
			<span>
				<i className="engine-team-goal__dot is-todo" />
				{t("待办")} <b>{goal.progress.todo.length}</b>
			</span>
			<span>
				<i className="engine-team-goal__dot is-blocked" />
				{t("阻塞")} <b>{goal.progress.blockers.length}</b>
			</span>
		</div>
	);
}

function TeamGoalProgressGroup({
	tone,
	label,
	items,
}: {
	tone: TeamGoalProgressTone;
	label: string;
	items: string[];
}) {
	if (items.length === 0) return null;
	const icon =
		tone === "done" ? (
			<CheckCircleFilled style={{ color: "var(--ant-color-success)" }} />
		) : tone === "todo" ? (
			<ClockCircleOutlined style={{ color: "var(--ant-color-primary)" }} />
		) : (
			<ExclamationCircleFilled style={{ color: "var(--ant-color-warning)" }} />
		);
	return (
		<div className={`engine-team-goal__group is-${tone}`}>
			<div className="engine-team-goal__group-label">
				{icon}
				<span>
					{label} <b>{items.length}</b>
				</span>
			</div>
			<ul className="engine-team-goal__bullets">
				{items.map((item, index) => (
					<li key={`${tone}-${index}-${item}`}>{item}</li>
				))}
			</ul>
		</div>
	);
}

function TeamGoalList({ label, items }: { label: string; items: string[] }) {
	if (items.length === 0) return null;
	return (
		<div className="engine-team-goal__section">
			<Text strong>{label}</Text>
			<ul className="engine-team-goal__list">
				{items.map((item, index) => (
					<li key={`${label}-${index}`}>{item}</li>
				))}
			</ul>
		</div>
	);
}

/** Full Goal details shown in the Coordinator panel's drawer. */
export function TeamGoalDetail({ goal, roundLimit }: { goal: SentinelTeamGoal; roundLimit: number }) {
	return (
		<div className="engine-team-goal__detail">
			<section className="engine-team-goal__section">
				<Text type="secondary" className="engine-team-goal__label">
					{t("目标")}
				</Text>
				<Text className="engine-team-goal__objective">{goal.objective}</Text>
			</section>
			<div className="engine-team-goal__stats">
				<div className="engine-team-goal__stat">
					<div className="engine-team-goal__stat-value">
						{goal.roundsUsed}
						<small>
							{" / "}
							{roundLimit} {t("轮")}
						</small>
					</div>
					<div className="engine-team-goal__stat-label">{t("自动续跑")}</div>
				</div>
				<div className="engine-team-goal__stat">
					<div className="engine-team-goal__stat-value">{goal.criteria.length}</div>
					<div className="engine-team-goal__stat-label">{t("验收标准")}</div>
				</div>
				<div className="engine-team-goal__stat">
					<div className="engine-team-goal__stat-value">{goal.progress.blockers.length}</div>
					<div className="engine-team-goal__stat-label">{t("阻塞项")}</div>
				</div>
			</div>
			<section className="engine-team-goal__section">
				<Text type="secondary" className="engine-team-goal__label">
					{t("进度")}
				</Text>
				<TeamGoalProgressBar goal={goal} />
				<TeamGoalLegend goal={goal} />
			</section>
			<div className="engine-team-goal__groups">
				<TeamGoalProgressGroup tone="done" label={t("已完成")} items={goal.progress.done} />
				<TeamGoalProgressGroup tone="todo" label={t("待办")} items={goal.progress.todo} />
				<TeamGoalProgressGroup tone="blocked" label={t("阻塞")} items={goal.progress.blockers} />
			</div>
			<section className="engine-team-goal__section">
				<Text type="secondary" className="engine-team-goal__label">
					{t("验收标准")} <span className="engine-team-goal__count">{goal.criteria.length}</span>
				</Text>
				<ol className="engine-team-goal__criteria">
					{goal.criteria.map((criterion, index) => (
						<li key={`${index}-${criterion}`}>{criterion}</li>
					))}
				</ol>
			</section>
			{goal.completion ? (
				<section className="engine-team-goal__section engine-team-goal__outcome">
					<Text strong>{t("完成结论")}</Text>
					<Text>{goal.completion.summary}</Text>
					{goal.completion.criteria.map((item, index) => (
						<Text key={`${index}-${item.criterion}`} className="engine-team-goal__item">
							{t("{state}：{criterion} —— {evidence}", {
								state: item.met ? t("满足") : t("未满足"),
								criterion: item.criterion,
								evidence: item.evidence,
							})}
						</Text>
					))}
					<TeamGoalList label={t("完成证据")} items={goal.completion.evidence} />
				</section>
			) : null}
			{goal.blocked ? (
				<section className="engine-team-goal__section engine-team-goal__outcome is-blocked">
					<Text strong type="danger">
						{t("阻塞原因：{reason}", { reason: goal.blocked.reason })}
					</Text>
					<TeamGoalList label={t("阻塞证据")} items={goal.blocked.evidence} />
				</section>
			) : null}
			<div className="engine-team-goal__meta-row">
				<Text type="secondary">
					{t("自动续跑 {used}/{limit} 轮", { used: goal.roundsUsed, limit: roundLimit })}
				</Text>
				<Text type="secondary">
					{t("连续空转 {count} 轮", { count: goal.noProgressStreak })}
				</Text>
				{goal.pauseReason ? (
					<Tag color="warning">{t("上次暂停：{reason}", { reason: teamGoalPauseLabel(goal.pauseReason) })}</Tag>
				) : null}
				<Text type="secondary">
					{t("目标 ID")}：<code>{goal.id}</code>
				</Text>
			</div>
		</div>
	);
}

/** The Goal entry in the Coordinator panel's header. */
export function TeamGoalPill({
	goal,
	roundLimit,
	open,
	drawerId,
	onToggle,
	buttonRef,
}: {
	goal: SentinelTeamGoal;
	roundLimit: number;
	open: boolean;
	drawerId: string;
	onToggle: () => void;
	buttonRef?: Ref<HTMLButtonElement>;
}) {
	return (
		<Button
			ref={buttonRef}
			size="small"
			className={`engine-team-goal__pill is-${goal.status}`}
			onClick={onToggle}
			aria-expanded={open}
			aria-controls={drawerId}
			aria-haspopup="dialog"
		>
			<AimOutlined />
			<span className="engine-team-goal__pill-status">{`Goal · ${teamGoalStatusLabel(goal.status)}`}</span>
			<span className="engine-team-goal__pill-objective">{goal.objective}</span>
			<span className="engine-team-goal__pill-meta">
				{t("自动续跑 {used}/{limit} 轮", { used: goal.roundsUsed, limit: roundLimit })} ·{" "}
				{t("验收标准")} {goal.criteria.length}
			</span>
			<DownOutlined className="engine-team-goal__pill-caret" />
		</Button>
	);
}

/** The right-side drawer over the Coordinator panel; inert while closed. */
export function TeamGoalDrawer({
	goal,
	roundLimit,
	open,
	drawerId,
	onClose,
	closeButtonRef,
}: {
	goal: SentinelTeamGoal;
	roundLimit: number;
	open: boolean;
	drawerId: string;
	onClose: () => void;
	closeButtonRef?: Ref<HTMLButtonElement>;
}) {
	return (
		<>
			<div
				className={`engine-team-goal__scrim${open ? " is-open" : ""}`}
				aria-hidden="true"
				onClick={open ? onClose : undefined}
			/>
			<aside
				id={drawerId}
				className={`engine-team-goal__drawer${open ? " is-open" : ""}`}
				role="dialog"
				aria-modal="true"
				aria-label={t("Goal 详情")}
				aria-hidden={!open}
				inert={!open}
			>
				<div className="engine-team-goal__drawer-head">
					<Space size={8} align="center">
						<AimOutlined style={{ color: "var(--ant-color-primary)" }} />
						<Text strong>{t("Goal 详情")}</Text>
						<Tag color={teamGoalStatusColor(goal.status)} variant="filled">
							{teamGoalStatusLabel(goal.status)}
						</Tag>
					</Space>
					<Button
						ref={closeButtonRef}
						size="small"
						type="text"
						icon={<CloseOutlined />}
						aria-label={t("关闭 Goal 详情")}
						onClick={onClose}
					/>
				</div>
				<div className="engine-team-goal__drawer-scroll">
					<TeamGoalDetail goal={goal} roundLimit={roundLimit} />
				</div>
			</aside>
		</>
	);
}
