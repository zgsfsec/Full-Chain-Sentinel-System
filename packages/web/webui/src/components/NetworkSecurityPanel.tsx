import { Alert, Button, Checkbox, Form, Input, Select, Space, Tag, Typography } from "antd";
import { useEffect, useRef, useState } from "react";
import type {
	NetworkSecurityConfig,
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
	const [status, setStatus] = useState<NetworkSecurityStatus | null>(null);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [loaded, setLoaded] = useState(false);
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
								body: JSON.stringify({ projectId: project.id, ...config }),
							}
						: {}),
				},
			);
			const data = (await response.json()) as NetworkSecurityStatus & { error?: string };
			if (!response.ok)
				throw new Error(data.error ?? (en ? "Could not update network isolation." : "网络隔离操作失败"));
			if (signal.aborted || data.projectId !== project.id) return;
			setStatus(data);
			setConfig(data.config);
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
		return () => life.current.abort();
	}, [project?.id]);
	const updateRule = (index: number, patch: Partial<NetworkSecurityRule>) =>
		setConfig((current) => ({
			...current,
			allow: current.allow.map((item, i) => (i === index ? { ...item, ...patch } : item)),
		}));
	const labels = en
		? { disabled: "Off", protected: "Protected", stopped: "Stopped", blocked: "Action required" }
		: { disabled: "未开启", protected: "已生效", stopped: "容器未运行", blocked: "需处理" };
	return (
		<SettingsSection
			title={en ? "Container network isolation" : "容器网络隔离"}
			description={project?.name ?? (en ? "Select a project first" : "请先选择项目")}
		>
			<SettingsNote>
				{en
					? "Applies only to this project. Block private networks, the host, other containers and metadata addresses. Localhost inside the isolated container remains available."
					: "仅对当前项目生效。禁止访问内网、宿主机、其他容器和云元数据地址，保留隔离容器自身的 localhost。"}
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
				<Form.Item>
					<Checkbox
						checked={config.enabled}
						onChange={(event) => setConfig((current) => ({ ...current, enabled: event.target.checked }))}
					>
						{en ? "Block private network connections" : "禁止内网连接"}
					</Checkbox>
				</Form.Item>
				<Form.Item
					label={en ? "Allowed destinations" : "允许连接的例外"}
					extra={
						en
							? "Use literal IP/CIDR, protocol and ports. Private proxies and DNS servers also need an explicit exception. Empty ports allow all ports for the selected protocol."
							: "填写 IP/CIDR、协议和端口。内网代理、DNS 也需要明确放行；端口留空表示该协议全部端口。"
					}
				>
					<Space orientation="vertical" size={8} style={{ width: "100%" }}>
						{config.allow.map((rule, index) => (
							<Space key={index} wrap style={{ width: "100%" }}>
								<Input
									aria-label={`${en ? "IP or CIDR" : "IP 或 CIDR"} ${index + 1}`}
									placeholder="192.168.1.10/32"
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
					{en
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
			{!project ? (
				<Typography.Text type="secondary">
					{en ? "Choose a project in the top bar to configure isolation." : "请在顶部选择项目后配置隔离规则。"}
				</Typography.Text>
			) : null}
		</SettingsSection>
	);
}
