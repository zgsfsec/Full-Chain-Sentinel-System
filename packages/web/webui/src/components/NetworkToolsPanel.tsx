/**
 * 设置 → 网络工具。
 *
 * 四个测试都在当前项目的工作容器里执行，看到的是那个容器所在的网络。容器没运行时
 * 测试无从执行。容器里的 hosts 在「设置 → 系统 hosts」里单独管理。
 */

import { Alert, Button, Input, InputNumber, Segmented, Select, Space, Tag, Typography } from "antd";
import { useEffect, useState } from "react";
import {
	NETWORK_TOOLS,
	type NetworkTool,
	type NetworkToolRunResult,
} from "../../../src/network-tools-types.ts";
import { t } from "../i18n.ts";
import type { SentinelProjectInfo } from "../types.ts";
import { SettingsSection } from "../ui/Settings.tsx";

const { Text } = Typography;

const DIG_RECORD_TYPES = ["A", "AAAA", "MX", "TXT", "NS", "CNAME", "SOA", "PTR", "SRV", "CAA", "ANY"];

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

export function NetworkToolsPanel({ project }: { project: SentinelProjectInfo | null }) {
	const [tool, setTool] = useState<NetworkTool>("ping");
	const [target, setTarget] = useState("");
	const [count, setCount] = useState(4);
	const [method, setMethod] = useState<"GET" | "HEAD">("GET");
	const [recordType, setRecordType] = useState("A");
	const [server, setServer] = useState("");
	const [running, setRunning] = useState(false);
	const [result, setResult] = useState<NetworkToolRunResult | null>(null);
	const [error, setError] = useState("");

	useEffect(() => {
		// A different project is a different container: nothing from the old one is kept.
		setResult(null);
		setError("");
	}, [project?.id]);

	if (!project) {
		return (
			<Alert
				type="info"
				showIcon
				message={t("请先选择项目")}
				description={t("网络工具在当前项目的工作容器里执行，没有项目就没有容器可以测试。")}
			/>
		);
	}

	const run = async (): Promise<void> => {
		setRunning(true);
		setError("");
		try {
			const response = await fetch("/api/network-tools/run", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ projectId: project.id, tool, target, count, method, recordType, server }),
			});
			const data = (await response.json()) as NetworkToolRunResult & { error?: string };
			if (!response.ok) throw new Error(data.error ?? t("执行失败"));
			setResult(data);
		} catch (failure) {
			setResult(null);
			setError(messageOf(failure, t("执行失败")));
		} finally {
			setRunning(false);
		}
	};

	return (
		<SettingsSection
			title={t("连通性测试")}
			description={t("在当前项目的工作容器里执行，结果是那个容器所在网络看到的。")}
		>
			<Space orientation="vertical" size={12} style={{ width: "100%" }}>
				<Segmented
					value={tool}
					onChange={(value) => {
						setTool(value as NetworkTool);
						setResult(null);
						setError("");
					}}
					options={NETWORK_TOOLS.map((name) => ({ label: name, value: name }))}
				/>
				<Space wrap>
					<Input
						style={{ width: 340 }}
						value={target}
						onChange={(event) => setTarget(event.target.value)}
						onPressEnter={() => void run()}
						placeholder={
							tool === "curl"
								? t("https://example.com/api")
								: tool === "dig"
									? t("example.com")
									: t("主机名或 IP 地址")
						}
					/>
					{tool === "ping" ? (
						<Space size={4}>
							<Text type="secondary">{t("次数")}</Text>
							<InputNumber
								min={1}
								max={10}
								value={count}
								onChange={(value) => setCount(typeof value === "number" ? value : 4)}
							/>
						</Space>
					) : null}
					{tool === "curl" ? (
						<Select
							value={method}
							onChange={(value) => setMethod(value)}
							options={[{ value: "GET" }, { value: "HEAD" }]}
							style={{ width: 100 }}
						/>
					) : null}
					{tool === "dig" ? (
						<>
							<Select
								value={recordType}
								onChange={(value) => setRecordType(value)}
								options={DIG_RECORD_TYPES.map((name) => ({ value: name }))}
								style={{ width: 110 }}
							/>
							<Input
								style={{ width: 200 }}
								value={server}
								onChange={(event) => setServer(event.target.value)}
								placeholder={t("DNS 服务器（可不填）")}
							/>
						</>
					) : null}
					<Button type="primary" loading={running} disabled={!target.trim()} onClick={() => void run()}>
						{t("运行")}
					</Button>
				</Space>
				{error ? <Alert type="error" showIcon message={error} /> : null}
				{result ? (
					<div>
						<Space wrap size={8}>
							<Tag color={result.ok ? "green" : "red"}>{result.ok ? t("成功") : t("失败")}</Tag>
							<Text code>{result.command}</Text>
							<Text type="secondary">
								{t("退出码 {code}，耗时 {ms} 毫秒", { code: result.exitCode, ms: result.durationMs })}
							</Text>
						</Space>
						{result.error ? <Alert style={{ marginTop: 8 }} type="warning" showIcon message={result.error} /> : null}
						<pre style={OUTPUT_STYLE}>{result.output || t("（没有输出）")}</pre>
					</div>
				) : null}
			</Space>
		</SettingsSection>
	);
}
