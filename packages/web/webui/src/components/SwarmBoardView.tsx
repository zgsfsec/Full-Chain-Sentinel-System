import { Empty, Input, Select, Space, Switch, Tag, Typography } from "antd";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { t } from "../i18n.ts";
import {
	artifactKindMeta,
	artifactStatusLabel,
	artifactTone,
	assignmentKindLabel,
	assignmentStatusLabel,
	assignmentTone,
	KIND_META,
	postAuthor,
	postClock,
	ROLE_META,
	reviewVerdictLabel,
	verdictTone,
} from "../swarm-labels.ts";
import type {
	SentinelSwarmArtifact,
	SentinelSwarmAssignment,
	SentinelSwarmObject,
	SentinelSwarmPost,
	SentinelSwarmReview,
} from "../types.ts";
import { SwarmMarkdown } from "./SwarmMarkdown.tsx";

const { Text } = Typography;

const ROLE_FILTERS = [
	{ value: "all", label: "全部角色" },
	{ value: "coordinator", label: "协调者" },
	{ value: "executor", label: "执行者" },
	{ value: "verifier", label: "验证者" },
	{ value: "operator", label: "操作员" },
	{ value: "system", label: "系统" },
];

const KIND_FILTERS = [
	{ value: "all", label: "全部类型" },
	{ value: "brief", label: "成员说明" },
	{ value: "assignment", label: "公开分工" },
	{ value: "artifact", label: "候选成果" },
	{ value: "review", label: "独立复核" },
	{ value: "message", label: "协作消息" },
	{ value: "steering", label: "操作员要求" },
	{ value: "system", label: "系统通知" },
];

const NO_OBJECTS: readonly SentinelSwarmObject[] = [];

export interface SwarmBoardViewProps {
	posts: readonly SentinelSwarmPost[];
	objects?: readonly SentinelSwarmObject[];
	assignments: readonly SentinelSwarmAssignment[];
	artifacts: readonly SentinelSwarmArtifact[];
	reviews: readonly SentinelSwarmReview[];
	/** Whether the feed's tab is the one shown. */
	active?: boolean;
	highlightSeq?: number | null;
	onOpenAssignment(assignmentId: string, artifactId?: string | null): void;
}

