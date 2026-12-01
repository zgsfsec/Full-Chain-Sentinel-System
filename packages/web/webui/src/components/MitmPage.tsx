import {
	DeleteOutlined,
	DownloadOutlined,
	EyeInvisibleOutlined,
	QuestionCircleOutlined,
	ReloadOutlined,
	SendOutlined,
	SettingOutlined,
} from "@ant-design/icons";
import {
	Alert,
	Badge,
	Button,
	Descriptions,
	Drawer,
	Empty,
	Flex,
	Form,
	Input,
	InputNumber,
	Modal,
	Popconfirm,
	Select,
	Space,
	Spin,
	Switch,
	Table,
	Tabs,
	Tag,
	Typography,
} from "antd";
import { useEffect, useRef, useState } from "react";
import type {
	MitmBody,
	MitmConfig,
	MitmFlow,
	MitmFlowDetail,
	MitmFlowPage,
	MitmHostFilter,
	MitmStatus,
	MitmStorage,
} from "../../../src/mitm-types.ts";
import { getLanguage } from "../i18n.ts";
import { readJson } from "../read-json.ts";
import { Page, Section } from "../ui/Page.tsx";
import "./MitmPage.css";

const tx = (zh: string, en: string) => (getLanguage() === "en" ? en : zh);

async function api<T>(url: string, signal?: AbortSignal, body?: Record<string, unknown>): Promise<T> {
	if (!body) return readJson<T>(url, signal);
	const response = await fetch(
		url,
		{ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal },
	);
	const data = (await response.json()) as T & { error?: string };
	if (!response.ok) throw new Error(data.error ?? tx("请求失败", "Request failed"));
	return data;
}

function bytes(size: number): string {
	return size < 1024
		? `${size} B`
		: size < 1024 * 1024
			? `${(size / 1024).toFixed(1)} KB`
			: size < 1024 ** 3 ? `${(size / 1024 / 1024).toFixed(1)} MB` : `${(size / 1024 ** 3).toFixed(1)} GB`;
}

export function mitmProxyEndpoint(status: MitmStatus | null, consoleHostname: string): string | null {
	const port = status?.port ?? status?.config.port;
	if (!status || !port) return null;
	if (status.config.bind === "127.0.0.1") return `127.0.0.1:${port}`;
	const hostname = consoleHostname.replace(/^\[|\]$/g, "");
	const remoteIp =
		hostname !== "::1" &&
		!hostname.startsWith("127.") &&
		(hostname.includes(":") || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname));
	const host = remoteIp ? hostname : status.lanIps[0];
	if (!host) return null;
	return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** Render captured content only as text, including HTML and binary payloads. */
export function MitmRawMessage({ body, download }: { body: MitmBody; download: string }) {
	return (
		<div className="mitm-raw">
			<Flex justify="space-between" align="center" gap={12} wrap className="mitm-raw__bar">
				<Typography.Text type="secondary">
					{bytes(body.size)}
					{body.encoding === "base64" ? " · Base64" : ""}
					{body.truncated ? tx(" · 仅预览前 1 MB", " · First 1 MB preview") : ""}
					{body.captureTruncated ? tx(" · 已按保存上限截断", " · Capture size limit reached") : ""}
				</Typography.Text>
				<Button size="small" icon={<DownloadOutlined />} href={download}>
					{body.captureTruncated ? tx("下载已保存报文", "Download captured bytes") : tx("下载原始报文", "Download raw")}
				</Button>
			</Flex>
			<pre>{body.text || tx("没有报文内容", "No content")}</pre>
		</div>
	);
}

export function MitmFlowLink({ flow, onOpen }: { flow: MitmFlow; onOpen: () => void }) {
	const host = flow.host.includes(":") && !flow.host.startsWith("[") ? `[${flow.host}]` : flow.host;
	const port = flow.port !== (flow.scheme === "https" ? 443 : 80) ? `:${flow.port}` : "";
	const url = `${flow.scheme}://${host}${port}${flow.path}${flow.query ? `?${flow.query}` : ""}`;
	return (
		<Button type="link" className="mitm-flow-link" onClick={onOpen} title={url}>
				<span>{url}</span>
			</Button>
		);
}

/** How many hosts are kept out of the traffic list, and the way to change that. */
export function MitmHiddenHosts({
	hosts,
	disabled,
	onEdit,
}: {
	hosts: string[];
	disabled: boolean;
	onEdit: () => void;
}) {
	return (
		// The default size, so it is as tall as the search box and the two selects next to it.
		<Button
			icon={<EyeInvisibleOutlined />}
			disabled={disabled}
			onClick={onEdit}
			title={hosts.length > 0 ? hosts.join("\n") : undefined}
		>
			{hosts.length > 0
				? tx(`已隐藏 ${hosts.length} 个域名的流量`, `${hosts.length} hosts hidden`)
				: tx("隐藏域名", "Hidden hosts")}
		</Button>
	);
}

