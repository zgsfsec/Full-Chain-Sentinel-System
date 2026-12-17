/**
 * The executors page.
 *
 * An executor is one Docker environment (work container plus gateway sidecar).
 * Projects linked to the same executor share its container, installed tools,
 * proxy/egress policy and audit runtimes, while each project keeps its own
 * working directory under `/work/<hash>`.
 *
 * Container lifecycle (stop, start, rebuild, remove) and the proxy choice live
 * here because they belong to the environment, not to any single project.
 */

import {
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
import { Alert, App, Badge, Button, Dropdown, Form, Input, Modal, Space, Tag, Tooltip, Typography } from "antd";

import { useState } from "react";
import { getLanguage, t } from "../i18n.ts";
import type { SentinelExecutorInfo, SentinelProxyConfigView } from "../types.ts";
import { Page } from "../ui/Page.tsx";
import { ProjectEgressIp } from "../shell/ProjectEgressIp.tsx";
import { ProjectProxyDialog, type ProjectProxyChoice, projectProxyId, projectProxyNode } from "./ProjectProxyDialog.tsx";
import { ProjectProxyFields } from "./ProjectProxyFields.tsx";

const { Text } = Typography;

function stateLabel(executor: SentinelExecutorInfo): string {
	if (executor.kind === "local") return t("本机");
	if (executor.state === "running") return t("运行中");
	if (executor.state === "stopped") return executor.manualStop ? t("已停止（手动）") : t("已停止");
	return t("无容器");
}

function stateStatus(executor: SentinelExecutorInfo): "success" | "default" | "warning" {
	if (executor.state === "running") return "success";
	if (executor.state === "stopped") return "default";
	return "warning";
}

function stateHint(executor: SentinelExecutorInfo): string {
	if (executor.kind === "local") return t("本机执行器直接使用宿主环境，没有容器");
	if (executor.state === "running") return t("执行器容器正在运行：停止后需要用「启动」重新启动");
	if (executor.state === "stopped") {
		return executor.manualStop
			? t("执行器容器已被手动停止：使用关联项目前需要点「启动」")
			: t("执行器容器已停止：点「启动」即可重新启动，容器里的安装内容都还在");
	}
	return t("执行器容器不存在：点「启动」会按当前设置重新创建");
}

/** Shortened container name: the prefix is shared by every executor. */
function shortContainer(name: string): string {
	return name.length > 18 ? `${name.slice(0, 13)}…${name.slice(-3)}` : name;
}

export function ExecutorsPage({
	executors,
	proxyConfig,
	connected,
	onCreate,
	onRename,
	onRemove,
	onStop,
	onStart,
	onRecreate,
	onSaveProxy,
}: {
	executors: SentinelExecutorInfo[];
	proxyConfig: SentinelProxyConfigView;
	/** WebSocket connectivity, for the exit-IP probe button. */
	connected: boolean;
	onCreate: (name: string, proxyId?: string | null, proxyNode?: string) => Promise<string | null>;
	onRename: (id: string, name: string) => Promise<string | null>;
	onRemove: (id: string, confirmName: string) => Promise<string | null>;
	onStop: (id: string) => Promise<string | null>;
	onStart: (id: string) => Promise<string | null>;
	onRecreate: (id: string) => Promise<string | null>;
	onSaveProxy: (id: string, proxyId: string | null | undefined, proxyNode?: string) => Promise<string | null>;
}) {
	const { message, modal } = App.useApp();
	const list = Array.isArray(executors) ? executors : [];
	const [error, setError] = useState<string | null>(null);
	const [actionBusy, setActionBusy] = useState(false);
	const [createOpen, setCreateOpen] = useState(false);
	const [createForm] = Form.useForm<{ name: string }>();
	const [createProxy, setCreateProxy] = useState<ProjectProxyChoice>({ kind: "inherit" });
	const [renameFor, setRenameFor] = useState<SentinelExecutorInfo | null>(null);
	const [renameName, setRenameName] = useState("");
	const [renameError, setRenameError] = useState<string | null>(null);
	const [renaming, setRenaming] = useState(false);
	const [deleteFor, setDeleteFor] = useState<SentinelExecutorInfo | null>(null);
	const [confirmName, setConfirmName] = useState("");
	const [proxyFor, setProxyFor] = useState<SentinelExecutorInfo | null>(null);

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
		if (!name || actionBusy) return;
		const ok = await run(() => onCreate(name, projectProxyId(createProxy), projectProxyNode(createProxy)));
		if (ok) {
			createForm.resetFields();
			setCreateProxy({ kind: "inherit" });
			setCreateOpen(false);
			message.success(t("执行器已创建"));
		}
	};

	const confirmRename = async () => {
		if (!renameFor || renaming) return;
		const name = renameName.trim();
		if (!name) {
			setRenameError(t("执行器名称不能为空"));
			return;
		}
		setRenaming(true);
		setRenameError(null);
		const failure = await onRename(renameFor.id, name);
		setRenaming(false);
		if (failure) {
			setRenameError(failure);
			return;
		}
		setRenameFor(null);
		message.success(t("执行器名称已修改"));
	};

	const confirmDelete = async () => {
		if (!deleteFor) return;
		const ok = await run(() => onRemove(deleteFor.id, confirmName.trim()));
		if (ok) {
			setDeleteFor(null);
			message.success(t("执行器已删除"));
		}
	};

	const stop = (executor: SentinelExecutorInfo) => {
		modalConfirm(
			t("停止执行器 {name}？", { name: executor.name }),
			t("停止后，关联项目在点「启动」之前无法使用。项目文件、会话和记录都会保留。"),
			t("停止执行器"),
			() => void run(() => onStop(executor.id)),
		);
	};

	const recreate = (executor: SentinelExecutorInfo) => {
		modalConfirm(
			t("重建执行器 {name}？", { name: executor.name }),
			t(
				"会按当前设置（网络模式、代理等）重新创建容器。项目文件挂载在宿主机上，不受影响；容器里手动安装的东西会丢失。",
			),
			t("重建容器"),
			() => void run(() => onRecreate(executor.id)),
		);
	};

	function modalConfirm(title: string, content: string, okText: string, onOk: () => void) {
		modal.confirm({
			title,
			content,
			okText,
			okButtonProps: { danger: okText === t("停止执行器") },
			cancelText: t("取消"),
			onOk,
		});
	}

	const columns: ProColumns<SentinelExecutorInfo>[] = [
		{
			title: t("执行器"),
			dataIndex: "name",
			key: "name",
			width: 200,
			ellipsis: { showTitle: true },
			render: (_, executor) => (
				<Space size={6}>
					<Text strong ellipsis title={executor.name}>
						{executor.name}
					</Text>
					{executor.auto ? (
						<Tooltip title={t("随项目自动创建：项目删除后自动清理")}>
							<Tag variant="filled">{t("自动")}</Tag>
						</Tooltip>
					) : null}
				</Space>
			),
		},
		{
			title: t("容器"),
			dataIndex: "container",
			key: "container",
			width: 210,
			render: (_, executor) => (
				<Space size={6} className="project-container">
					<Tooltip title={stateHint(executor)}>
						<Badge status={stateStatus(executor)} />
					</Tooltip>
					{executor.kind === "local" ? (
						<Text>{t("本机")}</Text>
					) : (
						<Text className="table-mono" title={`${executor.container} · ${stateLabel(executor)}`}>
							{shortContainer(executor.container)}
						</Text>
					)}
				</Space>
			),
		},
		{
			title: t("关联项目"),
			key: "projects",
			width: 160,
			render: (_, executor) =>
				executor.projectCount > 0 ? (
					<Tooltip title={executor.projectNames.join("、")}>
						<Space size={4} wrap>
							<Tag color="blue" variant="filled">
								{t("{count} 个", { count: executor.projectCount })}
							</Tag>
							<Text ellipsis type="secondary">
								{executor.projectNames[0] ?? ""}
							</Text>
						</Space>
					</Tooltip>
				) : (
					<Text type="secondary">{t("未关联项目")}</Text>
				),
		},
		{
			title: t("代理"),
			key: "proxy",
			width: 130,
			ellipsis: true,
			render: (_, executor) =>
				executor.proxyName ? (
					<Tooltip
						title={
							executor.proxyNodeName
								? t("出网走代理「{name}」的节点「{node}」", {
										name: executor.proxyName,
										node: executor.proxyNodeName,
									})
								: t("出网走代理「{name}」", { name: executor.proxyName })
						}
					>
						<Tag icon={<GlobalOutlined />} variant="filled" color="geekblue">
							{executor.proxyNodeName ?? executor.proxyName}
						</Tag>
					</Tooltip>
				) : (
					<Text type="secondary">—</Text>
				),
		},
		{
			title: t("出口 IP"),
			key: "egress",
			width: 180,
			render: (_, executor) => (
				<ProjectEgressIp
					key={`${executor.id}:${executor.egressIp?.testedAt ?? 0}`}
					executorId={executor.id}
					memoryOnly={executor.kind === "local"}
					connected={connected && executor.state === "running"}
				/>
			),
		},
		{
			title: t("操作"),
			key: "actions",
			width: 128,
			fixed: "right",
			align: "right",
			render: (_, executor) => {
				if (executor.kind === "local") {
					return <Text type="secondary">{t("内置")}</Text>;
				}
				const running = executor.state === "running";
				const locked = executor.projectCount > 0;
				return (
					<Space size={4} wrap={false}>
						{running ? (
							<Button
								size="small"
								type="text"
								icon={<StopOutlined />}
								disabled={actionBusy}
								title={stateHint(executor)}
								onClick={() => stop(executor)}
							>
								{t("停止")}
							</Button>
						) : (
							<Button
								size="small"
								type="text"
								icon={<PlayCircleOutlined />}
								disabled={actionBusy}
								title={stateHint(executor)}
								onClick={() => void run(() => onStart(executor.id))}
							>
								{t("启动")}
							</Button>
						)}
						<Dropdown
							trigger={["click"]}
							placement="bottomRight"
							disabled={actionBusy}
							menu={{
								items: [
									{
										key: "rename",
										label: getLanguage() === "en" ? "Rename" : "修改名称",
										icon: <EditOutlined />,
										disabled: renaming,
										onClick: () => {
											setRenameFor(executor);
											setRenameName(executor.name);
											setRenameError(null);
										},
									},
									{ key: "recreate", label: t("重建容器"), icon: <ReloadOutlined />, onClick: () => recreate(executor) },
									{ key: "proxy", label: t("代理设置"), icon: <GlobalOutlined />, onClick: () => setProxyFor(executor) },
									{ type: "divider" },
									{
										key: "delete",
										label: locked
											? t("删除执行器（仍有 {count} 个项目关联）", { count: executor.projectCount })
											: t("删除执行器"),
										icon: <DeleteOutlined />,
										danger: true,
										disabled: locked,
										onClick: () => {
											setConfirmName("");
											setDeleteFor(executor);
										},
									},
								],
							}}
						>
							<Button
								size="small"
								type="text"
								icon={<EllipsisOutlined />}
								disabled={actionBusy}
								aria-label={t("{name} 的更多操作", { name: executor.name })}
								aria-haspopup="menu"
								title={t("更多操作")}
							/>
						</Dropdown>
					</Space>
				);
			},
		},
	];

	const containerExecutors = list.filter((executor) => executor.kind !== "local");
	const runningCount = containerExecutors.filter((executor) => executor.state === "running").length;
	const sharedCount = containerExecutors.filter((executor) => executor.projectCount > 1).length;

	return (
		<Page
			title={t("执行器")}
			description={t(
				"容器执行器是一套 Docker 环境（工作容器 + 网关），多个项目可以关联同一个执行器共享容器；内置本机执行器让所有本地项目以宿主用户身份直接运行，无需 Docker 镜像。",
			)}
			extra={
				<Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
					{t("新建执行器")}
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
					<span className="projstats__label">{t("执行器总数")}</span>
				</div>
				<div className="projstats__item">
					<span className="projstats__value is-on">{runningCount}</span>
					<span className="projstats__label">{t("容器运行中")}</span>
				</div>
				<div className="projstats__item">
					<span className="projstats__value">{sharedCount}</span>
					<span className="projstats__label">{t("共享执行器")}</span>
				</div>
			</div>

			<ProTable<SentinelExecutorInfo>
				rowKey="id"
				size="small"
				columns={columns}
				dataSource={list}
				search={false}
				options={false}
				pagination={false}
				scroll={{ x: 1000 }}
				toolbar={{
					title: (
						<Space size={6}>
							<Text strong>{t("执行器列表")}</Text>
							<Text type="secondary">{t("{count} 个", { count: list.length })}</Text>
						</Space>
					),
				}}
				locale={{
					emptyText: (
						<div className="project-empty">
							<Text strong>{t("还没有执行器")}</Text>
							<Text type="secondary">{t("新建执行器后，项目可以关联它共享同一个容器环境")}</Text>
						</div>
					),
				}}
			/>

			<div className="project-hints">
				<Text type="secondary">
					{t("同一容器执行器下的项目共享已安装工具、/tmp、进程表和 localhost 端口；各自的工作目录挂在")}{" "}
					<code>/work/&lt;hash&gt;</code>
					{t(" 下。本机执行器为所有本地项目共用，直接使用宿主 Shell 与已安装工具，无沙箱、无回滚，且不受项目目录限制。")}
				</Text>
				<Text type="secondary">
					{t("代理、出网安全、流量审计、MITM 与容器安全监控只在容器执行器上生效；本机执行器不支持这些能力，也没有容器启停或重建。删除执行器前需要先解绑项目。")}
				</Text>
			</div>

			<Modal
				title={t("新建执行器")}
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
						label={t("执行器名称")}
						rules={[{ required: true, message: t("请填写执行器名称") }]}
					>
						<Input autoFocus placeholder={t("例如：客户内网执行器")} onPressEnter={() => void create()} />
					</Form.Item>
					<ProjectProxyFields config={proxyConfig} choice={createProxy} disabled={actionBusy} onChange={setCreateProxy} />
				</Form>
			</Modal>

			<Modal
				title={getLanguage() === "en" ? "Rename executor" : "修改执行器名称"}
				open={renameFor !== null}
				okText={t("保存")}
				cancelText={t("取消")}
				confirmLoading={renaming}
				okButtonProps={{ disabled: !renameName.trim() || renaming }}
				cancelButtonProps={{ disabled: renaming }}
				closable={!renaming}
				onOk={() => void confirmRename()}
				onCancel={() => {
					if (!renaming) setRenameFor(null);
				}}
				destroyOnHidden
			>
				<Form layout="vertical">
					<Form.Item
						label={t("执行器名称")}
						htmlFor="executor-rename-name"
						validateStatus={renameError ? "error" : undefined}
						help={renameError}
					>
						<Input
							id="executor-rename-name"
							autoFocus
							value={renameName}
							disabled={renaming}
							onChange={(event) => {
								setRenameName(event.target.value);
								setRenameError(null);
							}}
							onPressEnter={() => void confirmRename()}
						/>
					</Form.Item>
				</Form>
			</Modal>

			<Modal
				title={t("删除执行器")}
				open={deleteFor !== null}
				okText={t("删除执行器")}
				okButtonProps={{ danger: true, disabled: !deleteFor || confirmName.trim() !== deleteFor.name }}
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
							title={t("删除执行器 {name} 不可恢复", { name: deleteFor.name })}
							description={t(
								"会删除该执行器的容器、网关/代理侧车、流量抓包、MITM 与容器安全运行数据；关联项目的工作目录不受影响。",
							)}
						/>
						<Text type="secondary">{t("输入执行器名确认：{name}", { name: deleteFor.name })}</Text>
						<Input
							autoFocus
							value={confirmName}
							onChange={(event) => setConfirmName(event.target.value)}
							placeholder={deleteFor.name}
						/>
					</div>
				) : null}
			</Modal>

			{proxyFor ? (
				<ProjectProxyDialog
					kind="executor"
					project={proxyFor}
					config={proxyConfig}
					busy={actionBusy}
					onCancel={() => setProxyFor(null)}
					onConfirm={(proxyId, proxyNode) => {
						const executor = proxyFor;
						setProxyFor(null);
						if (executor) void run(() => onSaveProxy(executor.id, proxyId, proxyNode));
					}}
				/>
			) : null}
		</Page>
	);
}
