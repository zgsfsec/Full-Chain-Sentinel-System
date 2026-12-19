import { Drawer, Empty, Segmented, Space, Spin, Tag, Typography } from "antd";
import { useState } from "react";
import { t } from "../i18n.ts";
import { assignmentStatusLabel, assignmentTone } from "../swarm-labels.ts";
import type {
	SentinelSwarmAssignment,
	SentinelSwarmLocalBoard,
	SentinelSwarmLocalBoardItem,
	SentinelSwarmLocalBoardItemKind,
	SentinelSwarmMember,
} from "../types.ts";

const { Text } = Typography;

const ITEM_KINDS: readonly SentinelSwarmLocalBoardItemKind[] = ["fact", "intent", "dead_end", "hint"];

const ITEM_KIND_META: Record<SentinelSwarmLocalBoardItemKind, { label: string; color: string }> = {
	fact: { label: "事实", color: "green" },
	intent: { label: "待探索意图", color: "blue" },
	dead_end: { label: "死路", color: "red" },
	hint: { label: "线索", color: "gold" },
};

const ACTIVE_ASSIGNMENT_STATUSES = new Set(["assigned", "in_progress", "rework_required", "insufficient_evidence"]);

function itemsFor(board: SentinelSwarmLocalBoard, kind: SentinelSwarmLocalBoardItemKind): SentinelSwarmLocalBoardItem[] {
	if (kind === "fact") return board.facts;
	if (kind === "intent") return board.intents;
	if (kind === "dead_end") return board.deadEnds;
	return board.hints;
}

export interface SwarmLocalBoardDrawerProps {
	open: boolean;
	member: SentinelSwarmMember | null;
	assignments: readonly SentinelSwarmAssignment[];
	/** `undefined` while the read-only request is in flight; otherwise one board per assignment. */
	boards: readonly SentinelSwarmLocalBoard[] | undefined;
	onClose(): void;
}

/**
 * Read-only view of one executor's private local boards. The board itself stays
 * writable only by the assignment owner; this drawer is for the operator.
 */
export function SwarmLocalBoardDrawer({ open, member, assignments, boards, onClose }: SwarmLocalBoardDrawerProps) {
	return (
		<Drawer
			open={open}
			onClose={onClose}
			width={680}
			destroyOnClose
			title={member ? t("执行者私有小黑板 · @{name}", { name: member.name }) : t("执行者私有小黑板")}
		>
			{member ? (
				<SwarmLocalBoardDetails key={member.id} member={member} assignments={assignments} boards={boards} />
			) : (
				<Empty description={t("请选择一位执行者")} />
			)}
		</Drawer>
	);
}

export interface SwarmLocalBoardDetailsProps {
	member: SentinelSwarmMember;
	assignments: readonly SentinelSwarmAssignment[];
	boards: readonly SentinelSwarmLocalBoard[] | undefined;
}

/** The drawer body, exported for its server-rendered test. */
export function SwarmLocalBoardDetails({ member, assignments, boards }: SwarmLocalBoardDetailsProps) {
	const [pickedId, setPickedId] = useState<string | null>(null);
	if (member.role !== "executor") {
		return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("只有执行者拥有私有小黑板")} />;
	}
	if (boards === undefined) {
		return (
			<div className="swarm-local-board__loading">
				<Spin size="small" />
				<Text type="secondary">{t("正在读取私有小黑板…")}</Text>
			</div>
		);
	}
	if (boards.length === 0) {
		return (
			<Space orientation="vertical" size={10} style={{ width: "100%" }}>
				<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("该执行者尚未写入小黑板")} />
				<Text type="secondary">
					{t("执行者用 local_board 记录事实、待探索意图、死路和线索；写入后会显示在这里。")}
				</Text>
			</Space>
		);
	}

	const assignmentById = new Map(assignments.map((item) => [item.id, item]));
	const ordered = [...boards].sort((left, right) => {
		const leftSeq = assignmentById.get(left.assignmentId)?.seq ?? Number.MAX_SAFE_INTEGER;
		const rightSeq = assignmentById.get(right.assignmentId)?.seq ?? Number.MAX_SAFE_INTEGER;
		return leftSeq - rightSeq || left.assignmentId.localeCompare(right.assignmentId);
	});
	const latestFirst = [...ordered].sort((left, right) => right.updatedAt - left.updatedAt);
	const activeBoard = latestFirst.find((item) =>
		ACTIVE_ASSIGNMENT_STATUSES.has(assignmentById.get(item.assignmentId)?.status ?? ""),
	);
	const fallbackId = (activeBoard ?? latestFirst[0] ?? ordered[0]).assignmentId;
	const selectedId = pickedId && ordered.some((item) => item.assignmentId === pickedId) ? pickedId : fallbackId;
	const board = ordered.find((item) => item.assignmentId === selectedId) ?? ordered[0];
	const assignment = assignmentById.get(board.assignmentId);

	return (
		<Space orientation="vertical" size={14} style={{ width: "100%" }}>
			<Text type="secondary">{t("仅该分工负责人可读写；这里是操作员的只读视图。")}</Text>
			{ordered.length > 1 && (
				<Segmented
					block
					size="small"
					value={selectedId}
					onChange={(value) => setPickedId(String(value))}
					options={ordered.map((item) => {
						const itemAssignment = assignmentById.get(item.assignmentId);
						return { value: item.assignmentId, label: itemAssignment?.title ?? item.assignmentId };
					})}
				/>
			)}
			<div className="swarm-local-board__head">
				<Space size={8} wrap>
					<Text strong>{assignment?.title ?? board.assignmentId}</Text>
					{assignment && (
						<Tag bordered={false} color={assignmentTone(assignment.status)}>
							{assignmentStatusLabel(assignment.status)}
						</Tag>
					)}
					<Tag bordered={false}>rev {board.revision}</Tag>
					<Text type="secondary" className="swarm-local-board__stamp">
						{t("更新于 {time}", { time: new Date(board.updatedAt).toLocaleString() })}
					</Text>
				</Space>
				{board.goal && (
					<div className="swarm-local-board__goal">
						<Text type="secondary">{t("目标：")}</Text>
						{board.goal}
					</div>
				)}
				{board.origin && (
					<div className="swarm-local-board__origin">
						<Text type="secondary">{t("来源：")}</Text>
						{board.origin}
					</div>
				)}
			</div>
			{ITEM_KINDS.map((kind) => {
				const items = itemsFor(board, kind);
				const meta = ITEM_KIND_META[kind];
				return (
					<section key={kind} className="swarm-local-board__section">
						<Text strong>
							{t(meta.label)}（{items.length}）
						</Text>
						{items.length === 0 ? (
							<Text type="secondary" className="swarm-local-board__none">
								{t("暂无")}
							</Text>
						) : (
							<ul className="swarm-local-board__items">
								{items.map((item) => (
									<li key={`${kind}:${item.key}`}>
										<Tag bordered={false} color={meta.color} className="swarm-local-board__key">
											{item.key}
										</Tag>
										<span className="swarm-local-board__content">{item.content}</span>
										<Text type="secondary" className="swarm-local-board__stamp">
											{new Date(item.updatedAt).toLocaleString()}
										</Text>
									</li>
								))}
							</ul>
						)}
					</section>
				);
			})}
		</Space>
	);
}
