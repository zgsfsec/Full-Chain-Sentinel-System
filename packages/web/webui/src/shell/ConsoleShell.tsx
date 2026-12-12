/**
 * The console shell: navigation rail, header, content area.
 *
 * One sidebar changes between conversations and global navigation. Opening
 * all features replaces its contents without leaving the active conversation.
 */

import {
	ArrowLeftOutlined,
	ApartmentOutlined,
	CloudDownloadOutlined,
	GithubOutlined,
	LogoutOutlined,
	MenuFoldOutlined,
	MenuUnfoldOutlined,
	MessageOutlined,
	ReloadOutlined,
	SettingOutlined,
	TranslationOutlined,
} from "@ant-design/icons";
import {
	Avatar,
	Badge,
	Button,
	ConfigProvider,
	Divider,
	Drawer,
	Dropdown,
	Flex,
	Grid,
	Layout,
	Menu,
	Tag,
	Tooltip,
	Typography,
} from "antd";
import type { MenuProps } from "antd";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { CONSOLE_VERSION, PROJECT_RELEASES_URL, PROJECT_REPOSITORY } from "../branding.ts";
import { SessionPanel, type SessionPanelProps } from "../chat/SessionPanel.tsx";
import { SentinelMark } from "../components/icons.tsx";
import { useVersionCheck } from "../components/VersionCheck.tsx";
import { getLanguage, t } from "../i18n.ts";
import type { SentinelMode, SentinelPageId, SentinelProjectInfo, SentinelProxyConfigView } from "../types.ts";
import { SENTINEL_MODE_LABELS } from "../types.ts";
import { consoleThemes } from "../ui/theme.ts";
import { useThemeMode } from "../ui/theme-mode.ts";
import { ThemeToggle } from "../ui/ThemeToggle.tsx";
import { WorkProcessPage } from "../components/WorkProcessPage.tsx";
import { ReportFullPage } from "../components/ReportFullPage.tsx";
import { WorkLinkFullPage } from "../components/WorkLinkFullPage.tsx";
import { REPORT_PAGE_HASH } from "../report-link.ts";
import { WORK_LINK_PAGE_HASH } from "../work-link-page.ts";
import { PageBoundary } from "../components/PageBoundary.tsx";
import type { WorkProcessKind, WorkProcessRef } from "../../../src/work-process-types.ts";
import {
	NAV_GROUPS,
	PAGE_TITLES,
	SETTINGS_CHILDREN,
	accordionOpenKeys,
	navLabel,
	navigationOpenKeys,
	type MenuEntry,
	type PluginNavEntry,
} from "./navigation.tsx";
import { ProjectEgressIp } from "./ProjectEgressIp.tsx";
import { ProjectSwitcher } from "./ProjectSwitcher.tsx";
import "./sidebar.css";
import "./console-design.css";

const { Header, Sider, Content } = Layout;
const { Text } = Typography;
const CONSOLE_SURFACE_STYLE = {
	"--console-sider": "var(--ant-layout-sider-bg, var(--ant-color-bg-container))",
	"--console-border": "var(--ant-color-border-secondary)",
} as CSSProperties;

export interface ConsoleShellProps {
	page: SentinelPageId;
	onNavigate: (page: SentinelPageId) => void;
	collapsed: boolean;
	onToggleCollapse: () => void;
	connected: boolean;
	mode: SentinelMode;
	authUser: string | null;
	modelConfigured: boolean;
	pendingApprovals: number;
	confirmedVulns: number;
	pluginPages: PluginNavEntry[];
	projects: SentinelProjectInfo[];
	activeProject: SentinelProjectInfo | null;
	busy: boolean;
	proxyConfig: SentinelProxyConfigView;
	sessionPanel?: SessionPanelProps;
	onSwitchProject: (id: string) => void;
	onCreateProject: (name: string, proxyId?: string | null, proxyNode?: string) => Promise<string | null>;
	onManageProjects: () => void;
	onRefresh: () => void;
	onLogout: () => void;
	onSwitchLanguage: (language: "zh" | "en") => void;
	children: ReactNode;
}

