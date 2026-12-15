import { Descriptions, Divider, Drawer, Empty, Space, Tag, Typography } from "antd";
import { t } from "../i18n.ts";
import {
	artifactKindMeta,
	artifactStatusLabel,
	assignmentKindLabel,
	assignmentStatusLabel,
	objectKindLabel,
	reviewVerdictLabel,
} from "../swarm-labels.ts";
import type {
	SentinelSwarmArtifact,
	SentinelSwarmAssignment,
	SentinelSwarmObject,
	SentinelSwarmReview,
} from "../types.ts";

const { Text } = Typography;

export interface SwarmArtifactDrawerProps {
	open: boolean;
	assignment: SentinelSwarmAssignment | null;
	objects?: readonly SentinelSwarmObject[];
	artifacts: readonly SentinelSwarmArtifact[];
	reviews: readonly SentinelSwarmReview[];
	onClose(): void;
}

const VERDICT_COLOR: Record<SentinelSwarmReview["verdict"], string> = {
	approved: "success",
	rework_required: "error",
	insufficient_evidence: "warning",
};

export function SwarmArtifactDrawer({ open, assignment, objects = [], artifacts, reviews, onClose }: SwarmArtifactDrawerProps) {
	return (
		<Drawer
			open={open}
			onClose={onClose}
			width={680}
			title={assignment ? t("分工与成果复核 · {title}", { title: assignment.title }) : t("成果与复核")}
			destroyOnClose
		>
			{assignment ? (
				<SwarmArtifactDetails assignment={assignment} objects={objects} artifacts={artifacts} reviews={reviews} />
			) : (
				<Empty description={t("请选择一项分工")} />
			)}
		</Drawer>
	);
}

interface SwarmArtifactDetailsProps {
	assignment: SentinelSwarmAssignment;
	objects?: readonly SentinelSwarmObject[];
	artifacts: readonly SentinelSwarmArtifact[];
	reviews: readonly SentinelSwarmReview[];
}