/** The board as one chronological feed: every post in order, formatted. */
export const SwarmBoardView = memo(function SwarmBoardView({
	posts,
	objects = NO_OBJECTS,
	assignments,
	artifacts,
	reviews,
	active = true,
	highlightSeq,
	onOpenAssignment,
}: SwarmBoardViewProps) {
	const [search, setSearch] = useState("");
	const [roleFilter, setRoleFilter] = useState("all");
	const [kindFilter, setKindFilter] = useState("all");
	const [followLatest, setFollowLatest] = useState(true);
	const [lastReadSeq, setLastReadSeq] = useState<number>(() => posts.at(-1)?.seq ?? 0);
	const listRef = useRef<HTMLDivElement | null>(null);

	const assignmentById = useMemo(() => new Map(assignments.map((item) => [item.id, item])), [assignments]);
	const artifactById = useMemo(() => new Map(artifacts.map((item) => [item.id, item])), [artifacts]);
	const reviewById = useMemo(() => new Map(reviews.map((item) => [item.id, item])), [reviews]);
	const objectById = useMemo(() => new Map(objects.map((item) => [item.id, item])), [objects]);

	const filtered = useMemo(() => {
		const keyword = search.trim().toLowerCase();
		return posts.filter((post) => {
			if (roleFilter !== "all" && post.authorRole !== roleFilter) return false;
			if (kindFilter !== "all" && post.kind !== kindFilter) return false;
			if (!keyword) return true;
			const haystack = [
				`#${post.seq}`,
				post.authorName,
				post.body,
				...post.mentions.map((item) => item.raw),
				...post.evidenceRefs.map((item) => `${item.label ?? ""} ${item.ref}`),
			]
				.join(" ")
				.toLowerCase();
			return haystack.includes(keyword);
		});
	}, [posts, roleFilter, kindFilter, search]);

	// The list scrolls on its own; the page around it does not move. It stands at
	// its end while following, also when its tab is first shown (a hidden list
	// has no height to scroll).
	useEffect(() => {
		const list = listRef.current;
		if (!active || !followLatest || !list) return;
		const latest = posts.at(-1)?.seq ?? 0;
		if (latest > lastReadSeq) setLastReadSeq(latest);
		list.scrollTop = list.scrollHeight;
	}, [active, posts.length, filtered.length, followLatest, lastReadSeq]);

	// antd shows a tab's pane in a later commit than the one that marks the tab
	// active, so the effect above runs while the list is still `display: none`
	// and has no height to scroll. The list is laid out afterwards: that is when
	// it moves to its end.
	useEffect(() => {
		const list = listRef.current;
		if (!list) return;
		const observer = new ResizeObserver(() => {
			if (followLatest && list.clientHeight > 0) list.scrollTop = list.scrollHeight;
		});
		observer.observe(list);
		return () => observer.disconnect();
	}, [followLatest]);

	useEffect(() => {
		if (!highlightSeq) return;
		// A jump is a navigation: nothing may hide the post it lands on.
		setSearch("");
		setRoleFilter("all");
		setKindFilter("all");
	}, [highlightSeq]);

	useEffect(() => {
		if (!highlightSeq || !listRef.current) return;
		const list = listRef.current;
		const node = list.querySelector<HTMLElement>(`[data-seq="${highlightSeq}"]`);
		if (!node) return;
		list.scrollTo({ top: node.offsetTop - list.clientHeight / 2 + node.offsetHeight / 2, behavior: "smooth" });
	}, [highlightSeq, filtered.length]);

	const unreadCount = useMemo(() => posts.filter((post) => post.seq > lastReadSeq).length, [posts, lastReadSeq]);

	return (
		<div className="swarm-board">
			<div className="swarm-board__toolbar">
				<Space wrap size={8}>
					<Input.Search
						allowClear
						size="small"
						placeholder={t("搜索消息、@提及、证据路径...")}
						value={search}
						onChange={(event) => setSearch(event.target.value)}
						style={{ width: 240 }}
					/>
					<Select size="small" value={roleFilter} onChange={setRoleFilter} style={{ width: 120 }} options={ROLE_FILTERS.map((item) => ({ value: item.value, label: t(item.label) }))} />
					<Select size="small" value={kindFilter} onChange={setKindFilter} style={{ width: 130 }} options={KIND_FILTERS.map((item) => ({ value: item.value, label: t(item.label) }))} />
				</Space>
				<Space size={10}>
					{unreadCount > 0 && (
						<Tag
							color="processing"
							style={{ cursor: "pointer" }}
							onClick={() => {
								setLastReadSeq(posts.at(-1)?.seq ?? 0);
								setFollowLatest(true);
							}}
						>
							{t("{count} 条未读 · 标为已读", { count: unreadCount })}
						</Tag>
					)}
					<Text type="secondary" style={{ fontSize: 12 }}>
						{t("跟随最新")}
					</Text>
					<Switch size="small" checked={followLatest} onChange={setFollowLatest} />
				</Space>
			</div>

			{filtered.length === 0 ? (
				<div className="swarm-board__empty">
					<Empty description={posts.length === 0 ? t("黑板暂无消息，等待协调者组建团队与分工") : t("没有匹配的黑板消息")} />
				</div>
			) : (
				<div className="swarm-board__list" ref={listRef}>
					{filtered.map((post, index) => {
						const roleMeta = ROLE_META[post.authorRole];
						const kindMeta = KIND_META[post.kind];
						const prev = index > 0 ? filtered[index - 1] : null;
						const showUnreadDivider = !followLatest && post.seq > lastReadSeq && (!prev || prev.seq <= lastReadSeq);
						const assignment = post.assignmentId ? assignmentById.get(post.assignmentId) : undefined;
						const artifact = post.artifactId ? artifactById.get(post.artifactId) : undefined;
						const review = post.reviewId ? reviewById.get(post.reviewId) : undefined;
						const object = assignment?.objectId ? objectById.get(assignment.objectId) : undefined;
						const highlighted = highlightSeq === post.seq;

						return (
							<div key={post.id}>
								{showUnreadDivider && (
									<div className="swarm-board__unread-divider">
										<span>{t("以下为未读消息")}</span>
									</div>
								)}
								<article
									id={`swarm-post-${post.seq}`}
									data-seq={post.seq}
									className={`swarm-post role-${post.authorRole}${highlighted ? " swarm-post--highlighted" : ""}`}
								>
									<header className="swarm-post__header">
										<span className="swarm-post__who">
											<span className="swarm-post__avatar" aria-hidden="true">
												{post.authorName.slice(0, 1).toUpperCase()}
											</span>
											<Text strong>{postAuthor(post)}</Text>
											{post.authorMemberId && <span className="swarm-post__role">{t(roleMeta.label)}</span>}
											<Tag bordered={false} color={kindMeta.color}>
												{t(kindMeta.label)}
											</Tag>
											<span className="swarm-post__seq">#{post.seq}</span>
										</span>
										<Text type="secondary" className="swarm-post__time">
											{postClock(post.createdAt)}
										</Text>
									</header>

									<div className="swarm-post__body">
										<SwarmMarkdown text={post.body} />
									</div>

									{(post.mentions.length > 0 || post.evidenceRefs.length > 0) && (
										<div className="swarm-post__meta">
											{post.mentions.map((mention) => (
												<Tag key={`${post.id}-${mention.raw}`} bordered={false} color="processing">
													{mention.raw}
												</Tag>
											))}
											{post.evidenceRefs.map((ref, refIndex) => (
												<Tag key={`${post.id}-ref-${refIndex}`} className="swarm-post__evidence">
													[{ref.kind}] {ref.label ? `${ref.label}: ` : ""}
													{ref.ref}
												</Tag>
											))}
										</div>
									)}

									{(assignment || artifact || review) && (
										<div className="swarm-post__linked">
											<Space size={8} wrap>
												{assignment && (
													<button
														type="button"
														className="swarm-link-btn"
														onClick={() => onOpenAssignment(assignment.id, artifact?.id ?? null)}
													>
														{t("查看分工「{title}」({status})", {
															title: assignment.title,
															status: assignmentStatusLabel(assignment.status),
														})}
													</button>
												)}
												{object && (
													<Tag bordered={false}>
														{t("对象")}：{object.label}
													</Tag>
												)}
												{assignment && assignment.kind !== "general" && (
													<Tag bordered={false}>{assignmentKindLabel(assignment.kind)}</Tag>
												)}
												{artifact && (
													<>
														<Tag bordered={false} color={artifactKindMeta(artifact.kind).color}>
															{t(artifactKindMeta(artifact.kind).label)}
														</Tag>
														<Tag bordered={false} color={artifactTone(artifact.status)}>
															{t("成果 v{version} · {status}", {
																version: artifact.version,
																status: artifactStatusLabel(artifact.status),
															})}
														</Tag>
													</>
												)}
												{review && (
													<Tag bordered={false} color={verdictTone(review.verdict)}>
														{t("复核结论：{verdict}", { verdict: reviewVerdictLabel(review.verdict) })}
													</Tag>
												)}
												{assignment && assignment.status !== "cancelled" && (
													<Tag bordered={false} color={assignmentTone(assignment.status)}>
														{assignmentStatusLabel(assignment.status)}
													</Tag>
												)}
											</Space>
										</div>
									)}
								</article>
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}, sameSwarmBoardViewProps);

function sameSwarmBoardViewProps(previous: SwarmBoardViewProps, next: SwarmBoardViewProps): boolean {
	if (previous.active === false && next.active === false) return true;
	return (
		previous.active === next.active &&
		previous.posts === next.posts &&
		previous.objects === next.objects &&
		previous.assignments === next.assignments &&
		previous.artifacts === next.artifacts &&
		previous.reviews === next.reviews &&
		previous.highlightSeq === next.highlightSeq &&
		previous.onOpenAssignment === next.onOpenAssignment
	);
}
