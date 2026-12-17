/**
 * The projects page.
 *
 * A project owns a work directory and the container that runs its tools, so
 * this is the console's root resource: creating, switching, stopping and
 * deleting them happens here, and every other page acts on the active one.
 *
 * Container and data are separate decisions: a container can be stopped or
 * thrown away while the project, its files and its records stay, and only the
 * data deletion takes those with it. The table is therefore about state, not
 * navigation: the primary button is always the action that applies to the
 * container's current state.
 */

import {
	ApartmentOutlined,
	DeleteOutlined,
	EditOutlined,
	EllipsisOutlined,
	GlobalOutlined,
	PlayCircleOutlined,
	PlusOutlined,
	ReloadOutlined,
	StopOutlined,
} from "@ant-design/icons";
import { ProTable } from "@ant-design/pro-components";
import type { ProColumns } from "@ant-design/pro-components";
import { Alert, App, Badge, Button, Dropdown, Form, Input, Modal, Radio, Space, Switch, Tag, Tooltip, Typography } from "antd";

import { useState } from "react";
import { getLanguage, t } from "../i18n.ts";
import { renameProject } from "../project-rename.ts";
import type { SentinelExecutorInfo, SentinelProjectInfo, SentinelProxyConfigView } from "../types.ts";
import { Page } from "../ui/Page.tsx";
import { deleteConfirmMatches, PROJECT_REMOVE_OPTIONS } from "./ProjectDeleteDialog.tsx";
import { NEW_EXECUTOR, ProjectExecutorField } from "./ProjectExecutorField.tsx";
import { ProjectProxyDialog, type ProjectProxyChoice, projectProxyId, projectProxyNode } from "./ProjectProxyDialog.tsx";
import { ProjectProxyFields } from "./ProjectProxyFields.tsx";

const { Text } = Typography;

function stateLabel(project: SentinelProjectInfo): string {
	if (project.state === "running") return t("运行中");
	if (project.state === "stopped") return project.manualStop ? t("已停止（手动）") : t("已停止");
	return t("无容器");
}

function stateStatus(project: SentinelProjectInfo): "success" | "default" | "warning" {
	if (project.state === "running") return "success";
	if (project.state === "stopped") return "default";
	return "warning";
}

function stateHint(project: SentinelProjectInfo): string {
	if (project.state === "running") return t("容器正在运行：停止后需要用「启动容器」重新启动");
	if (project.state === "stopped") {
		return project.manualStop
			? t("容器已被手动停止：进入该项目前需要点「启动容器」")
			: t("容器已停止：点「启动容器」即可重新启动，容器里的安装内容都还在");
	}
	return t("容器不存在：点「启动容器」会按当前设置重新创建");
}

/**
 * A container name shortened for the table: the full name repeats a prefix that
 * every project shares, so only the distinguishing head and tail are shown and
 * the full name goes in the tooltip.
 */
function shortContainer(name: string): string {
	return name.length > 18 ? `${name.slice(0, 13)}…${name.slice(-3)}` : name;
}