/** What the drawer shows for one assignment. Exported for its test: the drawer itself opens through a portal. */
export function SwarmArtifactDetails({ assignment, objects = [], artifacts, reviews }: SwarmArtifactDetailsProps) {
	const itemArtifacts = [...artifacts]
		.filter((item) => item.assignmentId === assignment.id)
		.sort((left, right) => right.version - left.version);
	const object = assignment.objectId ? objects.find((item) => item.id === assignment.objectId) : undefined;
	const source = assignment.sourceArtifactId
		? `${t("成果")} ${assignment.sourceArtifactId}`
		: assignment.sourceReviewId
			? `${t("复核")} ${assignment.sourceReviewId}`
			: t("无");

	return (
		<Space orientation="vertical" size={16} style={{ width: "100%" }}>
			<Descriptions size="small" column={2} bordered>
				<Descriptions.Item label={t("分工 ID")}>{assignment.id}</Descriptions.Item>
				<Descriptions.Item label={t("状态")}>
					<Tag
						color={
							assignment.status === "approved"
								? "success"
								: assignment.status === "rework_required"
									? "error"
									: "processing"
						}
					>
						{assignmentStatusLabel(assignment.status)}
					</Tag>
				</Descriptions.Item>
				<Descriptions.Item label={t("负责执行者")}>@{assignment.ownerName}</Descriptions.Item>
				<Descriptions.Item label={t("独立验证者")}>
					{assignment.verifierName ? `@${assignment.verifierName}` : t("待指派")}
				</Descriptions.Item>
				<Descriptions.Item label={t("目标")}>{assignment.target ?? t("全局")}</Descriptions.Item>
				<Descriptions.Item label={t("独立复核")}>
					{assignment.requiresReview ? t("必需") : t("免复核")}
				</Descriptions.Item>
				<Descriptions.Item label={t("对象")}>
					{object ? `${object.label}（${objectKindLabel(object.kind)}）` : t("全局")}
				</Descriptions.Item>
				<Descriptions.Item label={t("事项类型")}>{assignmentKindLabel(assignment.kind)}</Descriptions.Item>
				<Descriptions.Item label={t("派生来源")}>{source}</Descriptions.Item>
			</Descriptions>

			<div>
				<Text strong>{t("公开分工说明")}</Text>
				<div className="swarm-drawer__box">{assignment.objective}</div>
			</div>

			{assignment.scopeRules && (
				<div>
					<Text strong>{t("范围与禁止操作")}</Text>
					<div className="swarm-drawer__box">{assignment.scopeRules}</div>
				</div>
			)}

			{assignment.criteria.length > 0 && (
				<div>
					<Text strong>{t("验收要求")}</Text>
					<ul style={{ margin: "6px 0 0 18px", padding: 0 }}>
						{assignment.criteria.map((criterion, index) => (
							<li key={index}>{criterion}</li>
						))}
					</ul>
				</div>
			)}

			<Divider style={{ margin: "4px 0" }} />

			<div>
				<Text strong>{t("候选成果版本（{count}）", { count: itemArtifacts.length })}</Text>
				{itemArtifacts.length === 0 ? (
					<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("尚未提交候选成果")} />
				) : (
					<Space orientation="vertical" size={12} style={{ width: "100%", marginTop: 8 }}>
						{itemArtifacts.map((artifact) => {
							// A review belongs to the one version it was given on, never to the versions after it.
							const versionReviews = reviews.filter((review) => review.artifactId === artifact.id);
							return (
								<div key={artifact.id} className="swarm-artifact-card">
									<Space size={8} wrap>
										<Tag color="blue">v{artifact.version}</Tag>
										<Tag bordered={false} color={artifactKindMeta(artifact.kind).color}>
											{t(artifactKindMeta(artifact.kind).label)}
										</Tag>
										<Text strong>@{artifact.authorName}</Text>
										<Tag
											color={
												artifact.status === "approved"
													? "success"
													: artifact.status === "superseded"
														? "default"
														: artifact.status === "submitted"
															? "processing"
															: "error"
											}
										>
											{artifactStatusLabel(artifact.status)}
										</Tag>
										<Text type="secondary" style={{ fontSize: 12 }}>
											{new Date(artifact.createdAt).toLocaleString()}
										</Text>
									</Space>
									<div style={{ marginTop: 6 }}>
										<Text strong>{t("摘要：")}</Text>
										<Text>{artifact.summary}</Text>
									</div>
									<div className="swarm-drawer__box" style={{ marginTop: 6 }}>
										{artifact.conclusion}
									</div>
									{artifact.evidenceRefs.length > 0 && (
										<Space size={4} wrap style={{ marginTop: 6 }}>
											{artifact.evidenceRefs.map((ref, index) => (
												<Tag key={index} style={{ fontFamily: "monospace", fontSize: 12 }}>
													[{ref.kind}] {ref.label ? `${ref.label}: ` : ""}
													{ref.ref}
												</Tag>
											))}
										</Space>
									)}

									<div className="swarm-artifact-card__reviews">
										<Text strong style={{ fontSize: 12 }}>
											{t("绑定本版本（v{version}）的独立复核：", { version: artifact.version })}
										</Text>
										{versionReviews.length === 0 ? (
											<Text type="secondary" style={{ fontSize: 12, display: "block" }}>
												{t("暂无复核记录")}
											</Text>
										) : (
											versionReviews.map((review) => (
												<div key={review.id} className="swarm-review-item">
													<Space size={6}>
														<Tag color={VERDICT_COLOR[review.verdict]}>{reviewVerdictLabel(review.verdict)}</Tag>
														<Text strong>@{review.verifierName}</Text>
														<Text type="secondary" style={{ fontSize: 12 }}>
															{new Date(review.createdAt).toLocaleString()}
														</Text>
													</Space>
													<div style={{ marginTop: 4 }}>{review.summary}</div>
													{review.issues.length > 0 && (
														<ul style={{ margin: "4px 0 0 18px", padding: 0 }}>
															{review.issues.map((issue, index) => (
																<li key={index}>{issue}</li>
															))}
														</ul>
													)}
												</div>
											))
										)}
									</div>
								</div>
							);
						})}
					</Space>
				)}
			</div>
		</Space>
	);
}
