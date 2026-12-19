import { Button, Empty, Table, Tag, Tooltip, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";
import { memo, useMemo } from "react";
import { t } from "../i18n.ts";
import {
	assignmentStatusLabel,
	assignmentTone,
	KIND_META,
	memberStateMeta,
	postClock,
	postHeadline,
	ROLE_META,
} from "../swarm-labels.ts";
import type {
	SentinelSwarmArtifact,
	SentinelSwarmAssignment,
	SentinelSwarmMember,
	SentinelSwarmPost,
	SentinelSwarmReview,
} from "../types.ts";

const { Text } = Typography;

export interface SwarmMembersViewProps {
	/** Whether the members tab is the one shown. A hidden table holds its last render. */
	active?: boolean;
	members: readonly SentinelSwarmMember[];
	assignments: readonly SentinelSwarmAssignment[];
	artifacts: readonly SentinelSwarmArtifact[];
	reviews: readonly SentinelSwarmReview[];
	posts: readonly SentinelSwarmPost[];
	onInspectEvents(member: SentinelSwarmMember): void;
	/** Opens the read-only local-board drawer for an executor member. */
	onOpenLocalBoard(member: SentinelSwarmMember): void;
	onOpenSession(member: SentinelSwarmMember): void;
	onOpenAssignment(assignmentId: string): void;
	onJumpToPost(seq: number): void;
	/** Opens the conversation with the coordinator: the one place the operator writes to it. */
	onTalkToCoordinator(): void;
}

export const SwarmMembersView = memo(function SwarmMembersView({
	active = true,
	members,
	assignments,
	artifacts,
	reviews,
	posts,
	onInspectEvents,
	onOpenLocalBoard,
	onOpenSession,
	onOpenAssignment,
	onJumpToPost,
	onTalkToCoordinator,
}: SwarmMembersViewProps) {
	const entities = useMemo(() => ({ assignments, artifacts, reviews }), [assignments, artifacts, reviews]);
	const lastPostOf = useMemo(() => {
		// The last post each member wrote: the board's own sequence numbers decide.
		const last = new Map<string, SentinelSwarmPost>();
		for (const post of posts) {
			if (!post.authorMemberId) continue;
			const current = last.get(post.authorMemberId);
			if (!current || current.seq < post.seq) last.set(post.authorMemberId, post);
		}
		return last;
	}, [posts]);

	const columns: ColumnsType<SentinelSwarmMember> = [
		{
			title: t("成员"),
			key: "name",
			width: 200,
			render: (_, member) => (
				<div className={`swarm-members__who role-${member.role}`}>
					<span className="swarm-members__avatar" aria-hidden="true">
						{member.name.slice(0, 1).toUpperCase()}
					</span>
					<Tooltip title={`${t(ROLE_META[member.role].label)}${member.presetName ? ` · ${t("预设：{name}", { name: member.presetName })}` : ""}`}>
						<span className="swarm-members__names">
							<Text strong>@{member.name}</Text>
							<Text type="secondary" className="swarm-members__sub">
								{t(ROLE_META[member.role].label)}
								{member.groupName ? ` · ${t("分组 @{name}", { name: member.groupName })}` : ""}
								{member.presetName ? ` · ${t("预设：{name}", { name: member.presetName })}` : ""}
							</Text>
						</span>
					</Tooltip>
				</div>
			),
		},
		{
			title: t("状态"),
			key: "status",
			width: 200,
			render: (_, member) => {
				const state = memberStateMeta(member);
				return (
					<div className="swarm-members__state">
						<span className="swarm-members__tags">
							<Tag bordered={false} color={state.status.color}>
								{state.status.label}
							</Tag>
							{state.reason && (
								<Tooltip title={member.stateDetail ?? undefined}>
									<Tag bordered={false} color={state.reason.color}>
										{state.reason.label}
									</Tag>
								</Tooltip>
							)}
						</span>
						{member.stateDetail && (
							<Text type="secondary" ellipsis={{ tooltip: member.stateDetail }} className="swarm-members__sub" style={{ maxWidth: 180 }}>
								{member.stateDetail}
							</Text>
						)}
					</div>
				);
			},
		},
		{
			title: t("当前分工"),
			key: "assignments",
			render: (_, member) => {
				const mine = assignments.filter(
					(item) => (item.ownerMemberId === member.id || item.verifierMemberId === member.id) && item.status !== "cancelled",
				);
				if (mine.length === 0) return <Text type="secondary">{t("暂无")}</Text>;
				return (
					<span className="swarm-members__tags">
						{mine.map((item) => {
							const owned = item.ownerMemberId === member.id;
							return (
								<Tag
									key={item.id}
									bordered={false}
									color={owned ? assignmentTone(item.status) : "purple"}
									className="is-clickable"
									onClick={() => onOpenAssignment(item.id)}
								>
									{owned ? "" : `${t("验证")} · `}
									{item.title} ({assignmentStatusLabel(item.status)})
								</Tag>
							);
						})}
					</span>
				);
			},
		},
		{
			title: t("最近发言"),
			key: "lastPost",
			width: 250,
			render: (_, member) => {
				const post = lastPostOf.get(member.id);
				if (!post) return <Text type="secondary">{t("暂无发言")}</Text>;
				return (
					<button type="button" className="swarm-members__last" onClick={() => onJumpToPost(post.seq)}>
						<span className={`swarm-members__kind role-${post.authorRole}`}>{t(KIND_META[post.kind].label)}</span>
						<span className="swarm-members__headline">{postHeadline(post, entities)}</span>
						<span className="swarm-members__stamp">#{post.seq} · {postClock(post.createdAt)}</span>
					</button>
				);
			},
		},
		{
			title: t("统计"),
			key: "stats",
			width: 110,
			render: (_, member) => (
				<span className="swarm-members__stats">
					<Text className="swarm-members__sub">{t("漏洞：{count}", { count: member.vulns })}</Text>
					<Text type="secondary" className="swarm-members__sub">
						{t("Token：{count}", { count: member.usage ? member.usage.total.toLocaleString() : "—" })}
					</Text>
				</span>
			),
		},
		{
			title: t("操作"),
			key: "actions",
			width: 200,
			render: (_, member) => (
				<span className="swarm-members__tags">
					<Button size="small" onClick={() => onInspectEvents(member)}>
						{t("执行记录")}
					</Button>
					{member.role === "executor" && (
						<Button size="small" onClick={() => onOpenLocalBoard(member)}>
							{t("小黑板")}
						</Button>
					)}
					{member.role === "coordinator" && (
						<Button size="small" type="link" onClick={onTalkToCoordinator}>
							{t("发消息")}
						</Button>
					)}
					{member.role !== "coordinator" && member.sessionId && (
						<Button size="small" type="link" onClick={() => onOpenSession(member)}>
							{t("在对话中查看")}
						</Button>
					)}
				</span>
			),
		},
	];

	if (members.length === 0) {
		return (
			<div className="swarm-members swarm-members--empty">
				<Empty description={t("暂无团队成员")} />
			</div>
		);
	}

	return (
		<div className="swarm-members">
			{/* Fixed layout: the columns keep their widths and the long ones cut with an ellipsis, instead of pushing the table wider than the tab. */}
			<Table<SentinelSwarmMember>
				rowKey="id"
				size="small"
				pagination={false}
				tableLayout="fixed"
				columns={columns}
				dataSource={[...members]}
				scroll={{ x: 920 }}
			/>
		</div>
	);
}, sameSwarmMembersViewProps);

function sameSwarmMembersViewProps(previous: SwarmMembersViewProps, next: SwarmMembersViewProps): boolean {
	if (previous.active === false && next.active === false) return true;
	return (
		previous.active === next.active &&
		previous.members === next.members &&
		previous.assignments === next.assignments &&
		previous.artifacts === next.artifacts &&
		previous.reviews === next.reviews &&
		previous.posts === next.posts &&
		previous.onInspectEvents === next.onInspectEvents &&
		previous.onOpenLocalBoard === next.onOpenLocalBoard &&
		previous.onOpenSession === next.onOpenSession &&
		previous.onOpenAssignment === next.onOpenAssignment &&
		previous.onJumpToPost === next.onJumpToPost &&
		previous.onTalkToCoordinator === next.onTalkToCoordinator
	);
}