export function MitmPage({ project, onSendToWebFuzz }: { project: { id: string; name: string } | null; onSendToWebFuzz?: (flowId: string) => void }) {
	const [status, setStatus] = useState<MitmStatus | null>(null);
	const [flows, setFlows] = useState<MitmFlowPage>({ items: [], total: 0, page: 1, pageSize: 50 });
	const [query, setQuery] = useState({ q: "", method: "", status: "", page: 1, cursor: "" });
	const [visible, setVisible] = useState(() => typeof document === "undefined" || !document.hidden);
	const cursors = useRef(new Map<number, string>());
	const cursorScope = useRef("");
	const [draftSearch, setDraftSearch] = useState("");
	const [live, setLive] = useState(true);
	const [revision, setRevision] = useState(0);
	const countRevision = useRef(0);
	const [busy, setBusy] = useState(false);
	const [actionName, setActionName] = useState("");
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [pollError, setPollError] = useState("");
	const [storage, setStorage] = useState<MitmStorage | null>(null);
	const [storageError, setStorageError] = useState("");
	const [drawer, setDrawer] = useState<"settings" | "help" | null>(null);
	const [config, setConfig] = useState<MitmConfig>({
		bind: "127.0.0.1",
		port: 0,
		skipStatic: true,
		maxCaptureMb: 2,
		maxConnections: 128,
		authEnabled: false,
		authUsername: "",
		hasPassword: false,
		downstream: { enabled: false, url: "", username: "", hasPassword: false },
	});
	const [password, setPassword] = useState("");
	const [downstreamPassword, setDownstreamPassword] = useState("");
	const [downstreamAuth, setDownstreamAuth] = useState(false);
	/** Hosts the server keeps out of the list, as it stores them. */
	const [hiddenHosts, setHiddenHosts] = useState<string[]>([]);
	/** The list as it is being edited; `null` when the editor is closed. */
	const [hostDraft, setHostDraft] = useState<string | null>(null);
	const [selected, setSelected] = useState<string | null>(null);
	const [checked, setChecked] = useState<string[]>([]);
	const [detail, setDetail] = useState<MitmFlowDetail | null>(null);
	const [detailError, setDetailError] = useState("");
	const [detailRetry, setDetailRetry] = useState(0);
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);
	const projectId = project?.id;
	const nextCursorScope = JSON.stringify([projectId, query.q, query.method, query.status]);
	if (cursorScope.current !== nextCursorScope) {
		cursorScope.current = nextCursorScope;
		cursors.current.clear();
	}
	useEffect(() => {
		const onVisibility = () => setVisible(!document.hidden);
		document.addEventListener("visibilitychange", onVisibility);
		return () => document.removeEventListener("visibilitychange", onVisibility);
	}, []);
	const params = new URLSearchParams({
		projectId: projectId ?? "",
		q: query.q,
		method: query.method,
		status: query.status,
		page: String(query.page),
		cursor: query.cursor,
	});
	const filter = params.toString();
	const scope = `projectId=${encodeURIComponent(projectId ?? "")}`;
	const running = status?.state === "running";
	const unavailable = status?.state === "unavailable";
	useEffect(() => {
		if (!projectId || !visible || busy) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const refresh = async () => {
			try {
				const next = await api<MitmStorage>(`/api/mitm/storage?projectId=${encodeURIComponent(projectId)}`, controller.signal);
				if (!controller.signal.aborted) { setStorage(next); setStorageError(""); }
			} catch (cause) {
				if (!controller.signal.aborted) setStorageError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				if (!controller.signal.aborted) timer = setTimeout(refresh, 60000);
			}
		};
		void refresh();
		return () => { controller.abort(); clearTimeout(timer); };
	}, [projectId, visible, revision, busy]);
	useEffect(() => {
		setChecked([]);
	}, [projectId, query.q, query.method, query.status, query.page]);

	useEffect(() => {
		if (!projectId || busy || !visible) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let refreshCount = countRevision.current !== revision;
		let interval = 15000;
		const refresh = async () => {
			setLoading(true);
			try {
				const [nextStatus, nextFilter, nextFlows] = await Promise.all([
					api<MitmStatus>(`/api/mitm?projectId=${encodeURIComponent(projectId)}`, controller.signal),
					api<MitmHostFilter>(`/api/mitm/host-filter?projectId=${encodeURIComponent(projectId)}`, controller.signal),
					api<MitmFlowPage>(`/api/mitm/flows?${filter}${refreshCount ? "&refreshCount=1" : ""}`, controller.signal),
				]);
				if (!controller.signal.aborted) {
					setStatus(nextStatus);
					setHiddenHosts(nextFilter.hosts);
					setFlows(nextFlows);
					setPollError("");
					refreshCount = false;
					countRevision.current = revision;
					interval = nextStatus.state === "running" ? 3000 : 15000;
					if (query.page === 1) cursors.current.clear();
					if (nextFlows.nextCursor) cursors.current.set(query.page + 1, nextFlows.nextCursor);
					if (cursors.current.size > 128) cursors.current.delete(cursors.current.keys().next().value!);
				}
			} catch (cause) {
				if (!controller.signal.aborted) setPollError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				if (!controller.signal.aborted) {
					setLoading(false);
					if (live && query.page === 1) timer = setTimeout(refresh, interval);
				}
			}
		};
		void refresh();
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [projectId, filter, live, revision, busy, visible, query.page]);

	useEffect(() => {
		setDetail(null);
		setDetailError("");
		if (!selected || !projectId) return;
		const controller = new AbortController();
		void api<MitmFlowDetail>(
			`/api/mitm/flows/${encodeURIComponent(selected)}?projectId=${encodeURIComponent(projectId)}`,
			controller.signal,
		)
			.then((data) => {
				if (!controller.signal.aborted) setDetail(data);
			})
			.catch((cause: unknown) => {
				if (!controller.signal.aborted) setDetailError(cause instanceof Error ? cause.message : String(cause));
			});
		return () => controller.abort();
	}, [selected, projectId, detailRetry]);

	async function action(name: string, extra: Record<string, unknown> = {}) {
		if (busy || !projectId) return;
		setBusy(true);
		setActionName(name);
		setError("");
		try {
			const result = await api<MitmStatus | MitmHostFilter | { ok: true }>(
				`/api/mitm/${name}`,
				undefined,
				{ ...extra, projectId },
			);
			if (!alive.current) return;
			if ("state" in result) setStatus(result);
			// The server answers with the list as it stored it: what the editor sent is only a draft.
			if ("hosts" in result) {
				setHiddenHosts(result.hosts);
				setHostDraft(null);
			}
			if (name === "config") {
				setDrawer(null);
				setPassword("");
				setDownstreamPassword("");
			}
			if (name === "clear") {
				setSelected(null);
				setChecked([]);
				setFlows((prev) => ({ ...prev, items: [], total: 0, page: 1 }));
				cursors.current.clear();
				setQuery((prev) => ({ ...prev, page: 1, cursor: "" }));
			}
			if (name === "flows/delete") {
				if (selected && checked.includes(selected)) setSelected(null);
				setChecked([]);
				cursors.current.clear();
				setQuery((prev) => ({ ...prev, page: 1, cursor: "" }));
			}
		} catch (cause) {
			if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (alive.current) {
				setBusy(false);
				setActionName("");
				setRevision((prev) => prev + 1);
			}
		}
	}

	if (!project)
		return (
			<Page title={tx("MITM 中心", "MITM Center")}>
				<Empty description={tx("请先选择项目", "Select a project first")} />
			</Page>
		);
	const port = status?.port ?? status?.config.port;
	const endpoint = mitmProxyEndpoint(status, typeof window === "undefined" ? "" : window.location.hostname);
	const download = (path: string) => `/api/mitm/${path}?${scope}`;
	return (
		<Page
			className="mitm-page"
			title={tx("MITM 中心", "MITM Center")}
			extra={
				<>
					<Popconfirm
						title={tx("清空当前项目的全部数据包？", "Clear all packets for this project?")}
						description={tx("CA 证书会保留，流量记录无法恢复。", "Keeps the CA. Deleted traffic cannot be restored.")}
						okText={tx("清空", "Clear")}
						cancelText={tx("取消", "Cancel")}
						okButtonProps={{ danger: true }}
						disabled={!status || unavailable || busy}
						onConfirm={() => action("clear", { confirm: true })}
					>
						<Button icon={<DeleteOutlined />} danger disabled={!status || unavailable || busy}>
							{tx("清空数据包", "Clear packets")}
						</Button>
					</Popconfirm>
					<Button icon={<QuestionCircleOutlined />} onClick={() => setDrawer("help")}>
						{tx("接入与证书", "Setup & CA")}
					</Button>
					<Button
						icon={<SettingOutlined />}
						disabled={!status || busy || unavailable}
						onClick={() => {
							if (status) setConfig(status.config);
							setPassword("");
							setDownstreamPassword("");
							setDownstreamAuth(Boolean(status?.config.downstream.username));
							setError("");
							setDrawer("settings");
						}}
					>
						{tx("代理设置", "Proxy settings")}
					</Button>
					<Button
						type="primary"
						loading={busy}
						disabled={!status || unavailable}
						onClick={() => void action(running ? "stop" : "start")}
					>
						{running ? tx("停止代理", "Stop proxy") : tx("启动代理", "Start proxy")}
					</Button>
				</>
			}
		>
			{error || pollError || status?.error ? (
				<Alert type="error" showIcon title={error || pollError || status?.error} />
			) : null}
			{busy && actionName === "clear" ? <Alert type="info" showIcon icon={<Spin size="small" />}
				title={tx("正在清理流量记录和报文文件…", "Cleaning traffic records and saved messages…")}
				description={tx("运行中按批次清理，抓包继续；发生错误时，已完成的批次不会恢复，可刷新后重试。", "Cleanup runs in batches while capture continues. Completed batches remain deleted if an error occurs; refresh and retry.")} /> : null}
			{storage?.lowSpace ? <Alert type="warning" showIcon title={tx("抓包数据所在磁盘空间不足", "Capture disk is running low")}
				description={tx(`仅剩 ${bytes(storage.freeBytes)}。请清理不再需要的流量，或停止代理后扩容；系统不会自动删除证据。`, `Only ${bytes(storage.freeBytes)} available. Remove unneeded traffic or stop the proxy and expand storage. Evidence is never deleted automatically.`)} /> : null}
			<Section className="mitm-connection">
				<Flex align="center" justify="space-between" gap={16} wrap>
					<Space size={16} wrap>
						<Badge
							status={running ? "processing" : unavailable ? "error" : "default"}
							text={
								running
									? tx("接收中", "Listening")
									: unavailable
										? tx("服务不可用", "Unavailable")
										: tx("已停止", "Stopped")
							}
						/>
						<Typography.Text strong>{project.name}</Typography.Text>
						<Typography.Text code copyable={endpoint ? { text: endpoint } : false}>
							{endpoint ??
								(port ? tx("未检测到主机 IP", "Host IP unavailable") : tx("启动后分配端口", "Port assigned on start"))}
						</Typography.Text>
						{status?.config.authEnabled ? <Tag>{tx("账号认证", "Authentication")}</Tag> : null}
						{status?.config.downstream.enabled ? <Tag title={status.config.downstream.url}>{tx("下游代理", "Downstream proxy")}: {status.config.downstream.url}</Tag> : null}
					</Space>
					<Typography.Text type="secondary">
						{tx("HTTP 显式代理 · HTTPS 解密", "HTTP proxy · HTTPS decryption")}
					</Typography.Text>
				</Flex>
			</Section>
			<Typography.Text type="secondary">{storage ? tx(`存储占用约 ${bytes(storage.usedBytes)} · 磁盘可用 ${bytes(storage.freeBytes)} · 每分钟更新`, `Storage about ${bytes(storage.usedBytes)} · Disk free ${bytes(storage.freeBytes)} · Updated every minute`) : storageError || tx("正在读取存储用量…", "Loading storage usage…")}</Typography.Text>
			<Section
				title={tx("流量记录", "Traffic")}
				extra={
					<Space>
						{checked.length > 0 ? (
							<Popconfirm
								title={tx(`删除选中的 ${checked.length} 个数据包？`, `Delete ${checked.length} selected packets?`)}
								description={tx("删除后无法恢复，不影响继续抓包。", "Cannot be undone. Capture will continue.")}
								okText={tx("删除", "Delete")}
								cancelText={tx("取消", "Cancel")}
								okButtonProps={{ danger: true }}
								disabled={busy || unavailable}
								onConfirm={() => action("flows/delete", { ids: checked, confirm: true })}
							>
								<Button size="small" danger icon={<DeleteOutlined />} disabled={busy || unavailable}>
									{tx(`删除选中 (${checked.length})`, `Delete selected (${checked.length})`)}
								</Button>
							</Popconfirm>
						) : null}
						<Typography.Text type="secondary">{query.page === 1 ? tx("实时刷新", "Live") : tx("浏览历史时暂停刷新", "Paused while browsing history")}</Typography.Text>
						<Switch size="small" checked={live} onChange={setLive} />
						<Button
							size="small"
							type="text"
							aria-label={tx("刷新", "Refresh")}
							icon={<ReloadOutlined spin={loading} />}
							disabled={busy}
							onClick={() => setRevision((prev) => prev + 1)}
						/>
					</Space>
				}
			>
				<Flex gap={8} wrap className="mitm-filters">
					<Input.Search
						allowClear
						placeholder={tx("搜索域名、路径或参数", "Search host, path or query")}
						aria-label={tx("搜索流量", "Search traffic")}
						value={draftSearch}
						onChange={(event) => {
							setDraftSearch(event.target.value);
							if (!event.target.value) setQuery((prev) => ({ ...prev, q: "", page: 1, cursor: "" }));
						}}
						onSearch={(q) => setQuery((prev) => ({ ...prev, q, page: 1, cursor: "" }))}
					/>
					<Select
						aria-label={tx("请求方法", "Method")}
						value={query.method}
						onChange={(method) => setQuery((prev) => ({ ...prev, method, page: 1, cursor: "" }))}
						options={[
							{ value: "", label: tx("全部方法", "All methods") },
							...["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "CONNECT"].map((value) => ({
								value,
								label: value,
							})),
						]}
					/>
					<Select
						aria-label={tx("响应状态", "Status")}
						value={query.status}
						onChange={(value) => setQuery((prev) => ({ ...prev, status: value, page: 1, cursor: "" }))}
						options={[
							{ value: "", label: tx("全部状态", "All statuses") },
							...["1xx", "2xx", "3xx", "4xx", "5xx"].map((value) => ({ value, label: value })),
							{ value: "error", label: tx("连接异常", "Connection errors") },
						]}
					/>
					<MitmHiddenHosts
						hosts={hiddenHosts}
						disabled={busy || unavailable}
						onEdit={() => {
							setHostDraft(hiddenHosts.join("\n"));
							setError("");
						}}
					/>
				</Flex>
				<Table<MitmFlow>
					rowKey="id"
					size="small"
					dataSource={flows.items}
					rowSelection={{
						selectedRowKeys: checked,
						onChange: (keys) => setChecked(keys.map(String)),
						getCheckboxProps: () => ({ disabled: busy || unavailable }),
						columnWidth: 44,
					}}
					scroll={{ x: 1100 }}
					tableLayout="fixed"
					pagination={{
						current: query.page,
						total: flows.total,
						pageSize: 50,
						showSizeChanger: false,
						showTotal: (total) => flows.totalCached ? tx(`约 ${total} 条（总数定期更新）`, `About ${total} requests (count refreshed periodically)`) : tx(`共 ${total} 条`, `${total} requests`),
						onChange: (page) => setQuery((prev) => ({ ...prev, page, cursor: page === 1 ? "" : cursors.current.get(page) ?? "" })),
					}}
					locale={{
						emptyText: (
							<Empty
								image={Empty.PRESENTED_IMAGE_SIMPLE}
								description={
									query.q || query.method || query.status
										? tx("没有符合条件的流量", "No matching traffic")
										: hiddenHosts.length > 0
											? tx(
													`等待流量：将浏览器或设备的 HTTP 代理设为上方地址。已隐藏 ${hiddenHosts.length} 个域名的记录`,
													`Waiting for traffic. Configure your device's HTTP proxy with the address above. Records of ${hiddenHosts.length} hosts are hidden`,
												)
											: tx(
													"等待流量：将浏览器或设备的 HTTP 代理设为上方地址",
													"Waiting for traffic. Configure your device's HTTP proxy with the address above.",
												)
								}
							/>
						),
					}}
					columns={[
						{
							title: tx("时间", "Time"),
							width: 100,
							render: (_, row) => <span className="mitm-mono">{new Date(row.ts).toLocaleTimeString()}</span>,
						},
						{
							title: tx("方法", "Method"),
							dataIndex: "method",
							width: 90,
							render: (value: string) => <Typography.Text code>{value}</Typography.Text>,
						},
						{
							title: tx("请求地址", "URL"),
							ellipsis: true,
							render: (_, row) => <MitmFlowLink flow={row} onOpen={() => setSelected(row.id)} />,
						},
						{
							title: tx("状态", "Status"),
							width: 90,
							render: (_, row) => (
								<Tag color={row.error ? "error" : row.status && row.status >= 400 ? "warning" : undefined}>
									{row.status ?? (row.error ? tx("失败", "Failed") : "—")}
								</Tag>
							),
						},
						{
							title: tx("耗时", "Duration"),
							width: 95,
							render: (_, row) => (row.durationMs == null ? "—" : `${row.durationMs} ms`),
						},
						{ title: tx("响应大小", "Response"), width: 100, render: (_, row) => bytes(row.respSize) },
					]}
				/>
			</Section>
			<Drawer
				title={tx("代理设置", "Proxy settings")}
				open={drawer === "settings"}
				onClose={() => setDrawer(null)}
				size={400}
				extra={
					<Button type="primary" loading={busy} disabled={config.downstream.enabled && downstreamAuth && !config.downstream.username} onClick={() => void action("config", { ...config, password, downstream: { ...config.downstream, password: downstreamAuth ? downstreamPassword : "", username: downstreamAuth ? config.downstream.username : "" } })}>
						{tx("保存", "Save")}
					</Button>
				}
			>
				{running ? (
					<Typography.Paragraph type="secondary">
						{tx("保存后自动重启代理，现有连接会短暂中断；历史记录和证书保留。", "Saving restarts the proxy and briefly interrupts connections. History and certificates are retained.")}
					</Typography.Paragraph>
				) : null}
				<Form layout="vertical" disabled={busy}>
					<Form.Item label={tx("下游代理", "Downstream proxy")} extra={tx("浏览器 → MITM → 下游代理 → 目标。连接失败直接报错，不会自动直连。", "Browser → MITM → downstream proxy → target. Failures return an error; no direct fallback.")}>
						<Switch aria-label={tx("启用下游代理", "Enable downstream proxy")} checked={config.downstream.enabled}
							onChange={(enabled) => setConfig((prev) => ({ ...prev, downstream: { ...prev.downstream, enabled } }))} />
					</Form.Item>
					{config.downstream.enabled ? <>
						<Form.Item label={tx("下游代理地址", "Downstream proxy address")} required
							extra={tx("填写主机和端口。访问 Docker 主机上的代理请使用 host.docker.internal；HTTPS 代理证书需受容器信任。", "Enter host and port. Use host.docker.internal for a proxy on the Docker host. HTTPS proxy certificates must be trusted by the container.")}>
							<Space.Compact block>
								<Select aria-label={tx("下游代理协议", "Downstream proxy protocol")} style={{ width: 115 }}
									value={config.downstream.url.split("://")[0] || "http"}
									onChange={(protocol) => setConfig((prev) => ({ ...prev, downstream: { ...prev.downstream, url: `${protocol}://${prev.downstream.url.replace(/^[^:]+:\/\//, "")}` } }))}
									options={[{ value: "http", label: "HTTP" }, { value: "https", label: "HTTPS" }, { value: "socks5", label: "SOCKS5" }]} />
								<Input aria-label={tx("下游代理主机和端口", "Downstream proxy host and port")} autoComplete="off" placeholder="host.docker.internal:7890"
									value={config.downstream.url.replace(/^[^:]+:\/\//, "")}
									onChange={(event) => { const address = event.target.value; setConfig((prev) => ({ ...prev, downstream: { ...prev.downstream, url: `${prev.downstream.url.split("://")[0] || "http"}://${address}` } })); }} />
							</Space.Compact>
						</Form.Item>
						<Form.Item label={tx("下游代理认证", "Downstream proxy authentication")}>
							<Switch aria-label={tx("启用下游代理认证", "Enable downstream proxy authentication")} checked={downstreamAuth} onChange={setDownstreamAuth} />
						</Form.Item>
						{downstreamAuth ? <>
							<Form.Item label={tx("下游代理账号", "Downstream proxy username")} required>
								<Input aria-label={tx("下游代理账号", "Downstream proxy username")} autoComplete="off" maxLength={255} value={config.downstream.username}
									onChange={(event) => setConfig((prev) => ({ ...prev, downstream: { ...prev.downstream, username: event.target.value } }))} />
							</Form.Item>
							<Form.Item label={tx("下游代理密码", "Downstream proxy password")} extra={tx("保存后不回显，留空保留原密码；关闭认证并保存可清除。", "Never returned after saving. Leave blank to keep; disable authentication and save to clear.")}>
								<Input.Password aria-label={tx("下游代理密码", "Downstream proxy password")} autoComplete="new-password" maxLength={255} value={downstreamPassword}
									placeholder={config.downstream.hasPassword ? tx("已设置，留空保留原密码", "Configured; leave blank to keep") : undefined}
									onChange={(event) => setDownstreamPassword(event.target.value)} />
							</Form.Item>
						</> : null}
					</> : null}
					<Form.Item label={tx("同时连接上限", "Concurrent connection limit")}
						extra={tx("默认 128，含空闲长连接。达到上限会关闭新连接，限制高并发内存占用。", "Defaults to 128, including idle connections. New connections are closed at the limit to bound memory use.")}>
						<InputNumber min={1} max={1024} precision={0} value={config.maxConnections}
							onChange={(maxConnections) => setConfig((prev) => ({ ...prev, maxConnections: maxConnections ?? 128 }))} />
					</Form.Item>
					<Form.Item label={tx("监听范围", "Listen on")}>
						<Select
							value={config.bind}
							onChange={(bind) => setConfig((prev) => ({ ...prev, bind }))}
							options={[
								{ value: "127.0.0.1", label: tx("仅 Docker 主机", "Docker host only") },
								{ value: "0.0.0.0", label: tx("所有网卡（0.0.0.0）", "All interfaces (0.0.0.0)") },
							]}
						/>
					</Form.Item>
					<Form.Item label={tx("代理账号认证", "Proxy authentication")}>
						<Switch
							checked={config.authEnabled}
							onChange={(authEnabled) => setConfig((prev) => ({ ...prev, authEnabled }))}
						/>
					</Form.Item>
					{config.authEnabled ? (
						<>
							<Form.Item label={tx("代理账号", "Proxy username")} required>
								<Input
									aria-label={tx("代理账号", "Proxy username")}
									autoComplete="off"
									maxLength={64}
									value={config.authUsername}
									onChange={(event) => setConfig((prev) => ({ ...prev, authUsername: event.target.value }))}
								/>
							</Form.Item>
							<Form.Item
								label={tx("代理密码", "Proxy password")}
								required={!config.hasPassword}
								extra={tx("8–128 位可见 ASCII 字符，保存后不回显。", "8–128 printable ASCII characters. Never displayed after saving.")}
							>
								<Input.Password
									aria-label={tx("代理密码", "Proxy password")}
									autoComplete="new-password"
									maxLength={128}
									value={password}
									placeholder={config.hasPassword ? tx("已设置，留空保留原密码", "Configured; leave blank to keep") : tx("设置代理密码", "Set a proxy password")}
									onChange={(event) => setPassword(event.target.value)}
								/>
							</Form.Item>
						</>
					) : null}
					<Form.Item
						label={tx("端口", "Port")}
						extra={tx(
							"填 0 自动分配；首次启动后保留该端口。",
							"Use 0 for automatic allocation. The assigned port is retained.",
						)}
					>
						<InputNumber
							min={0}
							max={65535}
							precision={0}
							value={config.port}
							onChange={(port) => setConfig((prev) => ({ ...prev, port: port ?? 0 }))}
						/>
					</Form.Item>
					<Form.Item label={tx("过滤常见静态资源", "Filter common static resources")}>
						<Switch
							checked={config.skipStatic}
							onChange={(skipStatic) => setConfig((prev) => ({ ...prev, skipStatic }))}
						/>
						<Typography.Paragraph type="secondary">
							{tx(
								"图片、音视频、字体和 CSS 不入库；保留 JS、SVG、接口、提交请求和错误响应。",
								"Skips images, media, fonts and CSS. Keeps JS, SVG, APIs, submissions and errors.",
							)}
						</Typography.Paragraph>
					</Form.Item>
					<Form.Item
						label={tx("单侧报文保存上限（MB）", "Capture limit per request / response (MB)")}
						extra={tx(
							"超出部分不保存，并在详情中标记；不因此截断转发给浏览器的报文。",
							"Excess bytes are not stored and are labelled in details. This storage limit does not truncate forwarded traffic.",
						)}
					>
						<InputNumber
							min={1}
							max={32}
							precision={0}
							value={config.maxCaptureMb}
							onChange={(maxCaptureMb) => setConfig((prev) => ({ ...prev, maxCaptureMb: maxCaptureMb ?? 2 }))}
						/>
					</Form.Item>
				</Form>
				{error ? <Typography.Paragraph type="danger">{error}</Typography.Paragraph> : null}
				<Typography.Paragraph type="secondary">
					{tx(
						"远程接入请使用主机实际 IP 和端口，并启用账号认证。Basic 认证不加密客户端到代理的链路，公网建议配合 VPN 或 SSH 隧道使用。",
						"For remote access, use the host IP and port and enable authentication. Basic authentication does not encrypt the client-to-proxy connection; use a VPN or SSH tunnel on public networks.",
					)}
				</Typography.Paragraph>
			</Drawer>
			<Drawer
				title={tx("接入与证书", "Setup & CA")}
				open={drawer === "help"}
				onClose={() => setDrawer(null)}
				size={480}
			>
				<ol className="mitm-help">
					<li>
						{tx(
							"启动当前项目的代理，复制页面上的地址和端口。",
							"Start the project proxy and copy its address and port.",
						)}
					</li>
					<li>
						{tx(
							"在浏览器或设备中配置 HTTP 代理；远程设备请先将监听范围设为所有网卡。启用认证后，还需填写当前项目的代理账号和密码。",
							"Configure the browser or device's HTTP proxy. For remote devices, listen on all interfaces. When authentication is enabled, enter this project's proxy username and password.",
						)}
					</li>
					<li>
						{tx(
							"当前项目的工作容器会自动安装并信任 CA，容器启动或重建时自动补装。外部浏览器或设备仍需下载并安装、信任此证书。",
							"The project's work container automatically trusts this CA, including after start or recreation. External browsers and devices still need to install and trust it manually.",
						)}
					</li>
				</ol>
				{status?.config.authEnabled ? (
					<Typography.Paragraph>
						{tx("代理账号：", "Proxy username: ")}
						<Typography.Text code copyable>{status.config.authUsername}</Typography.Text>
					</Typography.Paragraph>
				) : null}
				<Space>
					<Button icon={<DownloadOutlined />} href={download("ca.crt")} disabled={!status?.ca}>
						{tx("下载 CA 证书", "Download CA")}
					</Button>
					<Button href={download("ca.pem")} disabled={!status?.ca}>
						PEM
					</Button>
				</Space>
				{status?.ca ? (
					<Descriptions
						className="mitm-ca"
						column={1}
						size="small"
						items={[
							{
								key: "fp",
								label: "SHA-256",
								children: (
									<Typography.Text className="mitm-fingerprint" copyable>
										{status.ca.fingerprint}
									</Typography.Text>
								),
							},
							{ key: "expires", label: tx("有效期至", "Expires"), children: status.ca.expires },
						]}
					/>
				) : (
					<Typography.Paragraph type="secondary">
						{tx(
							"首次启动后生成证书，每个项目独立。",
							"The CA is generated on first start and is unique to this project.",
						)}
					</Typography.Paragraph>
				)}
				<Typography.Paragraph type="secondary">
					{tx(
						"默认从 Docker 网络直连目标；可在代理设置中启用独立的下游代理，失败时不会直连。支持 HTTP/1.1；证书锁定应用可能拒绝连接，WebSocket 仅记录隧道信息。控制台重启不会停止正在运行的代理；请在此页手动停止。",
						"Direct access by default; configure a separate downstream proxy in settings, with no direct fallback on failure. Supports HTTP/1.1; certificate-pinned apps may reject connections. WebSocket captures tunnel metadata only. Proxies keep running across console restarts; stop them here.",
					)}
				</Typography.Paragraph>
			</Drawer>
			<Modal
				title={tx("隐藏域名", "Hidden hosts")}
				open={hostDraft !== null}
				okText={tx("保存", "Save")}
				cancelText={tx("取消", "Cancel")}
				confirmLoading={busy}
				okButtonProps={{ disabled: busy }}
				onOk={() => {
					if (hostDraft === null) return;
					void action("host-filter", { hosts: hostDraft.split(/\r?\n/).map((host) => host.trim()).filter(Boolean) });
				}}
				onCancel={() => {
					setHostDraft(null);
					setError("");
				}}
				destroyOnHidden
			>
				<Input.TextArea
					aria-label={tx("要隐藏的域名", "Hosts to hide")}
					rows={8}
					value={hostDraft ?? ""}
					placeholder={"hahah.test.com\n*.cdn.test.com"}
					onChange={(event) => setHostDraft(event.target.value)}
				/>
				<Typography.Paragraph type="secondary">
					{tx(
						"每行一个域名，不区分大小写。写完整域名只隐藏它自己（如 hahah.test.com）；以 *. 开头隐藏该域名下的全部子域名（如 *.test.com），域名本身不隐藏。只影响流量列表和 Agent 的 mitm_flows，流量照常抓取和保存；把域名从名单里删掉就恢复显示。",
						"One host per line, case-insensitive. A full host hides only that host (hahah.test.com); a leading *. hides every subdomain (*.test.com), not the domain itself. Only the traffic list and the Agent's mitm_flows are affected: traffic is still captured and saved. Remove a host to show its traffic again.",
					)}
				</Typography.Paragraph>
				{error ? <Typography.Paragraph type="danger">{error}</Typography.Paragraph> : null}
			</Modal>
			<Drawer
				className="mitm-detail"
				extra={
					<Space>
						<Button
							icon={<EyeInvisibleOutlined />}
							disabled={!detail || busy}
							onClick={() => {
								if (!detail) return;
								// The flow is about to leave the list, so its details close with it.
								setSelected(null);
								void action("host-filter", { hosts: [...hiddenHosts, detail.host] });
							}}
						>
							{tx("隐藏此域名", "Hide this host")}
						</Button>
						{onSendToWebFuzz ? <Button icon={<SendOutlined />} disabled={!detail} onClick={() => { if (detail) onSendToWebFuzz(detail.id); }}>{tx("发送到 WebFuzz", "Send to WebFuzz")}</Button> : null}
					</Space>
				}
				title={tx("流量详情", "Traffic details")}
				open={selected !== null}
				onClose={() => setSelected(null)}
				size="large"
			>
				{detailError ? (
					<Alert type="error" showIcon title={detailError} action={<Button onClick={() => setDetailRetry((value) => value + 1)}>{tx("重试", "Retry")}</Button>} />
				) : !detail ? (
					<Spin />
				) : (
					<>
						<Typography.Paragraph className="mitm-detail-url">
							<Typography.Text code>{detail.method}</Typography.Text> {detail.scheme}://{detail.host}:{detail.port}
							{detail.path}
							{detail.query ? `?${detail.query}` : ""}
						</Typography.Paragraph>
						<Space wrap>
							<Tag>{detail.status ?? "—"}</Tag>
							<Typography.Text type="secondary">{detail.durationMs ?? "—"} ms</Typography.Text>
							<Typography.Text type="secondary">{new Date(detail.ts).toLocaleString()}</Typography.Text>
						</Space>
						{detail.error || detail.note ? (
							<Typography.Paragraph type="secondary" className="mitm-detail-note">
								{detail.error ||
									detail.note.replace(
										/capture-truncated\([^)]*\)/g,
										tx(
											"报文超出保存上限，已截断保存。",
											"Message exceeded the capture limit and was truncated in storage.",
										),
									)}
							</Typography.Paragraph>
						) : null}
						<Tabs
							items={(["request", "response"] as const).map((side) => ({
								key: side,
								label: side === "request" ? tx("请求", "Request") : tx("响应", "Response"),
								children: (
									<>
										<details className="mitm-headers">
											<summary>{tx("请求 / 响应头", "Headers")}</summary>
											<dl>
												{(side === "request" ? detail.reqHeaders : detail.respHeaders).map((header, index) => (
													<div key={`${header.n}-${index}`}>
														<dt>{header.n}</dt>
														<dd>{header.v}</dd>
													</div>
												))}
											</dl>
										</details>
										<MitmRawMessage
											body={detail[side]}
											download={download(`flows/${encodeURIComponent(detail.id)}/${side}`)}
										/>
									</>
								),
							}))}
						/>
					</>
				)}
			</Drawer>
		</Page>
	);
}
