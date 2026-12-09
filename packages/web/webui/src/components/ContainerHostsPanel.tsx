/**
 * 设置 → 系统 hosts。
 *
 * 写的是当前项目工作容器里的 `/etc/hosts`，不是控制台所在机器的。容器没运行时
 * 记录可以先存下来，下次容器启动时由控制台写进去。
 */

import { Alert, Button, Input, Space, Typography } from "antd";
import { useEffect, useRef, useState } from "react";
import type { ContainerHostEntry, ContainerHostsView } from "../../../src/network-tools-types.ts";
import { t } from "../i18n.ts";
import type { SentinelProjectInfo } from "../types.ts";
import { SettingsNote, SettingsSection } from "../ui/Settings.tsx";

const { Text } = Typography;

const OUTPUT_STYLE: React.CSSProperties = {
	margin: "8px 0 0",
	padding: 12,
	maxHeight: 420,
	overflow: "auto",
	background: "var(--sentinel-code-bg, #f6f7f9)",
	borderRadius: 6,
	fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
	fontSize: 12,
	lineHeight: 1.6,
	whiteSpace: "pre-wrap",
	wordBreak: "break-all",
};

function messageOf(failure: unknown, fallback: string): string {
	return failure instanceof Error ? failure.message : fallback;
}

export function ContainerHostsPanel({ project }: { project: SentinelProjectInfo | null }) {
	const [view, setView] = useState<ContainerHostsView | null>(null);
	const [entries, setEntries] = useState<ContainerHostEntry[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [saved, setSaved] = useState("");
	const life = useRef(new AbortController());

	const load = async (): Promise<void> => {
		if (!project) return;
		const signal = life.current.signal;
		setBusy(true);
		setError("");
		setSaved("");
		try {
			const response = await fetch(`/api/network-tools/hosts?projectId=${encodeURIComponent(project.id)}`, { signal });
			const data = (await response.json()) as ContainerHostsView & { error?: string };
			if (!response.ok) throw new Error(data.error ?? t("读取 hosts 失败"));
			if (signal.aborted || data.projectId !== project.id) return;
			setView(data);
			setEntries(data.entries);
		} catch (failure) {
			if (!signal.aborted) setError(messageOf(failure, t("读取 hosts 失败")));
		} finally {
			if (!signal.aborted) setBusy(false);
		}
	};

	useEffect(() => {
		life.current = new AbortController();
		// A different project is a different container: nothing from the old one is kept.
		setView(null);
		setEntries([]);
		void load();
		return () => life.current.abort();
	}, [project?.id]);

	if (!project) {
		return (
			<Alert
				type="info"
				showIcon
				message={t("请先选择项目")}
				description={t("hosts 写在当前项目的工作容器里，没有项目就没有容器可以写。")}
			/>
		);
	}

	const save = async (): Promise<void> => {
		setBusy(true);
		setError("");
		setSaved("");
		try {
			const response = await fetch("/api/network-tools/hosts", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ projectId: project.id, entries }),
			});
			const data = (await response.json()) as ContainerHostsView & { error?: string };
			if (!response.ok) throw new Error(data.error ?? t("保存 hosts 失败"));
			setView(data);
			setEntries(data.entries);
			setSaved(data.running ? t("已写入容器") : t("已保存，容器启动时自动写入"));
		} catch (failure) {
			setError(messageOf(failure, t("保存 hosts 失败")));
		} finally {
			setBusy(false);
		}
	};

	return (
		<SettingsSection
			title={t("系统 hosts")}
			description={t("写在容器里的 /etc/hosts；容器每次启动都会由控制台重新写入。")}
			extra={
				<Button onClick={() => void load()} loading={busy}>
					{t("刷新")}
				</Button>
			}
		>
			<Space orientation="vertical" size={12} style={{ width: "100%" }}>
				{error ? <Alert type="error" showIcon message={error} /> : null}
				{view && !view.running ? (
					<Alert
						type="warning"
						showIcon
						message={t("项目容器未运行")}
						description={t("记录可以先保存，容器启动时会自动写进去。")}
					/>
				) : null}
				{entries.map((entry, index) => (
					// Keyed by position on purpose: a key built from the row's own content
					// changes on every keystroke, which makes React rebuild the row and
					// drops the caret out of the field being typed into.
					<Space key={index} wrap>
						<Input
							style={{ width: 200 }}
							value={entry.ip}
							placeholder={t("IP 地址")}
							onChange={(event) =>
								setEntries((current) =>
									current.map((item, position) =>
										position === index ? { ...item, ip: event.target.value } : item,
									),
								)
							}
						/>
						<Input
							style={{ width: 260 }}
							value={entry.host}
							placeholder={t("主机名")}
							onChange={(event) =>
								setEntries((current) =>
									current.map((item, position) =>
										position === index ? { ...item, host: event.target.value } : item,
									),
								)
							}
						/>
						<Button onClick={() => setEntries((current) => current.filter((_, position) => position !== index))}>
							{t("删除")}
						</Button>
					</Space>
				))}
				<Space wrap>
					<Button onClick={() => setEntries((current) => [...current, { ip: "", host: "" }])}>
						{t("添加一行")}
					</Button>
					<Button type="primary" loading={busy} onClick={() => void save()}>
						{t("保存并应用")}
					</Button>
					{saved ? <Text type="secondary">{saved}</Text> : null}
				</Space>
				<SettingsNote>
					{t("只改控制台自己标记的那一段，容器里原有的其它行保持不变；容器重建或重启后由控制台补回。")}
				</SettingsNote>
				{view?.content ? (
					<>
						<Text strong>{t("容器当前的 /etc/hosts")}</Text>
						<pre style={OUTPUT_STYLE}>{view.content}</pre>
					</>
				) : null}
			</Space>
		</SettingsSection>
	);
}
