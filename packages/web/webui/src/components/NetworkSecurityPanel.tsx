import { Alert, Button, Checkbox, Form, Input, Select, Space, Tag, Typography } from "antd";
import { useEffect, useRef, useState } from "react";
import type {
	NetworkSecurityConfig,
	NetworkSecurityChange,
	NetworkSecurityRule,
	NetworkSecurityStatus,
} from "../../../src/network-security-types.ts";
import { getLanguage } from "../i18n.ts";
import type { SentinelProjectInfo } from "../types.ts";
import { SettingsNote, SettingsSection } from "../ui/Settings.tsx";

/** The selected project owns the policy; switching projects discards this form. */
export function NetworkSecurityPanel({ project }: { project: SentinelProjectInfo | null }) {
	const en = getLanguage() === "en";
	const [config, setConfig] = useState<NetworkSecurityConfig>({ enabled: false, allow: [] });
	const [storedConfig, setStoredConfig] = useState<NetworkSecurityConfig>({ enabled: false, allow: [] });
	const [status, setStatus] = useState<NetworkSecurityStatus | null>(null);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [changes, setChanges] = useState<NetworkSecurityChange[]>([]);
	const allowlist = config.mode === "allowlist";
	const dirty = JSON.stringify(config) !== JSON.stringify(storedConfig);
	const visibleChanges = [
		...changes.filter((item) => item.state === "pending"),
		...changes.filter((item) => item.state !== "pending"),
	].slice(0, 100);
	const life = useRef(new AbortController());
	const load = async (save = false) => {
		if (!project) return;
		const signal = life.current.signal;
		setBusy(true);
		setError("");
		try {
			const response = await fetch(
				save
					? "/api/projects/network-security"
					: `/api/projects/network-security?projectId=${encodeURIComponent(project.id)}`,
				{
					method: save ? "POST" : "GET",
					signal,
					...(save
						? {
								headers: { "content-type": "application/json" },
								body: JSON.stringify({ projectId: project.id, ...config, expectedConfig: storedConfig }),
							}
						: {}),
				},
			);
			const data = (await response.json()) as NetworkSecurityStatus & { error?: string };
			if (!response.ok)
				throw new Error(data.error ?? (en ? "Could not update network isolation." : "网络隔离操作失败"));
			if (signal.aborted || data.projectId !== project.id) return;
			setStatus(data);
			setChanges(data.requests ?? []);
			setConfig(data.config);
			setStoredConfig(data.config);
			setLoaded(true);
		} catch (failure) {
			if (!signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			if (!signal.aborted) setBusy(false);
		}
	};
	useEffect(() => {
		life.current = new AbortController();
		void load();
		const refresh = async () => {
			if (!project) return;
			try {
				const response = await fetch(
					`/api/projects/network-security?projectId=${encodeURIComponent(project.id)}&changesOnly=1`,
					{ signal: life.current.signal },
				);
				if (!response.ok) return;
				const data = (await response.json()) as { projectId: string; requests: NetworkSecurityChange[] };
				if (!life.current.signal.aborted && data.projectId === project.id) setChanges(data.requests);
			} catch {
				/* A later refresh retries without discarding edits. */
			}
		};
		const timer = setInterval(() => void refresh(), 3000);
		return () => {
			life.current.abort();
			clearInterval(timer);
		};
	}, [project?.id]);
	const decide = async (requestId: string, approve: boolean) => {
		if (!project) return;
		setBusy(true);
		setError("");
		try {
			const response = await fetch("/api/projects/network-security", {
				method: "POST",
				signal: life.current.signal,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ projectId: project.id, action: approve ? "approve" : "reject", requestId }),
			});
			const data = (await response.json()) as NetworkSecurityStatus & { error?: string };
			if (!response.ok) throw new Error(data.error ?? "白名单审批失败");
			if (!life.current.signal.aborted) {
				setStatus(data);
				if (approve) {
					setConfig(data.config);
					setStoredConfig(data.config);
				}
				setChanges(data.requests ?? []);
			}
		} catch (failure) {
			if (!life.current.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			if (!life.current.signal.aborted) setBusy(false);
		}
	};
	const updateRule = (index: number, patch: Partial<NetworkSecurityRule>) =>
		setConfig((current) => ({
			...current,
			allow: current.allow.map((item, i) => (i === index ? { ...item, ...patch } : item)),
		}));
	const labels = en
		? { disabled: "Off", protected: "Protected", stopped: "Stopped", blocked: "Action required" }
		: { disabled: "未开启", protected: "已生效", stopped: "容器未运行", blocked: "需处理" };
	const changeLabels = en
		? { pending: "Pending", approved: "Approved", rejected: "Rejected", auto: "Automatic", blocked: "Action required" }
		: { pending: "待审批", approved: "已批准", rejected: "已拒绝", auto: "自动添加", blocked: "应用失败" };
	return (
		<SettingsSection
			title={en ? "Container network isolation" : "容器网络隔离"}
			description={project?.name ?? (en ? "Select a project first" : "请先选择项目")}
		>
			<SettingsNote>
				{en
					? "Applies only to this project. Allowlist mode denies all outbound destinations except explicit rules. The isolated container's localhost remains available."
					: "仅对当前项目生效。出网白名单模式默认拒绝所有对外连接，只放行明确规则；保留隔离容器自身的 localhost。"}
			</SettingsNote>
			{error ? <Alert type="error" showIcon title={error} /> : null}
			{status ? (
				<Alert
					type={status.state === "protected" ? "success" : status.state === "blocked" ? "warning" : "info"}
					title={
						<Space>
							<Tag>{labels[status.state]}</Tag>
							{status.detail}
						</Space>
					}
				/>
			) : null}
			<Form
				layout="vertical"
				disabled={busy || !project || !loaded}
				requiredMark={false}
				onFinish={() => void load(true)}
			>
				<Form.Item label={en ? "Policy mode" : "限制模式"}>
					<Select
						value={config.mode ?? "private"}
						onChange={(mode: "private" | "allowlist") => setConfig((current) => ({ ...current, mode }))}
						options={[
							{ value: "private", label: en ? "Block private networks" : "禁止内网连接" },
							{ value: "allowlist", label: en ? "Outbound allowlist (default deny)" : "出网白名单（默认拒绝）" },
						]}
					/>
				</Form.Item>
				<Form.Item>
					<Checkbox
						checked={config.enabled}
						onChange={(event) => setConfig((current) => ({ ...current, enabled: event.target.checked }))}
					>
						{allowlist
							? en
								? "Enable outbound allowlist"
								: "启用出网白名单"
							: en
								? "Block private network connections"
								: "禁止内网连接"}
					</Checkbox>
				</Form.Item>
				{allowlist ? (
					<>
						<Form.Item>
							<Checkbox
								checked={config.allowPrivate ?? false}
								onChange={(event) => setConfig((current) => ({ ...current, allowPrivate: event.target.checked }))}
							>
								{en ? "Allow private networks, the host and other containers" : "允许访问内网（含宿主机和其他容器）"}
							</Checkbox>
							<SettingsNote>
								{en
									? "Cloud metadata and link-local services require explicit IP/CIDR rules. Gateway management services remain isolated."
									: "云元数据和链路本地服务仍需单独填写 IP/CIDR；网关管理接口保持隔离。"}
							</SettingsNote>
						</Form.Item>
						<Form.Item label={en ? "Agent additions" : "Agent 添加白名单"}>
							<Select
								value={config.agentAdditions ?? "approval"}
								onChange={(agentAdditions: "auto" | "approval") =>
									setConfig((current) => ({ ...current, agentAdditions }))
								}
								options={[
									{ value: "approval", label: en ? "Require approval here" : "用户在此批准后生效" },
									{ value: "auto", label: en ? "Apply automatically and record" : "自动生效并记录" },
								]}
							/>
						</Form.Item>
					</>
				) : null}
				<Form.Item
					label={
						allowlist ? (en ? "Outbound allowlist" : "出网白名单") : en ? "Allowed destinations" : "允许连接的例外"
					}
					extra={
						allowlist
							? en
								? "Domain, *.example.com, IP or CIDR. Wildcards include the apex and all subdomains. DNS grants expire with the DNS TTL; other domains sharing an allowed IP may also be reachable."
								: "支持域名、*.baidu.com、IP、123.123.123.0/24。通配符含根域名和所有层级子域名；解析出的 IP 随 DNS 有效期过期，共享该 IP 的其他域名也可能可达。"
							: en
								? "Use literal IP/CIDR, protocol and ports. Private proxies and DNS servers also need an explicit exception. Empty ports allow all ports for the selected protocol."
								: "填写 IP/CIDR、协议和端口。内网代理、DNS 也需要明确放行；端口留空表示该协议全部端口。"
					}
				>
					<Space orientation="vertical" size={8} style={{ width: "100%" }}>
						{config.allow.map((rule, index) => (
							<Space key={index} wrap style={{ width: "100%" }}>
								<Input
									aria-label={`${allowlist ? (en ? "Domain, IP or CIDR" : "域名、IP 或 CIDR") : en ? "IP or CIDR" : "IP 或 CIDR"} ${index + 1}`}
									placeholder={allowlist ? "*.baidu.com / 123.123.123.0/24" : "192.168.1.10/32"}
									value={rule.cidr}
									style={{ width: 205 }}
									onChange={(event) => updateRule(index, { cidr: event.target.value })}
								/>
								<Select
									aria-label={`${en ? "Protocol" : "协议"} ${index + 1}`}
									value={rule.protocol}
									style={{ width: 105 }}
									options={[
										{ value: "tcp", label: "TCP" },
										{ value: "udp", label: "UDP" },
										{ value: "any", label: en ? "All" : "全部协议" },
									]}
									onChange={(protocol: NetworkSecurityRule["protocol"]) =>
										updateRule(index, { protocol, ...(protocol === "any" ? { ports: "" } : {}) })
									}
								/>
								<Input
									aria-label={`${en ? "Ports" : "端口"} ${index + 1}`}
									disabled={rule.protocol === "any"}
									placeholder="443 / 8000-8100"
									value={rule.ports}
									style={{ width: 165 }}
									onChange={(event) => updateRule(index, { ports: event.target.value })}
								/>
								<Button
									danger
									type="text"
									onClick={() =>
										setConfig((current) => ({
											...current,
											allow: current.allow.filter((_, i) => i !== index),
										}))
									}
								>
									{en ? "Remove" : "移除"}
								</Button>
							</Space>
						))}
						<Button
							disabled={busy || !project || !loaded || config.allow.length >= 100}
							onClick={() =>
								setConfig((current) => ({
									...current,
									allow: [...current.allow, { cidr: "", protocol: "tcp", ports: "" }],
								}))
							}
						>
							{en ? "Add exception" : "添加例外"}
						</Button>
					</Space>
				</Form.Item>
				<SettingsNote>
					{allowlist
						? en
							? "Changing modes requires Projects → Rebuild container. /work survives; container installations do not. Raw TCP SYN/UDP/ICMP packets cross the isolated gateway. HTTP/SOCKS proxies carry only supported protocols; ICMP requires direct access or a VPN."
							: "切换模式后需到「项目」页重建容器；/work 保留，容器内安装会清除。原始 TCP SYN、UDP、ICMP 报文也经过独立网关过滤；HTTP/SOCKS 代理仅承载其支持的协议，ICMP 需要直连或 VPN。"
						: en
							? "Applying protection pauses running work. Older containers require Projects → Rebuild container to reduce privileges; building an image or restarting does not update permissions. /work survives; other installations do not. Some scanners require TCP connect. macOS, Linux and Windows require Linux containers."
							: "开启保护会先暂停工作容器。旧容器请到「项目」页点「重建容器」；构建镜像或重启不会更新权限。/work 保留，容器内安装会清除。部分扫描需用 TCP connect 模式。macOS、Linux、Windows 均需 Linux 容器。"}
				</SettingsNote>
				<SettingsNote>
					{en
						? "Public services or third-party proxies can forward requests elsewhere; their final destination cannot be guaranteed by a local firewall."
						: "公网服务或第三方代理内部再次转发的最终目标，无法仅靠本地防火墙保证。"}
				</SettingsNote>
				<Space>
					<Button type="primary" htmlType="submit" loading={busy} disabled={!project || !loaded}>
						{en ? "Save and apply" : "保存并立即应用"}
					</Button>
					<Button disabled={busy || !project} onClick={() => void load()}>
						{en ? "Refresh status" : "刷新状态"}
					</Button>
				</Space>
			</Form>
			{changes.length ? (
				<Space orientation="vertical" style={{ width: "100%", marginTop: 16 }}>
					<Typography.Text strong>{en ? "Agent requests and recent changes" : "Agent 申请与最近变更"}</Typography.Text>
					{dirty ? (
						<Typography.Text type="secondary">
							{en
								? "Save or refresh your settings before approving a request."
								: "请先保存或刷新当前修改，再批准申请。"}
						</Typography.Text>
					) : null}
					{visibleChanges.map((change) => (
						<Alert
							key={change.id}
							type={change.state === "pending" ? "warning" : change.state === "blocked" ? "error" : "info"}
							title={
								<Space wrap>
									<Tag>{changeLabels[change.state]}</Tag>
									<Typography.Text code>
										{change.rule.cidr} {change.rule.protocol} {change.rule.ports || "*"}
									</Typography.Text>
								</Space>
							}
							description={
								<Space orientation="vertical">
									<span>{change.reason}</span>
									<Typography.Text type="secondary">
										{change.sessionId} · {new Date(change.at).toLocaleString()}
									</Typography.Text>
									{change.detail ? <span>{change.detail}</span> : null}
									{change.state === "pending" ? (
										<Space>
											<Button disabled={busy || dirty} type="primary" onClick={() => void decide(change.id, true)}>
												{en ? "Approve" : "批准"}
											</Button>
											<Button disabled={busy} danger onClick={() => void decide(change.id, false)}>
												{en ? "Reject" : "拒绝"}
											</Button>
										</Space>
									) : null}
								</Space>
							}
						/>
					))}
				</Space>
			) : null}
			{!project ? (
				<Typography.Text type="secondary">
					{en ? "Choose a project in the top bar to configure isolation." : "请在顶部选择项目后配置隔离规则。"}
				</Typography.Text>
			) : null}
		</SettingsSection>
	);
}
