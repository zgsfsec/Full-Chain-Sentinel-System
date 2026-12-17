/**
 * The projects page.
 *
 * A project owns a work directory, its records and its link to an executor.
 * Creating, switching, renaming and deleting projects happens here; the
 * executor owns the container, including its start, stop, rebuild and proxy.
 * Container controls therefore live on the executors page only.
 */

import {
	ApartmentOutlined,
	DeleteOutlined,
	EditOutlined,
	EllipsisOutlined,
	GlobalOutlined,
	PlusOutlined,
} from "@ant-design/icons";
import { ProTable } from "@ant-design/pro-components";
import type { ProColumns } from "@ant-design/pro-components";
import { Alert, App, Badge, Button, Dropdown, Form, Input, Modal, Radio, Space, Switch, Tag, Tooltip, Typography } from "antd";

import { useState } from "react";
import { getLanguage, t } from "../i18n.ts";
import { renameProject } from "../project-rename.ts";
import type { SentinelExecutorInfo, SentinelProjectInfo, SentinelProxyConfigView } from "../types.ts";
import { Page } from "../ui/Page.tsx";
import { deleteConfirmMatches } from "./ProjectDeleteDialog.tsx";
import { NEW_EXECUTOR, ProjectExecutorField } from "./ProjectExecutorField.tsx";
import { type ProjectProxyChoice, projectProxyId, projectProxyNode } from "./ProjectProxyDialog.tsx";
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
	if (project.state === "running") return t("容器正在运行；停止、启动与重建请在「执行器」页操作");
	if (project.state === "stopped") {
		return project.manualStop
			? t("容器已手动停止；请到「执行器」页停止或启动")
			: t("容器已停止；请到「执行器」页启动或重建");
	}
	return t("容器尚未创建；请到「执行器」页启动或重建");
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
	onRemove,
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
	/** Delete project data only; containers are managed on the executors page. */
	onRemove: (id: string, confirmName: string) => Promise<string | null>;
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
	const [deleteFor, setDeleteFor] = useState<SentinelProjectInfo | null>(null);
	const [executorFor, setExecutorFor] = useState<SentinelProjectInfo | null>(null);
	const [executorTarget, setExecutorTarget] = useState("");
	const [renameFor, setRenameFor] = useState<SentinelProjectInfo | null>(null);
	const [renameName, setRenameName] = useState("");
	const [renameError, setRenameError] = useState<string | null>(null);
	const [renaming, setRenaming] = useState(false);
	const renameTitle = getLanguage() === "en" ? "Rename project" : "修改项目名称";

	const local = (project: SentinelProjectInfo): boolean => project.executorKind === "local";
	const executorKind = (id: string): "container" | "local" =>
		id === "local"
			? "local"
			: (Array.isArray(executors) ? executors : []).find((executor) => executor.id === id)?.kind ?? "container";

	/** A project shares its container, proxy and audit scope with other projects on the same executor. */
	const shared = (project: SentinelProjectInfo): boolean => !local(project) && (project.executorProjectCount ?? 0) > 1;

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

	/** Project mutations wait while an action or a run in this project owns its records. */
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

	const createProject = async (name: string, linkedExecutor: string | undefined): Promise<void> => {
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

	const create = async () => {
		const name = createForm.getFieldValue("name")?.trim();
		if (!name) return;
		if (actionBusy) return;
		const linkedExecutor = createExecutor === NEW_EXECUTOR ? undefined : createExecutor;
		if (executorKind(linkedExecutor ?? "") === "local") {
			modal.confirm({
				title: t("使用本机执行器创建项目？"),
				content: t(
					"本机执行器以运行 pi 服务的系统用户身份在宿主直接执行命令，使用宿主 Shell 与已安装工具。没有沙箱和回滚，且不受项目目录限制。代理、流量审计、MITM、容器安全监控及容器启停不可用；出口 IP 由控制台直接请求检测。",
				),
				okText: t("确认创建"),
				cancelText: t("取消"),
				onOk: () => createProject(name, linkedExecutor),
			});
			return;
		}
		await createProject(name, linkedExecutor);
	};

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

	const openDelete = (project: SentinelProjectInfo) => {
		setConfirmName("");
		setDeleteFor(project);
	};

	const confirmDelete = async () => {
		if (!deleteFor) return;
		const ok = await run(() => onRemove(deleteFor.id, confirmName));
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
							local(project)
								? t("本机执行器：以运行 pi 服务的系统用户身份在宿主直接执行，所有本机项目共用")
								: shared(project)
								? t("执行器「{name}」：与另外 {count} 个项目共享容器、代理与 /work 根目录", {
										name: project.executorName,
										count: (project.executorProjectCount ?? 1) - 1,
									})
								: t("执行器「{name}」", { name: project.executorName })
						}
					>
						<Tag icon={<ApartmentOutlined />} variant="filled" color={local(project) ? "green" : shared(project) ? "purple" : undefined}>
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
					<Tooltip title={local(project) ? t("本机执行器直接使用宿主环境，没有容器") : stateHint(project)}>
						<Badge status={stateStatus(project)} />
					</Tooltip>
					{local(project) ? (
						<Text>{t("本机")}</Text>
					) : project.container ? (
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
			render: (_, project) => <Switch checked={project.trafficAudit === true} disabled={local(project) || locked(project)}
				aria-label={`${project.name} ${getLanguage() === "en" ? "traffic audit" : "流量审计"}`}
				checkedChildren={getLanguage() === "en" ? "On" : "开"} unCheckedChildren={getLanguage() === "en" ? "Off" : "关"}
				title={local(project) ? t("本机执行器不支持流量审计") : undefined}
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
									{local(project)
										? t("估算项目文件、会话与其他项目数据的占用，结果缓存 30 秒。")
										: getLanguage() === "en"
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
			render: (_, project) => (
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
							{ type: "divider" as const },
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
			),
		},
	];

	const containerProjects = list.filter((project) => !local(project));
	const runningCount = containerProjects.filter((project) => project.state === "running").length;
	const stoppedCount = containerProjects.length - runningCount;
	const sessionTotal = list.reduce((sum, project) => sum + (project.sessionCount ?? 0), 0);
	const vulnTotal = list.reduce((sum, project) => sum + (project.vulnCount ?? 0), 0);

	return (
		<Page
			title={t("项目")}
			description={t("每个项目拥有独立工作目录；可使用容器执行器共享容器环境，或使用本机执行器在宿主环境直接运行。会话、漏洞和文件按项目隔离。")}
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
							<Text type="secondary">{t("新建一个项目后，工作目录才会就绪")}</Text>
						</div>
					),
				}}
			/>

			<div className="project-hints">
				<Text type="secondary">
					{t("容器项目的工作目录挂载到容器内的")} <code>/work/&lt;hash&gt;</code>
					{t("（bash 与「文件」页看到 /work）；本机项目直接使用宿主工作目录，可访问宿主绝对路径，不受项目目录限制。")}
				</Text>
				<Text type="secondary">
					{t("容器启动、停止、重建与代理设置统一在「执行器」页管理；本机执行器没有容器启停、代理与流量审计。删除项目只移除项目数据，不可恢复。")}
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
				okText={t("删除项目数据")}
				okButtonProps={{ danger: true, disabled: !deleteFor || !deleteConfirmMatches(confirmName, deleteFor.name) }}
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
					</div>
				) : null}
			</Modal>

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
					const targetKind = executorKind(target);
					const currentKind = project.executorKind ?? "container";
					if (targetKind !== currentKind) {
						modal.confirm({
							title: targetKind === "local" ? t("切换到本机执行器？") : t("切换离开本机执行器？"),
							content:
								targetKind === "local"
									? t(
											"切换后项目将以运行 pi 服务的系统用户身份在宿主直接执行命令，使用宿主 Shell 与已安装工具，无沙箱、无回滚，且不受项目目录限制。代理、流量审计、MITM、容器安全监控与容器启停不可用；出口 IP 仍可由控制台直接请求检测。切换后当前项目会退出，需要重新进入。",
										)
									: t(
											"切换后项目将改由容器执行，恢复容器隔离与代理、流量审计等能力。项目工作目录和会话不移动。切换后当前项目会退出，需要重新进入。",
										),
							okText: t("确认切换"),
							okButtonProps: { danger: targetKind === "local" },
							cancelText: t("取消"),
							onOk: () => {
								setExecutorFor(null);
								return run(() => onSetExecutor(project.id, target));
							},
						});
						return;
					}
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
						{executorKind(executorTarget) === "local" || executorFor.executorKind === "local" ? (
							<Alert
								type="warning"
								showIcon
							title={t(
								"本机执行器以运行 pi 服务的系统用户身份在宿主直接执行，使用宿主 Shell 与已安装工具。无沙箱、无回滚，且不受项目目录限制。代理、流量审计、MITM、容器安全监控与容器启停不可用；出口 IP 由控制台直接请求检测。",
							)}
							/>
						) : null}
						<Radio.Group value={executorTarget} onChange={(event) => setExecutorTarget(String(event.target.value))}>
							<Space orientation="vertical" size={8} style={{ width: "100%" }}>
								{executors.map((executor) => (
									<Radio key={executor.id} value={executor.id} disabled={executor.id === executorFor.executorId}>
										<Space size={8} wrap>
											<Text strong>{executor.name}</Text>
											<Text type="secondary">{executor.kind === "local" ? t("宿主环境") : t("容器")}</Text>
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
