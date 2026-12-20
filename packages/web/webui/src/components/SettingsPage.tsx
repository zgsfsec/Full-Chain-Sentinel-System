import { Space } from "antd";
import type { ComponentType, ReactNode } from "react";
import { getLanguage, t } from "../i18n.ts";
import type { SentinelPageId } from "../types.ts";
import { Page } from "../ui/Page.tsx";
import {
	AssetIcon,
	EnvironmentIcon,
	GateIcon,
	HostsIcon,
	LockIcon,
	McpIcon,
	ModelIcon,
	NetworkToolsIcon,
	NotifyIcon,
	PlaybookIcon,
	PluginIcon,
	PocIcon,
	ShieldIcon,
	SubagentIcon,
	SupervisorIcon,
} from "./icons.tsx";

export type SettingsPageId = Extract<SentinelPageId, `settings.${string}`>;

/** The pages drawn with this frame: every settings page, and the 打法库 page, which sits with the tools but is laid out like a settings page. */
type FramedPageId = SettingsPageId | "playbooks";

const PAGES: Record<FramedPageId, { title: string; description: string; icon: ComponentType<{ size?: number }> }> = {
	playbooks: {
		title: "打法库",
		description: "维护打法卡：什么时候适用、怎么打。工具输出命中触发条件时，由监督者提醒主 Agent。",
		icon: PlaybookIcon,
	},
	"settings.model": { title: "模型", description: "管理模型库、角色分配、工程角色分配与命令审批。", icon: ModelIcon },
	"settings.supervisor": { title: "监督", description: "配置监督模型、执行策略与介入规则。", icon: SupervisorIcon },
	"settings.notify": { title: "通知", description: "连接团队通知渠道，选择需要推送的事件。", icon: NotifyIcon },
	"settings.permissions": {
		title: "权限",
		description: "管理各类 Agent 的工具权限与插件访问范围。",
		icon: ShieldIcon,
	},
	"settings.rules": {
		title: "规则模式",
		description: "决定规则模式下哪些命令算危险命令。命中后怎么处理由规则模式的「命中后」决定。",
		icon: GateIcon,
	},
	"settings.presets": { title: "预设 Agent", description: "维护可复用的身份、背景与任务指令。", icon: SubagentIcon },
	"settings.pocs": { title: "POC 订阅", description: "管理模板订阅源、同步计划与更新记录。", icon: PocIcon },
	"settings.assets": {
		title: "资产测绘",
		description: "连接资产平台，管理密钥、可用状态与查询额度。",
		icon: AssetIcon,
	},
	"settings.websearch": { title: "Web 搜索", description: "管理 Tavily / DeepSeek 号池、连接状态与搜索额度。", icon: AssetIcon },
	"settings.mcp": { title: "MCP", description: "连接外部工具服务器，管理传输配置与工具挂载。", icon: McpIcon },
	"settings.plugins": { title: "插件", description: "管理插件、运行主机与扩展能力。", icon: PluginIcon },
	"settings.security": { title: "安全", description: "管理管理员登录凭据。", icon: LockIcon },
	"settings.environment": {
		title: "环境",
		description: "检查运行环境，配置镜像源、容器网络与代理。",
		icon: EnvironmentIcon,
	},
	"settings.network-tools": {
		title: "网络工具",
		description: "在当前项目的容器里做 ping、curl、traceroute、dig 测试。",
		icon: NetworkToolsIcon,
	},
	"settings.hosts": {
		title: "系统 hosts",
		description: "管理当前项目容器里的 /etc/hosts，容器每次启动都会重新写入。",
		icon: HostsIcon,
	},
};

/** All settings pages share a header, reading width, and a single scroll surface. */
export function SettingsPage({
	page,
	status,
	children,
}: {
	page: FramedPageId;
	status?: ReactNode;
	children: ReactNode;
}) {
	const { title, description, icon: Icon } = PAGES[page];
	return (
		<Page
			className="settings-page"
			title={
				<Space size={8}>
					<span className="settings-page__icon" aria-hidden="true">
						<Icon size={16} />
					</span>
					{t(title)}
				</Space>
			}
			description={
				page === "settings.security" && getLanguage() === "en"
					? "Manage administrator credentials."
					: t(description)
			}
			extra={status}
		>
			<div className="settings-page__content" data-settings-page={page}>
				{children}
			</div>
		</Page>
	);
}