export function ProjectsPage({
	projects,
	activeProject,
	busy,
	proxyConfig,
	executors = [],
	onCreate,
	onRecreate,
	onRemove,
	onStop,
	onStart,
	onSaveProxy,
	onSetExecutor,
}: {
	projects: SentinelProjectInfo[];
	activeProject: SentinelProjectInfo | null;
	/** A run is streaming in the active project. It holds that project's container, and nothing else. */
	busy: boolean;
	/** Proxy profiles and the default, for creation and the row dialog. */
	proxyConfig: SentinelProxyConfigView;
	/** Available executors, for linking a project at creation or later. */
	executors?: SentinelExecutorInfo[];
	onCreate: (name: string, proxyId?: string | null, proxyNode?: string, executorId?: string) => Promise<string | null>;
	onRecreate: (id: string) => Promise<string | null>;
	onRemove: (id: string, confirmName: string, scope: "container" | "data") => Promise<string | null>;
	onStop: (id: string) => Promise<string | null>;
	onStart: (id: string) => Promise<string | null>;
	onSaveProxy: (id: string, proxyId: string | null | undefined, proxyNode?: string) => Promise<string | null>;
	onSetExecutor?: (projectId: string, executorId: string) => Promise<string | null>;
}) {
	const { message, modal } = App.useApp();
	/** Same reason as the header picker: an older server's payload must not blank the page. */
	const list = Array.isArray(projects) ? projects : [];
	const [error, setError] = useState<string | null>(null);
	const [actionBusy, setActionBusy] = useState(false);
	const [createOpen, setCreateOpen] = useState(false);
	const [createForm] = Form.useForm<{ name: string }>();
	const [createProxy, setCreateProxy] = useState<ProjectProxyChoice>({ kind: "inherit" });
	const [createExecutor, setCreateExecutor] = useState<string>(NEW_EXECUTOR);
	const [confirmName, setConfirmName] = useState("");
	const [scope, setScope] = useState<"container" | "data">("container");
	const [deleteFor, setDeleteFor] = useState<SentinelProjectInfo | null>(null);
	const [proxyFor, setProxyFor] = useState<SentinelProjectInfo | null>(null);
	const [executorFor, setExecutorFor] = useState<SentinelProjectInfo | null>(null);
	const [executorTarget, setExecutorTarget] = useState("");
	const [renameFor, setRenameFor] = useState<SentinelProjectInfo | null>(null);
	const [renameName, setRenameName] = useState("");
	const [renameError, setRenameError] = useState<string | null>(null);
	const [renaming, setRenaming] = useState(false);
	const renameTitle = getLanguage() === "en" ? "Rename project" : "修改项目名称";

	/** A project shares its container, proxy and audit scope with other projects on the same executor. */
	const shared = (project: SentinelProjectInfo): boolean => (project.executorProjectCount ?? 0) > 1;
	const sharedHint = t("该项目使用共享执行器，请在「执行器」页操作整个执行器");

	const confirmRename = async () => {
		if (!renameFor || renaming) return;
		if (!renameName.trim()) {
			setRenameError(t("项目名称不能为空"));
			return;
		}
		setRenaming(true);
		setRenameError(null);
		const failure = await renameProject(renameFor.id, renameName);
		setRenaming(false);
		if (failure) {
			setRenameError(failure);
			return;
		}
		setRenameFor(null);
		message.success(getLanguage() === "en" ? "Project renamed" : "项目名称已修改");
	};

	/**
	 * Whether a project's container actions have to wait. A run owns the container
	 * of the project it works in: stopping or replacing that one fails the run,
	 * and the server refuses a stop. The run reaches nothing in other projects,
	 * so their rows stay available while it streams.
	 */
	const locked = (project: SentinelProjectInfo): boolean => actionBusy || (busy && project.id === activeProject?.id);

	const run = async (work: () => Promise<string | null>): Promise<boolean> => {
		setActionBusy(true);
		setError(null);
		const failure = await work();
		setActionBusy(false);
		if (failure) {
			setError(failure);
			return false;
		}
		return true;
	};

	const create = async () => {
		const name = createForm.getFieldValue("name")?.trim();
		if (!name) return;
		if (actionBusy) return;
		const linkedExecutor = createExecutor === NEW_EXECUTOR ? undefined : createExecutor;
		const ok = await run(() =>
			onCreate(
				name,
				linkedExecutor ? undefined : projectProxyId(createProxy),
				linkedExecutor ? undefined : projectProxyNode(createProxy),
				linkedExecutor,
			),
		);
		if (ok) {
			createForm.resetFields();
			setCreateProxy({ kind: "inherit" });
			setCreateExecutor(NEW_EXECUTOR);
			setCreateOpen(false);
			message.success(t("项目已创建"));
		}
	};

	const start = (project: SentinelProjectInfo) => void run(() => onStart(project.id));
	const saveTrafficAudit = async (project: SentinelProjectInfo, enabled: boolean): Promise<string | null> => {
		try {
			const response = await fetch("/api/projects/traffic-audit", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ projectId: project.id, enabled }),
				signal: AbortSignal.timeout(120000),
			});
			const result = await response.json() as { error?: string };
			return response.ok ? null : result.error ?? (getLanguage() === "en" ? "Could not save traffic audit." : "流量审计保存失败。");
		} catch (cause) { return cause instanceof Error ? cause.message : String(cause); }
	};

	const stop = (project: SentinelProjectInfo) => {
		modal.confirm({
			title: t("停止 {name} 的容器？", { name: project.name }),
			content: t("停止后，进入该项目前需要点「启动容器」。项目文件、会话和漏洞记录都会保留。"),
			okText: t("停止容器"),
			okButtonProps: { danger: true },
			cancelText: t("取消"),
			onOk: () => run(() => onStop(project.id)),
		});
	};

	const recreate = (project: SentinelProjectInfo) => {
		modal.confirm({
			title: t("重建 {name} 的容器？", { name: project.name }),
			content: t(
				"会按当前设置（网络模式、代理等）重新创建容器。项目文件挂载在宿主机上，不受影响；容器里手动安装的东西会丢失。",
			),
			okText: t("重建容器"),
			cancelText: t("取消"),
			onOk: () => run(() => onRecreate(project.id)),
		});
	};

	const openDelete = (project: SentinelProjectInfo) => {
		setConfirmName("");
		setScope(shared(project) ? "data" : "container");
		setDeleteFor(project);
	};

	const confirmDelete = async () => {
		if (!deleteFor) return;
		const ok = await run(() => onRemove(deleteFor.id, confirmName, scope));
		if (ok) {
			setDeleteFor(null);
			message.success(t("项目已删除"));
		}
	};

	const columns: ProColumns<SentinelProjectInfo>[] = [
		{
			title: t("项目名"),
			dataIndex: "name",
			key: "name",
			width: 180,
			ellipsis: { showTitle: true },
			render: (_, project) => (
				<Space size={6} wrap>
					<Text strong ellipsis title={project.name}>
						{project.name}
					</Text>
					{project.id === activeProject?.id ? (
						<Tag color="blue" variant="filled">
							{t("当前")}
						</Tag>
					) : null}
				</Space>
			),
		},
		{
			title: t("执行器"),
			key: "executor",
			width: 160,
			ellipsis: { showTitle: true },
			render: (_, project) =>
				project.executorName ? (
					<Tooltip
						title={
							shared(project)
								? t("执行器「{name}」：与另外 {count} 个项目共享容器、代理与 /work 根目录", {
										name: project.executorName,
										count: (project.executorProjectCount ?? 1) - 1,
									})
								: t("执行器「{name}」", { name: project.executorName })
						}
					>
						<Tag icon={<ApartmentOutlined />} variant="filled" color={shared(project) ? "purple" : undefined}>
							{project.executorName}
							{shared(project) ? ` · ${project.executorProjectCount}` : ""}
						</Tag>
					</Tooltip>
				) : (
					<Text type="secondary">—</Text>
				),
		},
		{
			title: t("容器名"),
			dataIndex: "container",
			key: "container",
			width: 200,
			render: (_, project) => (
				<Space size={6} className="project-container">
					<Tooltip title={stateHint(project)}>
						<Badge status={stateStatus(project)} />
					</Tooltip>
					{project.container ? (
						<Text className="table-mono" title={`${project.container} · ${stateLabel(project)}`}>
							{shortContainer(project.container)}
						</Text>
					) : (
						<Text type="secondary">{stateLabel(project)}</Text>
					)}
				</Space>
			),
		},
		{
			title: t("代理"),
			key: "proxy",
			width: 140,
			ellipsis: true,
			render: (_, project) =>
				project.proxyName ? (
					<Tooltip
						title={
							project.proxyNodeName
								? t("出网走代理「{name}」的节点「{node}」", {
										name: project.proxyName,
										node: project.proxyNodeName,
									})
								: t("出网走代理「{name}」", { name: project.proxyName })
						}
					>
						<Tag icon={<GlobalOutlined />} variant="filled" color="geekblue">
							{project.proxyNodeName ?? project.proxyName}
						</Tag>
					</Tooltip>
				) : (
					<Text type="secondary">—</Text>
				),
		},
		{
			title: getLanguage() === "en" ? "Traffic audit" : "流量审计",
			key: "trafficAudit",
			width: 100,
			render: (_, project) => <Switch checked={project.trafficAudit === true} disabled={locked(project)}
				aria-label={`${project.name} ${getLanguage() === "en" ? "traffic audit" : "流量审计"}`}
				checkedChildren={getLanguage() === "en" ? "On" : "开"} unCheckedChildren={getLanguage() === "en" ? "Off" : "关"}
				onChange={(enabled) => void run(() => saveTrafficAudit(project, enabled))} />,
		},
		{
			title: t("会话"),
			dataIndex: "sessionCount",
			key: "sessions",
			width: 64,
			align: "right",
			render: (_, project) => <span className="project-num">{project.sessionCount ?? 0}</span>,
		},
		{
			title: t("漏洞"),
			dataIndex: "vulnCount",
			key: "vulns",
			width: 64,
			align: "right",
			render: (_, project) => <span className="project-num">{project.vulnCount ?? 0}</span>,
		},
		{
			title: getLanguage() === "en" ? "Storage" : "存储占用",
			key: "storage",
			width: 124,
			align: "right",
			sorter: (a, b) => (a.storage?.bytes ?? -1) - (b.storage?.bytes ?? -1),
			render: (_, project) => {
				const usage = project.storage;
				if (!usage) return <Text type="secondary">{getLanguage() === "en" ? "Calculating…" : "统计中…"}</Text>;
				const units = ["B", "KB", "MB", "GB", "TB"];
				const unit = Math.min(4, Math.max(0, Math.floor(Math.log2(usage.bytes || 1) / 10)));
				const size = `${(usage.bytes / 1024 ** unit).toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
				const partial = getLanguage() === "en" ? "Partial" : "部分统计";
				return (
					<Tooltip
						title={
							<>
								<div>
									{getLanguage() === "en"
										? "Estimated usage: project files, sessions, captures, gateway files and container writable layers. Shared images, shared databases and Docker logs are excluded. Cached for 30 seconds."
										: "估算项目文件、会话、抓包、网关文件及容器可写层的占用；不含共享镜像、公共数据库及 Docker 日志。结果缓存 30 秒。"}
								</div>
								{usage.partial ? (
									<div>{getLanguage() === "en" ? "Some files or containers could not be measured." : "部分文件或容器无法读取，当前数值仅为已统计部分。"}</div>
								) : null}
								<div>{new Date(usage.measuredAt).toLocaleString(getLanguage() === "en" ? "en-US" : "zh-CN")}</div>
							</>
						}
					>
						<Text className="project-num" type={usage.partial ? "warning" : undefined}>
							{usage.partial && usage.bytes === 0 ? partial : `${size}${usage.partial ? ` · ${partial}` : ""}`}
						</Text>
					</Tooltip>
				);
			},
		},
		{
			title: t("操作"),
			key: "actions",
			width: 128,
			fixed: "right",
			align: "right",
			render: (_, project) => {
				const running = project.state === "running";
				const isShared = shared(project);
				return (
					<Space size={4} wrap={false}>
						{running ? (
							<Button
								size="small"
								type="text"
								icon={<StopOutlined />}
								disabled={locked(project) || isShared}
								title={isShared ? sharedHint : stateHint(project)}
								onClick={() => {
									if (!isShared) stop(project);
								}}
							>
								{t("停止")}
							</Button>
						) : (
							// Starting a container disturbs no run, not even the streaming project's own.
							<Button
								size="small"
								type="text"
								icon={<PlayCircleOutlined />}
								disabled={actionBusy || isShared}
								title={isShared ? sharedHint : stateHint(project)}
								onClick={() => {
									if (!isShared) start(project);
								}}
							>
								{t("启动")}
							</Button>
						)}
						<Dropdown
							trigger={["click"]}
							placement="bottomRight"
							disabled={locked(project)}
							menu={{
								items: [
									{
										key: "rename",
										label: getLanguage() === "en" ? "Rename" : "修改名称",
										icon: <EditOutlined />,
										disabled: renaming,
										onClick: () => {
											setRenameFor(project);
											setRenameName(project.name);
											setRenameError(null);
										},
									},
									{
										key: "recreate",
										label: isShared ? t("重建容器（请在执行器页操作）") : t("重建容器"),
										icon: <ReloadOutlined />,
										disabled: isShared,
										onClick: () => {
											if (!isShared) recreate(project);
										},
									},
									{
										key: "proxy",
										label: isShared ? t("代理设置（请在执行器页操作）") : t("代理设置"),
										icon: <GlobalOutlined />,
										disabled: isShared,
										onClick: () => {
											if (!isShared) setProxyFor(project);
										},
									},
									...(onSetExecutor && project.executorId
										? [
												{
													key: "executor",
													label: t("切换执行器"),
													icon: <ApartmentOutlined />,
													onClick: () => {
														setExecutorFor(project);
														setExecutorTarget(project.executorId ?? "");
													},
												},
											]
										: []),
									{ type: "divider" },
									{
										key: "delete",
										label: t("删除项目"),
										icon: <DeleteOutlined />,
										danger: true,
										onClick: () => openDelete(project),
									},
								],
							}}
						>
							<Button
								size="small"
								type="text"
								icon={<EllipsisOutlined />}
								disabled={locked(project)}
								aria-label={t("{name} 的更多操作", { name: project.name })}
								aria-haspopup="menu"
								title={t("更多操作")}
							/>
						</Dropdown>
					</Space>
				);
			},
		},
	];

	const runningCount = list.filter((project) => project.state === "running").length;
	const stoppedCount = list.length - runningCount;
	const sessionTotal = list.reduce((sum, project) => sum + (project.sessionCount ?? 0), 0);
	const vulnTotal = list.reduce((sum, project) => sum + (project.vulnCount ?? 0), 0);

	return (
		<Page
			title={t("项目")}
			description={t("每个项目拥有独立工作目录；可关联执行器共享容器环境，会话、漏洞和文件按项目隔离。")}
			extra={
				<Button
					type="primary"
					icon={<PlusOutlined />}
					onClick={() => {
						setCreateExecutor(NEW_EXECUTOR);
						setCreateOpen(true);
					}}
				>
					{t("新建项目")}
				</Button>
			}
		>
			{error ? (
				<Alert
					type="error"
					showIcon
					closable
					className="ui-page__alert"
					title={error}
					onClose={() => setError(null)}
				/>
			) : null}

			<div className="projstats">
				<div className="projstats__item">
					<span className="projstats__value">{list.length}</span>
					<span className="projstats__label">{t("项目总数")}</span>
				</div>
				<div className="projstats__item">
					<span className="projstats__value is-on">{runningCount}</span>
					<span className="projstats__label">{t("容器运行中")}</span>
				</div>
				<div className="projstats__item">
					<span className="projstats__value">{stoppedCount}</span>
					<span className="projstats__label">{t("未运行")}</span>
				</div>
				<div className="projstats__item">
					<span className="projstats__value">{sessionTotal}</span>
					<span className="projstats__label">{t("会话")}</span>
				</div>
				<div className="projstats__item">
					<span className="projstats__value">{vulnTotal}</span>
					<span className="projstats__label">{t("漏洞记录")}</span>
				</div>
			</div>

			<ProTable<SentinelProjectInfo>
				rowKey="id"
				size="small"
				columns={columns}
				dataSource={list}
				search={false}
				options={false}
				pagination={false}
				scroll={{ x: 1160 }}
				toolbar={{
					title: (
						<Space size={6}>
							<Text strong>{t("项目列表")}</Text>
							<Text type="secondary">{t("{count} 个", { count: list.length })}</Text>
						</Space>
					),
				}}
				rowClassName={(project) => (project.id === activeProject?.id ? "project-row-active" : "")}
				locale={{
					emptyText: (
						<div className="project-empty">
							<Text strong>{t("还没有项目")}</Text>
							<Text type="secondary">{t("新建一个项目后，容器与工作目录才会就绪")}</Text>
						</div>
					),
				}}
			/>

			<div className="project-hints">
				<Text type="secondary">
					{t("项目工作目录在执行器容器内的")} <code>/work/&lt;hash&gt;</code>
					{t(" 下，bash 与「文件」页看到的逻辑路径是")} <code>/work</code>
					{t("。")}
				</Text>
				<Text type="secondary">
					{t("共享执行器的项目请在「执行器」页停止、启动、重建或设置代理；删除项目不可恢复。")}
				</Text>
			</div>

			<Modal
				title={t("新建项目")}
				open={createOpen}
				okText={t("创建")}
				cancelText={t("取消")}
				confirmLoading={actionBusy}
				okButtonProps={{ disabled: actionBusy }}
				onOk={() => void create()}
				onCancel={() => setCreateOpen(false)}
				destroyOnHidden
			>
				<Form form={createForm} layout="vertical" onFinish={() => void create()} disabled={actionBusy}>
					<Form.Item
						name="name"
						label={t("项目名称")}
						rules={[{ required: true, message: t("请填写项目名称") }]}
						extra={getLanguage() === "en" ? "You can rename the project later; its working directory stays the same." : "创建后可修改项目名称，工作目录保持不变。"}
					>
						<Input autoFocus placeholder={t("例如：客户内网")} onPressEnter={() => void create()} />
					</Form.Item>
					<ProjectExecutorField
						executors={executors}
						value={createExecutor}
						disabled={actionBusy}
						onChange={setCreateExecutor}
					/>
					{createExecutor === NEW_EXECUTOR ? (
						<ProjectProxyFields config={proxyConfig} choice={createProxy} disabled={actionBusy} onChange={setCreateProxy} />
					) : null}
				</Form>
			</Modal>

			<Modal
				title={renameTitle}
				open={renameFor !== null}
				okText={t("保存")}
				cancelText={t("取消")}
				confirmLoading={renaming}
				okButtonProps={{ disabled: !renameName.trim() || renaming }}
				cancelButtonProps={{ disabled: renaming }}
				closable={!renaming}
				onOk={() => void confirmRename()}
				onCancel={() => { if (!renaming) setRenameFor(null); }}
				destroyOnHidden
			>
				<Form layout="vertical">
					<Form.Item label={t("项目名称")} htmlFor="project-rename-name" validateStatus={renameError ? "error" : undefined} help={renameError}>
						<Input
							id="project-rename-name"
							autoFocus
							value={renameName}
							disabled={renaming}
							onChange={(event) => { setRenameName(event.target.value); setRenameError(null); }}
							onPressEnter={() => void confirmRename()}
						/>
					</Form.Item>
				</Form>
			</Modal>

			<Modal
				title={t("删除项目")}
				open={deleteFor !== null}
				okText={scope === "data" ? t("删除项目数据") : t("仅删除容器")}
				okButtonProps={{ danger: scope === "data", disabled: !deleteFor || !deleteConfirmMatches(confirmName, deleteFor.name) }}
				cancelText={t("取消")}
				confirmLoading={actionBusy}
				onOk={() => void confirmDelete()}
				onCancel={() => setDeleteFor(null)}
				destroyOnHidden
			>
				{deleteFor ? (
					<div className="project-delete">
						<Alert
							type="warning"
							showIcon
							title={t("删除 {name} 不可恢复", { name: deleteFor.name })}
							description={t("会话 {sessions} 个、漏洞 {vulns} 条会随项目数据一起消失。", {
								sessions: deleteFor.sessionCount ?? 0,
								vulns: deleteFor.vulnCount ?? 0,
							})}
						/>
						<Text type="secondary">{t("输入项目名确认：{name}", { name: deleteFor.name })}</Text>
						<Input
							autoFocus
							value={confirmName}
							onChange={(event) => setConfirmName(event.target.value)}
							placeholder={deleteFor.name}
						/>
						<Radio.Group value={scope} onChange={(event) => setScope(event.target.value as "container" | "data")}>
							<Space orientation="vertical">
								{PROJECT_REMOVE_OPTIONS.map((option) => {
									const blocked = option.scope === "container" && shared(deleteFor);
									return (
										<Radio key={option.scope} value={option.scope} disabled={blocked}>
											{option.label}
											{blocked ? (
												<Text type="secondary" className="ui-hint">
													{" "}
													{t("（共享执行器，请在「执行器」页删除容器）")}
												</Text>
											) : null}
											{option.danger ? (
												<Text type="danger" className="ui-hint">
													{" "}
													{t("连同工作目录、会话与漏洞记录")}
												</Text>
											) : null}
										</Radio>
									);
								})}
							</Space>
						</Radio.Group>
					</div>
				) : null}
			</Modal>

			{proxyFor ? (
				<ProjectProxyDialog
					project={proxyFor}
					config={proxyConfig}
					busy={actionBusy}
					onCancel={() => setProxyFor(null)}
					onConfirm={(proxyId, proxyNode) => {
						const project = proxyFor;
						setProxyFor(null);
						if (project) void run(() => onSaveProxy(project.id, proxyId, proxyNode));
					}}
				/>
			) : null}

			<Modal
				title={t("切换执行器")}
				open={executorFor !== null}
				okText={t("确认切换")}
				cancelText={t("取消")}
				confirmLoading={actionBusy}
				okButtonProps={{
					disabled:
						!executorFor || !executorTarget || executorTarget === executorFor.executorId || actionBusy,
				}}
				onOk={() => {
					const project = executorFor;
					const target = executorTarget;
					if (!project || !target || !onSetExecutor) return;
					setExecutorFor(null);
					void run(() => onSetExecutor(project.id, target));
				}}
				onCancel={() => setExecutorFor(null)}
				destroyOnHidden
			>
				{executorFor ? (
					<Space orientation="vertical" size={10} style={{ width: "100%" }}>
						<Alert
							type="info"
							showIcon
							title={t(
								"切换只改变项目关联的执行器，不移动项目工作目录与会话。切换后当前项目会退出，需要重新进入。",
							)}
						/>
						<Radio.Group value={executorTarget} onChange={(event) => setExecutorTarget(String(event.target.value))}>
							<Space orientation="vertical" size={8} style={{ width: "100%" }}>
								{executors.map((executor) => (
									<Radio key={executor.id} value={executor.id} disabled={executor.id === executorFor.executorId}>
										<Space size={8} wrap>
											<Text strong>{executor.name}</Text>
											<Text type="secondary">
												{t("{count} 个项目", { count: executor.projectCount })}
											</Text>
											{executor.id === executorFor.executorId ? (
												<Text type="secondary">{t("当前")}</Text>
											) : null}
										</Space>
									</Radio>
								))}
							</Space>
						</Radio.Group>
						{executors.length === 0 ? (
							<Text type="secondary">{t("还没有可切换的执行器")}</Text>
						) : null}
					</Space>
				) : null}
			</Modal>
		</Page>
	);
}