const MODE_COLORS: Record<SentinelMode, string> = {
	review: "default",
	ai: "purple",
	auto: "blue",
	"rule-block": "gold",
	"rule-ai": "gold",
	"rule-ask": "gold",
};

function entryToItem(entry: MenuEntry, badge: ReactNode): NonNullable<MenuProps["items"]>[number] {
	const Icon = entry.icon;
	return {
		key: entry.page,
		icon: <Icon />,
		title: entry.label,
		label: navLabel(entry.label, badge),
	};
}

export function ConsoleShell({
	page,
	onNavigate,
	collapsed,
	onToggleCollapse,
	connected,
	mode,
	authUser,
	modelConfigured,
	pendingApprovals,
	confirmedVulns,
	pluginPages,
	projects,
	activeProject,
	busy,
	proxyConfig,
	sessionPanel,
	onSwitchProject,
	onCreateProject,
	onManageProjects,
	onRefresh,
	onLogout,
	onSwitchLanguage,
	children,
}: ConsoleShellProps) {
	const themeMode = useThemeMode();
	const screens = Grid.useBreakpoint();
	const compact = screens.md === false;
	const [drawerOpen, setDrawerOpen] = useState(false);
	const [globalNavigation, setGlobalNavigation] = useState(false);
	const [workTarget, setWorkTarget] = useState<WorkProcessRef | null>(null);
	const [workKind, setWorkKind] = useState<WorkProcessKind>("session");
	const [addressHash, setAddressHash] = useState(() => typeof window === "undefined" ? "" : window.location.hash);
	const update = useVersionCheck();
	const hasConversations = page === "chat" && sessionPanel !== undefined;
	const showConversations = hasConversations && !globalNavigation;
	const railCollapsed = !compact && collapsed;
	const [menuOpenKeys, setMenuOpenKeys] = useState(() => navigationOpenKeys(page));
	const [popupOpenKeys, setPopupOpenKeys] = useState<string[]>([]);
	const navigationRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		setMenuOpenKeys(navigationOpenKeys(page));
		setPopupOpenKeys([]);
	}, [page, railCollapsed]);

	useEffect(() => {
		if (railCollapsed || showConversations || (compact && !drawerOpen)) return;
		if (!navigationOpenKeys(page).every((key) => menuOpenKeys.includes(key))) return;
		const selected = navigationRef.current?.querySelector<HTMLElement>(".ant-menu-item-selected");
		if (!selected?.parentElement) return;
		// Follow the submenu's changing height until the selected row is visible.
		const observer = new ResizeObserver(() => selected.scrollIntoView({ block: "nearest" }));
		observer.observe(selected.parentElement);
		return () => observer.disconnect();
	}, [page, railCollapsed, compact, drawerOpen, showConversations, menuOpenKeys]);

	useEffect(() => {
		setGlobalNavigation(false);
	}, [page]);
	useEffect(() => { setWorkTarget(null); }, [activeProject?.id]);
	useEffect(() => {
		const update = () => setAddressHash(window.location.hash);
		window.addEventListener("hashchange", update);
		return () => window.removeEventListener("hashchange", update);
	}, []);

	const badgeFor = (entry: MenuEntry): ReactNode => {
		if (entry.page === "settings.model" && !modelConfigured) {
			return (
				<Tooltip title={t("模型尚未配置")}>
					<Badge status="warning" />
				</Tooltip>
			);
		}
		const count = entry.page === "chat" ? pendingApprovals : entry.page === "vulns" ? confirmedVulns : 0;
		return count > 0 ? <Badge count={count} overflowCount={count} size="small" /> : null;
	};

	const menuItems: MenuProps["items"] = NAV_GROUPS.map((group) => {
		const Icon = group.icon;
		return {
			key: group.group,
			icon: <Icon />,
			label: <span className="console-nav-group">{t(group.group)}</span>,
			title: t(group.group),
			popupClassName: "console-navigation-popup",
			children: [
				...group.items.map((entry) =>
					entry.page === "settings.model"
						? {
								key: "settings",
								icon: <SettingOutlined />,
								title: t("设置"),
								label: navLabel(t("设置"), badgeFor(entry)),
								popupClassName: "console-navigation-popup",
								children: SETTINGS_CHILDREN.map((child) => entryToItem(child, null)),
							}
						: entryToItem(entry, badgeFor(entry)),
				),
				...(group.group === "资产与工具"
					? pluginPages.map((plugin): NonNullable<MenuProps["items"]>[number] => ({
							key: plugin.page,
							title: plugin.title,
							disabled: plugin.disabled,
							icon: plugin.iconUrl ? (
								<img className="console-nav-plugin-icon" src={plugin.iconUrl} alt="" />
							) : (
								<SettingOutlined />
							),
							label: navLabel(plugin.label, null),
						}))
					: []),
			],
		};
	});

	const onMenuClick: MenuProps["onClick"] = ({ key }) => {
		if (key === "work-process") setWorkTarget(null);
		setGlobalNavigation(false);
		onNavigate(key as SentinelPageId);
		setDrawerOpen(false);
	};

	const brand = (showTitle: boolean) => (
		<div className="console-brand">
			<span className="console-brand__mark">
				<SentinelMark size={18} />
			</span>
			{showTitle ? (
				<>
					<span className="console-brand__title">{t("全链哨兵")}</span>
					<Button
						type="text"
						size="small"
						className="console-brand__collapse"
						icon={<MenuFoldOutlined />}
						onClick={onToggleCollapse}
						aria-label={t("收起侧边栏")}
						aria-expanded={!railCollapsed}
					/>
				</>
			) : null}
		</div>
	);

	const menu = (
		<Menu
			className="console-menu"
			mode="inline"
			theme="light"
			items={menuItems}
			inlineIndent={16}
			aria-label={getLanguage() === "en" ? "Feature navigation" : "功能导航"}
			selectedKeys={[page]}
			openKeys={railCollapsed ? popupOpenKeys : menuOpenKeys}
			onOpenChange={(keys) => {
				if (railCollapsed) setPopupOpenKeys((previous) => accordionOpenKeys(keys, previous));
				else setMenuOpenKeys((previous) => accordionOpenKeys(keys, previous));
			}}
			onClick={onMenuClick}
		/>
	);

	const accountMenu: MenuProps = {
		items: [
			{ key: "who", label: authUser ?? t("未登录"), disabled: true },
			{ type: "divider" },
			{ key: "refresh", icon: <ReloadOutlined />, label: t("刷新当前页") },
			{ key: "language", icon: <TranslationOutlined />, label: t("切换语言") },
			{ key: "repo", icon: <GithubOutlined />, label: t("源码仓库") },
			...(authUser
				? [
						{ type: "divider" as const },
						{ key: "logout", icon: <LogoutOutlined />, label: t("退出登录"), danger: true },
					]
				: []),
		],
		onClick: ({ key, domEvent }) => {
			domEvent.stopPropagation();
			if (key === "refresh") onRefresh();
			if (key === "language") onSwitchLanguage(getLanguage() === "zh" ? "en" : "zh");
			if (key === "repo") window.open(PROJECT_REPOSITORY, "_blank", "noopener,noreferrer");
			if (key === "logout") onLogout();
		},
	};

	const siderFooter = (showText: boolean) => (
		<div className="console-sider-footer">
			<div className="console-sider-footer__row">
				<span className={connected ? "console-dot is-on" : "console-dot"} />
				{showText ? <span className="console-sider-footer__text">{connected ? t("已连接") : t("已断开")}</span> : null}
				{showText ? <span className="console-sider-footer__version">v{CONSOLE_VERSION}</span> : null}
				{update.result?.updateAvailable ? (
					<Tooltip
						title={`${getLanguage() === "en" ? "New version" : "发现新版本"} v${update.result.latestVersion} · ${getLanguage() === "en" ? "Open releases to update manually" : "点击查看发布页，手动更新"}`}
					>
						<Button
							className="console-version-update"
							type="text"
							size="small"
							icon={<CloudDownloadOutlined />}
							aria-label={getLanguage() === "en" ? "New version available" : "发现新版本"}
							href={PROJECT_RELEASES_URL}
							target="_blank"
							rel="noopener noreferrer"
						/>
					</Tooltip>
				) : null}
			</div>
		</div>
	);

	const sidebarContent = (
		<ConfigProvider theme={consoleThemes[themeMode].sidebar}>
			<Flex vertical className="console-sidebar">
				{showConversations ? (
					<div className="console-sidebar__switch">
						<Tooltip title={railCollapsed ? t("全部功能") : undefined} placement="right">
							<Button
								type="text"
								block
								icon={<ArrowLeftOutlined />}
								onClick={() => setGlobalNavigation(true)}
								aria-label={t("全部功能")}
							>
								{railCollapsed ? null : t("全部功能")}
							</Button>
						</Tooltip>
					</div>
				) : null}
				<div ref={navigationRef} className="console-sidebar__navigation console-sider__scroll" hidden={showConversations}>
					{!railCollapsed ? (
						<div className="console-sidebar__caption">{getLanguage() === "en" ? "Feature navigation" : "功能导航"}</div>
					) : null}
					{menu}
				</div>
				{sessionPanel ? (
					<div className="console-sidebar__sessions" hidden={!showConversations || railCollapsed}>
						<SessionPanel
							{...sessionPanel}
							onNew={() => {
								sessionPanel.onNew();
								setDrawerOpen(false);
							}}
							onSwitch={(path) => {
								sessionPanel.onSwitch(path);
								setDrawerOpen(false);
							}}
						/>
					</div>
				) : null}
				{showConversations && railCollapsed ? (
					<div className="console-sidebar__expand">
						<Tooltip title={t("展开侧边栏")} placement="right">
							<Button type="text" icon={<MessageOutlined />} onClick={onToggleCollapse} aria-label={t("展开侧边栏")} />
						</Tooltip>
					</div>
				) : null}
				{showConversations && !railCollapsed ? (
					<div className="console-sidebar__settings">
						<Button
							type="text"
							icon={<SettingOutlined />}
							onClick={() => {
								onNavigate("settings.model");
								setDrawerOpen(false);
							}}
						>
							{t("设置")}
						</Button>
					</div>
				) : null}
			</Flex>
		</ConfigProvider>
	);

	const header = (
		<Header className="console-header">
			<div className="console-header__left">
				{compact || collapsed ? (
					<Button
						type="text"
						icon={<MenuUnfoldOutlined />}
						onClick={() => (compact ? setDrawerOpen(true) : onToggleCollapse())}
						aria-label={t(compact ? "打开导航" : "展开侧边栏")}
						aria-expanded={compact ? drawerOpen : !collapsed}
					/>
				) : null}
				<ProjectSwitcher
					projects={projects}
					activeProject={activeProject}
					busy={busy}
					proxyConfig={proxyConfig}
					onSwitch={onSwitchProject}
					onCreate={onCreateProject}
					onManage={onManageProjects}
				/>
				<Divider orientation="vertical" className="console-header__divider" />
				<span className="console-header__page">
					{page.startsWith("plugin:") ? t("插件") : (PAGE_TITLES[page] ?? t("控制台"))}
				</span>
				{connected ? <Tag color={MODE_COLORS[mode]}>{SENTINEL_MODE_LABELS[mode]}</Tag> : null}
				{activeProject ? (
					<ProjectEgressIp key={activeProject.id} projectId={activeProject.id} connected={connected} />
				) : null}
			</div>
			<div className="console-header__right">
				{page === "chat" && activeProject && sessionPanel?.activeSessionId ? (
					<Button icon={<ApartmentOutlined />} onClick={() => {
						setWorkTarget({ projectId: activeProject.id, kind: "session", id: sessionPanel.activeSessionId ?? "" });
						onNavigate("work-process");
					}}>{getLanguage() === "en" ? "Work links" : "工作链路"}</Button>
				) : page === "engine" && activeProject ? (
					<Dropdown trigger={["click"]} menu={{ items: [{ key: "all", label: getLanguage() === "en" ? "All engineering runs" : "全部工程" }, ...(sessionPanel?.engines ?? []).filter((engine) => engine.projectId === activeProject.id).map((engine) => ({ key: engine.id, label: engine.name }))],
						onClick: ({ key }) => { setWorkKind("engine"); setWorkTarget(key === "all" ? null : { projectId: activeProject.id, kind: "engine", id: key }); onNavigate("work-process"); } }}>
						<Button icon={<ApartmentOutlined />}>{getLanguage() === "en" ? "Work links" : "工作链路"}</Button>
					</Dropdown>
				) : null}
				<ThemeToggle />
				<Badge
					status={connected ? "success" : "error"}
					text={<span className="console-header__conn">{connected ? t("已连接") : t("已断开")}</span>}
				/>
				<Tooltip title={t("刷新当前页")}>
					<Button type="text" icon={<ReloadOutlined />} onClick={onRefresh} aria-label={t("刷新当前页")} />
				</Tooltip>
				<Tooltip title={t("切换语言")}>
					<Button type="text" onClick={() => onSwitchLanguage(getLanguage() === "zh" ? "en" : "zh")}>
						{getLanguage() === "zh" ? "EN" : "中"}
					</Button>
				</Tooltip>
				<Dropdown menu={accountMenu} trigger={["click"]} placement="bottomRight">
					<Button type="text" className="console-account">
						<Avatar size={26} className="console-account__avatar">
							{(authUser ?? "?").slice(0, 1).toUpperCase()}
						</Avatar>
						<Text className="console-account__name">{authUser ?? t("未登录")}</Text>
					</Button>
				</Dropdown>
			</div>
		</Header>
	);

	// A report named in the address is the page: no navigation, no report center, the report and a bar to get back by.
	if (addressHash.startsWith(REPORT_PAGE_HASH)) return <ReportFullPage hash={addressHash} />;
	if (addressHash.startsWith(WORK_LINK_PAGE_HASH)) return <WorkLinkFullPage hash={addressHash} />;

	return (
		<Layout className="console-shell" style={CONSOLE_SURFACE_STYLE}>
			<a className="console-skip-link" href="#console-main-content">
				{getLanguage() === "en" ? "Skip to content" : "跳到主内容"}
			</a>
			{compact ? (
				<Drawer
					open={drawerOpen}
					onClose={() => setDrawerOpen(false)}
					placement="left"
					size={264}
					closable={false}
					rootClassName="console-drawer"
					rootStyle={CONSOLE_SURFACE_STYLE}
					styles={{ body: { padding: 0, display: "flex", flexDirection: "column" } }}
				>
					<div className="console-drawer__inner">
						<div className="console-drawer__brand">
							<span className="console-brand__mark">
								<SentinelMark size={18} />
							</span>
							<span className="console-brand__title">{t("全链哨兵")}</span>
							<Button
								type="text"
								icon={<MenuFoldOutlined />}
								onClick={() => setDrawerOpen(false)}
								aria-label={getLanguage() === "en" ? "Close navigation" : "关闭导航"}
							/>
						</div>
						{sidebarContent}
						{siderFooter(true)}
					</div>
				</Drawer>
			) : (
				<Sider
					className="console-sider"
					width={248}
					collapsedWidth={76}
					collapsed={collapsed}
					trigger={null}
					collapsible
					theme="light"
				>
					<div className="console-sider__inner">
						{brand(!collapsed)}
						{sidebarContent}
						{siderFooter(!collapsed)}
					</div>
				</Sider>
			)}

			<Layout className="console-main">
				{header}
				<Content id="console-main-content" className="console-content" tabIndex={-1} inert={compact && drawerOpen}>
					<div className="console-page">{page === "work-process" ? <PageBoundary onHome={() => onNavigate("dashboard")}><WorkProcessPage
						key={`${activeProject?.id ?? ""}:${workTarget?.kind ?? workKind}:${workTarget?.id ?? ""}`}
						projects={projects} activeProjectId={activeProject?.id ?? null} initialTarget={workTarget} initialKind={workKind}
					/></PageBoundary> : children}</div>
				</Content>
			</Layout>
		</Layout>
	);
}
