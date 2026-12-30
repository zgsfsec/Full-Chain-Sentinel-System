/**
 * Task groups: shared group helpers and the group detail page with its three
 * live sections (occupying slots, queued, ended).
 */

import { Alert, Button, Card, Checkbox, InputNumber, Popconfirm, Progress, Space, Table, Tag, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { useEffect, useState } from "react";
import { t } from "../i18n.ts";
import type { SentinelEngine, SentinelEngineGroup } from "../types.ts";
import { Page } from "../ui/Page.tsx";
import "./engine-group.css";

const { Text } = Typography;

export interface EngineGroupCounts {
	members: SentinelEngine[];
	total: number;
	queued: number;
	running: number;
	paused: number;
	occupied: number;
	completed: number;
	stopped: number;
	ended: number;
	percent: number;
}

/** A group saved with manual start waits paused until the operator starts it. */
export function engineGroupPendingStart(group: SentinelEngineGroup): boolean {
	return group.status === "paused" && group.startedAt === null;
}

/** Group members ordered by their position in the group, then by creation time. */
export function engineGroupMembers(groupId: string, engines: SentinelEngine[]): SentinelEngine[] {
	return engines
		.filter((engine) => engine.groupId === groupId)
		.sort(
			(left, right) =>
				(left.groupSeq ?? Number.MAX_SAFE_INTEGER) - (right.groupSeq ?? Number.MAX_SAFE_INTEGER) ||
				left.createdAt - right.createdAt,
		);
}

export function engineGroupCounts(group: SentinelEngineGroup, engines: SentinelEngine[]): EngineGroupCounts {
	const members = engineGroupMembers(group.id, engines);
	const count = (status: SentinelEngine["status"]): number =>
		members.filter((member) => member.status === status).length;
	const running = count("running");
	const paused = count("paused");
	const queued = count("queued");
	const completed = count("completed");
	const stopped = count("stopped");
	const total = members.length;
	const ended = completed + stopped;
	return {
		members,
		total,
		queued,
		running,
		paused,
		occupied: running + paused,
		completed,
		stopped,
		ended,
		percent: total === 0 ? 0 : Math.round((ended / total) * 100),
	};
}

export function engineGroupStatusLabel(group: SentinelEngineGroup, engines: SentinelEngine[] = []): string {
	if (engineGroupPendingStart(group)) return t("待启动");
	if (group.status === "active") return t("调度中");
	if (group.status === "paused") return t("已暂停调度");
	if (group.status === "stopped") return t("已终止");
	const members = engineGroupMembers(group.id, engines);
	const allCompleted = members.length > 0 && members.every((member) => member.status === "completed");
	return allCompleted ? t("已完成") : t("已结束");
}

export function engineGroupStatusColor(group: SentinelEngineGroup, engines: SentinelEngine[] = []): string {
	if (engineGroupPendingStart(group)) return "blue";
	if (group.status === "active") return "processing";
	if (group.status === "paused") return "orange";
	if (group.status === "stopped") return "default";
	const members = engineGroupMembers(group.id, engines);
	const allCompleted = members.length > 0 && members.every((member) => member.status === "completed");
	return allCompleted ? "green" : "default";
}

export interface EngineGroupBatchSelection {
	/** Selected members that have not ended yet. */
	selected: SentinelEngine[];
	/** Selected queued members that may start now, in group order. */
	start: string[];
	/** Selected paused members that may resume now. */
	resume: string[];
	/** Selected running members that may pause now. */
	pause: string[];
	/** Selected queued, running or paused members that may be terminated now. */
	abort: string[];
}

/** What the batch buttons may do with the current selection in this group. */
export function engineGroupBatchSelection(
	group: SentinelEngineGroup,
	engines: SentinelEngine[],
	selectedIds: readonly string[],
): EngineGroupBatchSelection {
	const wanted = new Set(selectedIds);
	const selected = engineGroupMembers(group.id, engines).filter(
		(member) => wanted.has(member.id) && member.status !== "completed" && member.status !== "stopped",
	);
	const dispatchable = group.status === "active" || group.status === "paused";
	const terminal = group.status === "completed" || group.status === "stopped";
	const canDispatch = dispatchable && !engineGroupPendingStart(group);
	const counts = engineGroupCounts(group, engines);
	const hasFreeSlot = counts.occupied < group.concurrency;
	return {
		selected,
		start:
			canDispatch && hasFreeSlot
				? selected.filter((member) => member.status === "queued").map((member) => member.id)
				: [],
		resume: canDispatch ? selected.filter((member) => member.status === "paused").map((member) => member.id) : [],
		pause: dispatchable ? selected.filter((member) => member.status === "running").map((member) => member.id) : [],
		abort: terminal ? [] : selected.map((member) => member.id),
	};
}

/** Selection state keyed to one group; switching groups starts with nothing selected. */
export function useEngineGroupSelection(groupId: string): {
	selectedIds: string[];
	toggle: (id: string, checked: boolean) => void;
} {
	const [selectedIds, setSelectedIds] = useState<string[]>([]);
	useEffect(() => {
		setSelectedIds([]);
	}, [groupId]);
	return {
		selectedIds,
		toggle: (id, checked) =>
			setSelectedIds((previous) => {
				if (!checked) return previous.filter((item) => item !== id);
				return previous.includes(id) ? previous : [...previous, id];
			}),
	};
}

/** Checkbox column for selecting group members; ended rows disable selection. */
export function engineGroupSelectionColumn(
	selectedIds: readonly string[],
	onToggle: (id: string, checked: boolean) => void,
	blocked?: (engine: SentinelEngine) => boolean,
): TableColumnsType<SentinelEngine>[number] {
	return {
		title: "",
		key: "select",
		width: 36,
		render: (_, engine) => {
			const disabled = blocked?.(engine) === true;
			return (
				<span className="engine-group-select" onClick={(event) => event.stopPropagation()}>
					<Checkbox
						checked={!disabled && selectedIds.includes(engine.id)}
						disabled={disabled}
						aria-label={t("选择任务 {name}", { name: engine.name })}
						onChange={(event) => onToggle(engine.id, event.target.checked)}
					/>
				</span>
			);
		},
	};
}

/** Batch actions for the checked members of a task group. */
export function EngineGroupBatchBar({
	group,
	engines,
	selectedIds,
	onSend,
}: {
	group: SentinelEngineGroup;
	engines: SentinelEngine[];
	selectedIds: readonly string[];
	onSend: (message: unknown) => void;
}) {
	const batch = engineGroupBatchSelection(group, engines, selectedIds);
	return (
		<div className="engine-group-batch">
			<Text type="secondary" className="engine-group-batch__count">
				{t("已选 {count} 个任务", { count: batch.selected.length })}
			</Text>
			<Space size={6} wrap>
				<Button
					size="small"
					disabled={batch.start.length === 0}
					onClick={() => onSend({ type: "engine_group_start_members", id: group.id, ids: batch.start })}
				>
					{t("开始")}
				</Button>
				<Button
					size="small"
					disabled={batch.resume.length === 0}
					onClick={() => onSend({ type: "engine_group_resume_members", id: group.id, ids: batch.resume })}
				>
					{t("继续")}
				</Button>
				<Button
					size="small"
					disabled={batch.pause.length === 0}
					onClick={() => onSend({ type: "engine_group_pause_members", id: group.id, ids: batch.pause })}
				>
					{t("暂停")}
				</Button>
				<Popconfirm
					title={t("终止选中的任务")}
					description={t("终止后选中的任务不能继续，已占用的名额会释放；任务组调度中时自动补入后续排队任务。确定？")}
					okText={t("终止")}
					okButtonProps={{ danger: true }}
					cancelText={t("返回")}
					disabled={batch.abort.length === 0}
					onConfirm={() => onSend({ type: "engine_group_abort_members", id: group.id, ids: batch.abort })}
				>
					<Button size="small" danger disabled={batch.abort.length === 0}>
						{t("终止")}
					</Button>
				</Popconfirm>
			</Space>
		</div>
	);
}

function formatTime(at: number | null): string {
	return at === null ? "—" : new Date(at).toLocaleString("zh-CN", { hour12: false });
}

export function EngineGroupDetail({
	group,
	engines,
	onBack,
	onOpenBoard,
	onSend,
}: {
	group: SentinelEngineGroup;
	engines: SentinelEngine[];
	onBack: () => void;
	onOpenBoard: (engineId: string) => void;
	onSend: (message: unknown) => void;
}) {
	const counts = engineGroupCounts(group, engines);
	const pending = engineGroupPendingStart(group);
	const dispatchable = group.status === "active" || group.status === "paused";
	const terminal = group.status === "completed" || group.status === "stopped";
	const selection = useEngineGroupSelection(group.id);
	const [concurrencyDraft, setConcurrencyDraft] = useState(group.concurrency);
	useEffect(() => {
		setConcurrencyDraft(group.concurrency);
	}, [group.id, group.concurrency]);
	const nextConcurrency = Math.max(1, Math.min(Math.floor(concurrencyDraft), Math.max(counts.total, 1)));
	const occupiedMembers = counts.members.filter(
		(member) => member.status === "running" || member.status === "paused",
	);
	const queuedMembers = counts.members.filter((member) => member.status === "queued");
	const endedMembers = counts.members.filter(
		(member) => member.status === "completed" || member.status === "stopped",
	);

	const nameColumn: TableColumnsType<SentinelEngine>[number] = {
		title: t("任务"),
		key: "name",
		render: (_, engine) => (
			<Button
				type="link"
				size="small"
				className="engine-group-detail__name"
				onClick={(event) => {
					event.stopPropagation();
					onOpenBoard(engine.id);
				}}
			>
				{engine.name}
			</Button>
		),
	};
	const seqColumn: TableColumnsType<SentinelEngine>[number] = {
		title: t("序号"),
		key: "seq",
		width: 70,
		render: (_, engine) => engine.groupSeq ?? "—",
	};
	const occupiedColumns: TableColumnsType<SentinelEngine> = [
		engineGroupSelectionColumn(selection.selectedIds, selection.toggle),
		seqColumn,
		nameColumn,
		{
			title: t("状态"),
			key: "status",
			width: 120,
			render: (_, engine) =>
				engine.status === "running" ? (
					<Tag color="processing" variant="filled">
						{t("运行中")}
					</Tag>
				) : (
					<Tag color="orange" variant="filled">
						{t("已暂停")}
					</Tag>
				),
		},
		{
			title: t("占用说明"),
			key: "note",
			render: (_, engine) =>
				engine.pauseNote ? (
					<Text type="secondary">{engine.pauseNote}</Text>
				) : (
					<Text type="secondary">{t("占用名额")}</Text>
				),
		},
		{
			title: t("启动时间"),
			key: "startedAt",
			width: 170,
			render: (_, engine) => <Text type="secondary">{formatTime(engine.startedAt)}</Text>,
		},
	];
	const queuedColumns: TableColumnsType<SentinelEngine> = [
		engineGroupSelectionColumn(selection.selectedIds, selection.toggle),
		seqColumn,
		nameColumn,
		{
			title: t("状态"),
			key: "status",
			width: 120,
			render: () => (
				<Tag color="blue" variant="filled">
					{t("排队中")}
				</Tag>
			),
		},
		{
			title: t("说明"),
			key: "note",
			render: (_, engine) => {
				const ahead = counts.members.filter(
					(member) => member.status === "queued" && (member.groupSeq ?? 0) < (engine.groupSeq ?? 0),
				).length;
				return (
					<Text type="secondary">
						{group.status === "active" || group.status === "paused"
							? t("前面还有 {count} 个排队任务，达到空位后自动启动", { count: ahead })
							: t("排队中")}
					</Text>
				);
			},
		},
	];
	const endedColumns: TableColumnsType<SentinelEngine> = [
		seqColumn,
		nameColumn,
		{
			title: t("结果"),
			key: "status",
			width: 120,
			render: (_, engine) =>
				engine.status === "completed" ? (
					<Tag color="green" variant="filled">
						{t("已完成")}
					</Tag>
				) : (
					<Tag variant="filled">{t("已终止")}</Tag>
				),
		},
		{
			title: t("说明"),
			key: "note",
			render: (_, engine) => <Text type="secondary">{engine.pauseNote ?? "—"}</Text>,
		},
		{
			title: t("结束时间"),
			key: "endedAt",
			width: 170,
			render: (_, engine) => <Text type="secondary">{formatTime(engine.endedAt)}</Text>,
		},
	];
	const pagination = {
		pageSize: 20,
		showSizeChanger: false,
		hideOnSinglePage: true,
		size: "small" as const,
	};
	const rowClick = (engine: SentinelEngine) => ({
		onClick: () => onOpenBoard(engine.id),
		style: { cursor: "pointer" },
	});

	return (
		<Page
			className="engine-group-detail"
			title={
				<Space size={8} wrap>
					<Button size="small" onClick={onBack}>
						{t("← 返回")}
					</Button>
					{group.name}
					<Tag color={group.kind === "team" ? "cyan" : "purple"}>
						{group.kind === "team" ? t("蜂群") : t("工程")}
					</Tag>
					<Tag color={engineGroupStatusColor(group, engines)} variant="filled">
						{engineGroupStatusLabel(group, engines)}
					</Tag>
				</Space>
			}
			description={`${group.projectName}${t(" · 创建于 {time}", {
				time: new Date(group.createdAt).toLocaleString("zh-CN", { hour12: false }),
			})}${t(" · 并发上限 {concurrency} · 共 {count} 个任务", {
				concurrency: group.concurrency,
				count: counts.total,
			})}`}
			extra={
				<Space size={6} wrap>
					<InputNumber
						size="small"
						min={1}
						max={Math.max(counts.total, 1)}
						value={nextConcurrency}
						disabled={!dispatchable || counts.total === 0}
						aria-label={t("任务并发上限")}
						style={{ width: 88 }}
						onChange={(value) => setConcurrencyDraft(value ?? 1)}
					/>
					<Button
						size="small"
						disabled={!dispatchable || nextConcurrency === group.concurrency}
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
					{pending ? (
						<Button
							size="small"
							type="primary"
							onClick={() => onSend({ type: "engine_group_resume", id: group.id })}
						>
							{t("启动任务组")}
						</Button>
					) : null}
					{group.status === "active" ? (
						<Button size="small" onClick={() => onSend({ type: "engine_group_pause", id: group.id })}>
							{t("暂停调度")}
						</Button>
					) : null}
					{group.status === "paused" && !pending ? (
						<Button
							size="small"
							type="primary"
							onClick={() => onSend({ type: "engine_group_resume", id: group.id })}
						>
							{t("继续调度")}
						</Button>
					) : null}
					{dispatchable ? (
						<Popconfirm
							title={t("终止任务组")}
							description={t("终止后正在运行的任务会停止，排队任务不再启动，且不能恢复。确定？")}
							okText={t("终止")}
							okButtonProps={{ danger: true }}
							cancelText={t("返回")}
							onConfirm={() => onSend({ type: "engine_group_stop", id: group.id })}
						>
							<Button size="small" danger>
								{t("终止任务组")}
							</Button>
						</Popconfirm>
					) : null}
					{terminal ? (
						<Popconfirm
							title={t("删除任务组")}
							description={t("删除任务组「{name}」及其 {count} 个任务？协作记录将一并删除。", {
								name: group.name,
								count: counts.total,
							})}
							okText={t("删除")}
							okButtonProps={{ danger: true }}
							cancelText={t("返回")}
							onConfirm={() => {
								onSend({ type: "engine_group_delete", id: group.id });
								onBack();
							}}
						>
							<Button size="small" danger>
								{t("删除任务组")}
							</Button>
						</Popconfirm>
					) : null}
				</Space>
			}
		>
			<div className="engine-group-detail__body">
				{group.pauseNote ? <Alert type="warning" showIcon title={group.pauseNote} /> : null}
				{counts.occupied > group.concurrency ? (
					<Alert
						type="warning"
						showIcon
						title={t(
							"当前占用的名额（运行中 + 已暂停）为 {occupied} 个，超过并发上限 {concurrency} 个；不会启动新的排队任务，直到占用降到上限以下。",
							{ occupied: counts.occupied, concurrency: group.concurrency },
						)}
					/>
				) : null}
				{group.status === "stopped" ? (
					<Alert type="info" showIcon title={t("任务组已终止，不能再启动；删除任务组会一并删除其全部任务。")} />
				) : null}
				{group.status === "completed" ? (
					<Alert type="success" showIcon title={t("任务组已结束，全部任务均已结束。")} />
				) : null}
				<div className="engine-group-detail__metrics">
					<Text type="secondary">
						{t("运行中")} <Text strong>{counts.running}</Text>
					</Text>
					<Text type="secondary">
						{t("已暂停（占名额）")} <Text strong>{counts.paused}</Text>
					</Text>
					<Text type="secondary">
						{t("占用名额")}{" "}
						<Text strong>
							{counts.occupied} / {group.concurrency}
						</Text>
					</Text>
					<Text type="secondary">
						{t("排队中")} <Text strong>{counts.queued}</Text>
					</Text>
					<Text type="secondary">
						{t("已完成")} <Text strong>{counts.completed}</Text>
					</Text>
					<Text type="secondary">
						{t("已终止")} <Text strong>{counts.stopped}</Text>
					</Text>
				</div>
				<Progress percent={counts.percent} size="small" />
				<EngineGroupBatchBar
					group={group}
					engines={engines}
					selectedIds={selection.selectedIds}
					onSend={onSend}
				/>
				<Card
					size="small"
					title={t("正在运行（占名额）· {count}", { count: occupiedMembers.length })}
					className="engine-group-detail__section"
				>
					<Table<SentinelEngine>
						rowKey="id"
						size="small"
						columns={occupiedColumns}
						dataSource={occupiedMembers}
						pagination={pagination}
						scroll={{ x: 760 }}
						onRow={rowClick}
						locale={{
							emptyText:
								group.status === "active" || group.status === "paused"
									? t("当前没有占用名额的任务。")
									: t("没有运行中的任务。"),
						}}
					/>
				</Card>
				<Card
					size="small"
					title={t("排队中 · {count}", { count: queuedMembers.length })}
					className="engine-group-detail__section"
				>
					<Table<SentinelEngine>
						rowKey="id"
						size="small"
						columns={queuedColumns}
						dataSource={queuedMembers}
						pagination={pagination}
						scroll={{ x: 760 }}
						onRow={rowClick}
						locale={{ emptyText: t("队列为空。") }}
					/>
				</Card>
				<Card
					size="small"
					title={t("已结束 · {count}", { count: endedMembers.length })}
					className="engine-group-detail__section"
				>
					<Table<SentinelEngine>
						rowKey="id"
						size="small"
						columns={endedColumns}
						dataSource={endedMembers}
						pagination={pagination}
						scroll={{ x: 720 }}
						onRow={rowClick}
						locale={{ emptyText: t("还没有结束的任务。") }}
					/>
				</Card>
			</div>
		</Page>
	);
}
