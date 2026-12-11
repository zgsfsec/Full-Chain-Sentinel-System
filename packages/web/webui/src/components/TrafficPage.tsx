import { DeleteOutlined, DownloadOutlined, ReloadOutlined, SendOutlined, SettingOutlined } from "@ant-design/icons";
import { Alert, Badge, Button, DatePicker, Descriptions, Drawer, Empty, Flex, Form, Input, InputNumber, Popconfirm, Select, Space, Spin, Switch, Table, Tag, Typography } from "antd";
import { useEffect, useRef, useState } from "react";
import type { TrafficConfig, TrafficFlow, TrafficFlowDetail, TrafficFlowPage, TrafficNote, TrafficStatus } from "../../../src/traffic-types.ts";
import { webFuzzRequestFromFlow, webFuzzTarget } from "../../../src/webfuzz-target.ts";
import type { WebFuzzRequest } from "../../../src/webfuzz-types.ts";
import { getLanguage } from "../i18n.ts";
import { Page, Section } from "../ui/Page.tsx";
import { MitmRawMessage } from "./MitmPage.tsx";
import "./TrafficPage.css";

const tx = (zh: string, en: string) => getLanguage() === "en" ? en : zh;
const sizeText = (size: number) => size < 1024 ? `${size} B` : size < 1024 ** 2 ? `${(size / 1024).toFixed(1)} KiB` : size < 1024 ** 3 ? `${(size / 1024 ** 2).toFixed(1)} MiB` : `${(size / 1024 ** 3).toFixed(2)} GiB`;
/** The audit records other protocols too; only an HTTP exchange has a request to send on. */
const isHttp = (flow: Pick<TrafficFlow, "scheme">): boolean => flow.scheme === "http" || flow.scheme === "https";

export function trafficNote(note: string): TrafficNote {
	try {
		const value: unknown = JSON.parse(note);
		if (value && typeof value === "object" && "kind" in value && ["http", "websocket", "connection"].includes(String(value.kind))) return value as TrafficNote;
	} catch { /* Old or incomplete records remain viewable. */ }
	return { kind: "connection", reason: note };
}

export function trafficExportUrl(projectId: string, filter: Record<string, string>): string {
	const params = new URLSearchParams({ projectId });
	for (const [key, value] of Object.entries(filter)) if (value.trim()) params.set(key, value.trim());
	return `/api/traffic/export?${params}`;
}

/** A record as the WebFuzz page takes it. Throws what is wrong with the record when it cannot be carried over whole. */
export function trafficFlowRequest(detail: TrafficFlowDetail): WebFuzzRequest {
	const request = webFuzzRequestFromFlow(detail);
	if (!request)
		throw new Error(
			tx("报文为二进制或已截断，无法完整导入；请手动构造请求。", "The request is binary or was cut short, so it cannot be imported whole; build it by hand."),
		);
	// Where the request goes is read off its Host header there, before every send. The same reading here leaves nothing for the two to disagree about.
	return { ...request, target: webFuzzTarget(request.raw, detail.scheme === "https") };
}

async function api<T>(path: string, projectId: string, body?: object, signal?: AbortSignal): Promise<T> {
	const response = await fetch(`/api/traffic${path}${path.includes("?") ? "&" : "?"}projectId=${encodeURIComponent(projectId)}`, {
		...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, projectId }) } : {}),
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000),
	});
	const value = await response.json() as T & { error?: string };
	if (!response.ok) throw new Error(value.error ?? tx("请求失败", "Request failed"));
	return value;
}

export function TrafficDetails({ detail, projectId }: { detail: TrafficFlowDetail; projectId: string }) {
	const note = trafficNote(detail.note);
	const download = `/api/traffic/flows/${encodeURIComponent(detail.id)}`;
	const items = [
		{ key: "target", label: tx("目标", "Destination"), children: `${detail.host}:${detail.port}${detail.path}${detail.query ? `?${detail.query}` : ""}`, span: 2 },
		{ key: "time", label: tx("时间", "Time"), children: new Date(detail.ts).toLocaleString() },
		{ key: "protocol", label: tx("协议", "Protocol"), children: note.httpVersion ?? detail.scheme.toUpperCase() },
		{ key: "sent", label: tx("发送", "Sent"), children: sizeText(detail.reqSize) },
		{ key: "received", label: tx("接收", "Received"), children: sizeText(detail.respSize) },
		{ key: "duration", label: tx("持续时间", "Duration"), children: detail.durationMs === null ? "—" : `${detail.durationMs} ms` },
		{ key: "state", label: tx("状态", "State"), children: detail.status ?? note.state ?? "—" },
		...(note.source ? [{ key: "source", label: tx("来源地址", "Source address"), children: note.source }] : []),
	];
	return <Space orientation="vertical" size={16} className="traffic-detail">
		<Descriptions size="small" column={2} items={items} />
		{note.reason ? <Alert type="info" showIcon title={tx("连接记录说明", "Connection details")} description={note.reason} /> : null}
		{detail.error ? <Alert type="warning" showIcon title={detail.error} /> : null}
		{note.kind === "websocket" ? <Alert type="info" title={tx("已记录 WebSocket 握手；消息内容不保存。", "WebSocket handshake recorded. Message payloads are not stored.")} /> : null}
		{note.kind !== "connection" ? <div className="traffic-messages">
			<section className="traffic-message" aria-label={tx("请求", "Request")}>
				<Typography.Title level={5}>{tx("请求", "Request")}</Typography.Title>
				<MitmRawMessage body={detail.request} download={`${download}/request?projectId=${encodeURIComponent(projectId)}`} />
			</section>
			<section className="traffic-message" aria-label={tx("响应", "Response")}>
				<Typography.Title level={5}>{tx("响应", "Response")}</Typography.Title>
				<MitmRawMessage body={detail.response} download={`${download}/response?projectId=${encodeURIComponent(projectId)}`} />
			</section>
		</div> : <Typography.Text type="secondary">{tx("该连接仅保存元数据，不保存协议内容。字节数口径：透传 TCP 为应用字节，UDP / ICMP 为 IP 数据包字节。", "This connection stores metadata only. TCP tunnel sizes count application bytes; UDP / ICMP sizes count IP packet bytes.")}</Typography.Text>}
	</Space>;
}

export function TrafficPage({
	project,
	search = "",
	onSendToWebFuzz,
}: {
	project: { id: string; name: string } | null;
	/** The text the search opens on, as when a jump brings the operator here for one target. Read when the page opens. */
	search?: string;
	/** Hands a request to the WebFuzz page, which takes this page's place. */
	onSendToWebFuzz?: (request: WebFuzzRequest) => void;
}) {
	const projectId = project?.id ?? "";
	const [status, setStatus] = useState<TrafficStatus | null>(null);
	const [flows, setFlows] = useState<TrafficFlowPage | null>(null);
	const [filter, setFilter] = useState({ q: search, body: "", method: "", status: "", protocol: "", since: "", until: "" });
	// The search box shows the text the page opened with, which filters from the start, and what is typed after, which filters once it is asked for.
	const [text, setText] = useState(search);
	const [cursor, setCursor] = useState("");
	const [previous, setPrevious] = useState<string[]>([]);
	const [selected, setSelected] = useState<string | null>(null);
	const [checked, setChecked] = useState<string[]>([]);
	const [detail, setDetail] = useState<TrafficFlowDetail | null>(null);
	const [detailError, setDetailError] = useState("");
	const [settings, setSettings] = useState(false);
	const [draft, setDraft] = useState<TrafficConfig | null>(null);
	const [live, setLive] = useState(true);
	const [loading, setLoading] = useState(false);
	const [busy, setBusy] = useState(false);
	/** The record being read for the WebFuzz page; null while none is. */
	const [sending, setSending] = useState<string | null>(null);
	/** Why the last record could not be sent on. Of its own: a successful refresh clears `error`, and this has to stay until it is read. */
	const [sendError, setSendError] = useState("");
	const [error, setError] = useState("");
	const [revision, setRevision] = useState(0);
	const actions = useRef(new Set<AbortController>());
	useEffect(() => () => { for (const controller of actions.current) controller.abort(); }, []);
	const query = new URLSearchParams({ ...Object.fromEntries(Object.entries(filter).filter(([, value]) => value)), cursor }).toString();
	useEffect(() => {
		if (!projectId) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		const poll = async () => {
			setLoading(true);
			try {
				const [nextStatus, nextFlows] = await Promise.all([api<TrafficStatus>("", projectId, undefined, controller.signal), api<TrafficFlowPage>(`/flows?${query}`, projectId, undefined, controller.signal)]);
				if (!controller.signal.aborted) { setStatus(nextStatus); setFlows(nextFlows); setError(""); }
			} catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
			finally {
				if (!controller.signal.aborted) {
					setLoading(false);
					if (live && !cursor) timer = setTimeout(() => { if (!document.hidden) void poll(); else timer = setTimeout(() => void poll(), 5000); }, 5000);
				}
			}
		};
		void poll();
		return () => { controller.abort(); clearTimeout(timer); };
	}, [projectId, query, live, cursor, revision]);
	useEffect(() => {
		setDetail(null); setDetailError("");
		if (!selected || !projectId) return;
		const controller = new AbortController();
		void api<TrafficFlowDetail>(`/flows/${encodeURIComponent(selected)}`, projectId, undefined, controller.signal)
			.then((value) => { if (!controller.signal.aborted) setDetail(value); })
			.catch((cause: unknown) => { if (!controller.signal.aborted) setDetailError(cause instanceof Error ? cause.message : String(cause)); });
		return () => controller.abort();
	}, [projectId, selected, revision]);
	const updateFilter = (patch: Partial<typeof filter>) => { setFilter((value) => ({ ...value, ...patch })); setCursor(""); setPrevious([]); setChecked([]); };
	const mutate = async (path: string, body: object) => {
		if (busy) return;
		const controller = new AbortController(); actions.current.add(controller); setBusy(true); setError("");
		try {
			await api(path, projectId, body, controller.signal);
			if (!controller.signal.aborted) { setRevision((value) => value + 1); setSettings(false); setChecked([]); setCursor(""); setPrevious([]); if (path !== "/config") setSelected(null); }
		} catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
		finally { actions.current.delete(controller); if (!controller.signal.aborted) setBusy(false); }
	};
	/** To the WebFuzz page. A record that is not on screen yet is read first. */
	const sendToWebFuzz = async (flowId: string, detail: TrafficFlowDetail | null) => {
		const controller = new AbortController();
		actions.current.add(controller);
		setSending(flowId);
		setSendError("");
		try {
			const loaded = detail ?? (await api<TrafficFlowDetail>(`/flows/${encodeURIComponent(flowId)}`, projectId, undefined, controller.signal));
			if (!controller.signal.aborted) onSendToWebFuzz?.(trafficFlowRequest(loaded));
		} catch (cause) {
			if (!controller.signal.aborted) setSendError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			actions.current.delete(controller);
			if (!controller.signal.aborted) setSending(null);
		}
	};
	if (!project) return <Page title={tx("流量", "Traffic")}><Empty description={tx("请先创建或选择项目", "Create or select a project first")} /></Page>;
	return <Page title={tx("流量", "Traffic")} description={tx(`${project.name} 工作容器自动捕获的历史请求与连接`, `Historical requests and connections captured from ${project.name}'s work container`)} className="traffic-page"
		extra={<><Button icon={<ReloadOutlined />} onClick={() => setRevision((value) => value + 1)}>{tx("刷新", "Refresh")}</Button>
			{Object.values(filter).some((value) => value.trim()) ? <Button icon={<DownloadOutlined />} href={trafficExportUrl(projectId, filter)}>{tx("导出筛选结果", "Export filtered traffic")}</Button> : <Popconfirm title={tx("您还没有筛选，确定导出全部流量吗？", "No filters are set. Export all traffic?")} okText={tx("导出全部", "Export all")} cancelText={tx("取消", "Cancel")} onConfirm={() => { window.location.href = trafficExportUrl(projectId, filter); }}><Button icon={<DownloadOutlined />}>{tx("导出", "Export")}</Button></Popconfirm>}
			<Button icon={<SettingOutlined />} disabled={!status} onClick={() => { setDraft(status?.config ?? null); setSettings(true); }}>{tx("设置", "Settings")}</Button></>}>
		{error ? <Alert type="error" showIcon title={error} /> : null}
		{sendError ? <Alert type="error" showIcon closable title={sendError} onClose={() => setSendError("")} /> : null}
		{status?.error ? <Alert type="warning" showIcon title={tx("捕获受限，连接继续使用当前出口", "Capture degraded; connections keep using the selected egress")} description={status.error} /> : null}
		{status?.state === "legacy" ? <Alert type="info" title={tx("该项目尚未使用常驻网关，请在项目页重建容器后启用自动捕获。重建前请备份容器可写层。", "This project needs a persistent gateway. Back up its container files, then rebuild it from the Projects page.")} /> : null}
		<Section><Flex className="traffic-summary" justify="space-between" align="center" gap={16} wrap>
			<Space wrap><Badge status={status?.state === "running" ? "processing" : "default"} text={status?.state === "running" ? tx("自动记录中", "Recording automatically") : status?.state === "disabled" ? tx("已关闭记录", "Capture disabled") : tx("未在记录", "Not recording")} /><Typography.Text type="secondary">{status ? `${status.storage.flows.toLocaleString()} ${tx("条历史", "records")} · ${sizeText(status.storage.usedBytes)} / ${status.config.maxStorageGb} GiB · ${tx("保留", "Keep")} ${status.config.retentionDays} ${tx("天", "days")}` : tx("正在读取记录状态", "Loading capture status")}</Typography.Text></Space>
			<Space><Typography.Text>{tx("自动刷新", "Auto refresh")}</Typography.Text><Switch checked={live} onChange={setLive} aria-label={tx("自动刷新", "Auto refresh")} /></Space>
		</Flex></Section>
		<Section><Space wrap className="traffic-filters">
			<Input.Search allowClear placeholder={tx("搜索域名、路径或参数", "Search host, path or query")} aria-label={tx("搜索流量", "Search traffic")} value={text} onChange={(event) => setText(event.target.value)} onSearch={(q) => updateFilter({ q })} />
			<Input.Search allowClear maxLength={2048} placeholder={tx("搜索请求体或响应体", "Search request or response body")} aria-label={tx("搜索请求体或响应体", "Search request or response body")} onSearch={(body) => updateFilter({ body })} />
			<Select aria-label={tx("协议", "Protocol")} value={filter.protocol} onChange={(protocol) => updateFilter({ protocol })} options={[{ value: "", label: tx("全部协议", "All protocols") }, ...["http", "https", "tcp", "udp", "icmp"].map((value) => ({ value, label: value.toUpperCase() }))]} />
			<Select aria-label={tx("方法", "Method")} value={filter.method} onChange={(method) => updateFilter({ method })} options={[{ value: "", label: tx("全部方法", "All methods") }, ...["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "CONNECTION"].map((value) => ({ value, label: value === "CONNECTION" ? tx("连接", "Connection") : value }))]} />
			<Select aria-label={tx("状态码", "Status code")} value={filter.status} onChange={(value) => updateFilter({ status: value })} options={[{ value: "", label: tx("全部状态", "All statuses") }, ...["2xx", "3xx", "4xx", "5xx"].map((value) => ({ value, label: value })), { value: "error", label: tx("无响应或错误", "No response or error") }]} />
			<DatePicker.RangePicker showTime aria-label={tx("时间范围", "Time range")} onChange={(range) => updateFilter({ since: range?.[0] ? String(range[0].valueOf()) : "", until: range?.[1] ? String(range[1].valueOf()) : "" })} />
		</Space></Section>
		<Section extra={<Space wrap><Typography.Text type="secondary">{tx("保留 JS，过滤 CSS、图片、音视频和字体。", "Keeps JavaScript; excludes CSS, images, media and fonts.")}</Typography.Text>
			<Popconfirm title={tx("删除选中的历史记录？", "Delete selected records?")} onConfirm={() => mutate("/flows/delete", { ids: checked, confirm: true })}><Button danger icon={<DeleteOutlined />} disabled={!checked.length || busy}>{tx("删除选中", "Delete selected")} ({checked.length})</Button></Popconfirm>
			<Popconfirm title={tx("清空当前项目的全部流量历史？", "Clear all traffic history for this project?")} onConfirm={() => mutate("/clear", { confirm: true })}><Button danger disabled={busy || !status?.storage.flows}>{tx("清空历史", "Clear history")}</Button></Popconfirm>
		</Space>}>
			<Table<TrafficFlow> rowKey="id" size="small" loading={loading && !flows} dataSource={flows?.items ?? []} pagination={false} scroll={{ x: 1172 }} rowSelection={{ selectedRowKeys: checked, onChange: (keys) => setChecked(keys.map(String)) }}
				locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={status?.config.enabled ? tx("暂无匹配流量。新 HTTP/HTTPS 请求会出现在这里。", "No matching traffic. New HTTP/HTTPS requests appear here.") : tx("流量审计默认关闭，请在项目页或右上角设置中开启。", "Traffic audit is off by default. Enable it on the Projects page or in Settings.")} /> }}
				columns={[
					{ title: tx("时间", "Time"), width: 165, render: (_, row) => new Date(row.ts).toLocaleString() },
					{ title: tx("协议", "Protocol"), width: 90, render: (_, row) => <Tag>{row.scheme.toUpperCase()}</Tag> },
					{ title: tx("方法", "Method"), width: 105, render: (_, row) => row.method === "CONNECTION" ? tx("连接", "Connection") : row.method },
					{ title: tx("目标与路径", "Destination and path"), ellipsis: true, render: (_, row) => <Button className="traffic-target" type="link" onClick={() => setSelected(row.id)} title={`${row.host}:${row.port}${row.path}`}><span>{row.host}:{row.port}{row.path}{row.query ? `?${row.query}` : ""}</span></Button> },
					{ title: tx("状态", "Status"), width: 120, render: (_, row) => row.status ?? (trafficNote(row.note).reason?.includes("bypass") ? tx("旁路", "Bypassed") : trafficNote(row.note).state ?? "—") },
					{ title: tx("发送 / 接收", "Sent / received"), width: 155, render: (_, row) => `${sizeText(row.reqSize)} / ${sizeText(row.respSize)}` },
					{ title: tx("耗时", "Duration"), width: 100, render: (_, row) => row.durationMs === null ? "—" : `${row.durationMs} ms` },
					// Only an HTTP exchange has a request to send on; the other protocols leave the cell empty.
					...(onSendToWebFuzz ? [{ title: tx("操作", "Actions"), width: 172, render: (_: unknown, row: TrafficFlow) => isHttp(row) ? (
						<Button type="link" size="small" icon={<SendOutlined />} loading={sending === row.id} disabled={sending !== null} onClick={() => void sendToWebFuzz(row.id, null)}>{tx("发送到 WebFuzz", "Send to WebFuzz")}</Button>
					) : null }] : []),
				]} />
			<Flex justify="space-between" align="center" gap={12} className="traffic-pagination"><Typography.Text type="secondary">{tx(`匹配 ${flows?.total ?? 0} 条`, `${flows?.total ?? 0} matching records`)}</Typography.Text><Space>
				<Button disabled={!previous.length || busy} onClick={() => { setCursor(previous.at(-1) ?? ""); setPrevious((values) => values.slice(0, -1)); setChecked([]); }}>{tx("上一页", "Previous")}</Button>
				<Typography.Text>{previous.length + 1}</Typography.Text>
				<Button disabled={!flows?.nextCursor || busy} onClick={() => { setPrevious((values) => [...values, cursor]); setCursor(flows?.nextCursor ?? ""); setChecked([]); }}>{tx("下一页", "Next")}</Button>
			</Space></Flex>
		</Section>
		<Drawer title={tx("流量详情", "Traffic details")} open={selected !== null} onClose={() => setSelected(null)} size="min(1600px, 100vw)" destroyOnHidden
			extra={onSendToWebFuzz && detail && isHttp(detail) ? (
				<Button icon={<SendOutlined />} loading={sending === selected} disabled={sending !== null} onClick={() => void sendToWebFuzz(selected ?? "", detail)}>{tx("发送到 WebFuzz", "Send to WebFuzz")}</Button>
			) : null}>
			{detailError ? <Alert type="error" title={detailError} action={<Button onClick={() => setRevision((value) => value + 1)}>{tx("重试", "Retry")}</Button>} /> : detail ? <TrafficDetails detail={detail} projectId={projectId} /> : <Spin />}
		</Drawer>
		<Drawer title={tx("流量设置", "Traffic settings")} open={settings} onClose={() => setSettings(false)} size={480} extra={<Button type="primary" loading={busy} disabled={!draft} onClick={() => draft && void mutate("/config", draft)}>{tx("保存", "Save")}</Button>}>
			{draft ? <Form layout="vertical">
				<Form.Item label={tx("流量审计", "Traffic audit")} extra={tx("默认关闭，与项目页的开关同步。关闭后保留已有历史。", "Off by default and shared with the project switch. Existing history is retained.")}><Switch aria-label={tx("流量审计", "Traffic audit")} checked={draft.enabled} onChange={(enabled) => setDraft({ ...draft, enabled })} /></Form.Item>
				<Form.Item label={tx("记录 HTTP / HTTPS", "Record HTTP / HTTPS")} extra={tx("开启审计后默认记录，包含 JavaScript。", "Recorded when auditing is enabled, including JavaScript.")}><Switch checked={draft.enabled} disabled aria-label="HTTP / HTTPS" /></Form.Item>
				<Form.Item label={tx("记录其他协议", "Record other protocols")} extra={tx("默认关闭。开启后保存 TCP、UDP、ICMP、HTTP/3 等连接元数据，会增加存储占用。", "Off by default. Stores TCP, UDP, ICMP, HTTP/3 and other connection metadata; uses more storage.")}><Switch aria-label={tx("记录其他协议", "Record other protocols")} checked={draft.recordOtherProtocols} onChange={(recordOtherProtocols) => setDraft({ ...draft, recordOtherProtocols })} /></Form.Item>
				<Form.Item label={tx("单条请求 / 响应保存上限（MiB）", "Capture limit per request / response (MiB)")} extra={tx("超出部分不保存，完整报文继续转发。", "Excess bytes are not stored; forwarding remains complete.")}><InputNumber min={1} max={32} value={draft.maxCaptureMb} onChange={(value) => value !== null && setDraft({ ...draft, maxCaptureMb: value })} /></Form.Item>
				<Typography.Title level={5}>{tx("自动清理", "Automatic cleanup")}</Typography.Title>
				<Form.Item label={tx("超过多少天自动清理", "Delete records older than (days)")} extra={tx("默认 30 天，超期记录及无引用报文文件自动删除。", "Defaults to 30 days. Expired records and unreferenced payload files are removed.")}><InputNumber aria-label={tx("超过多少天自动清理", "Delete records older than (days)")} min={1} max={3650} value={draft.retentionDays} onChange={(value) => value !== null && setDraft({ ...draft, retentionDays: value })} /></Form.Item>
				<Form.Item label={tx("流量文件存储上限（GiB）", "Traffic storage limit (GiB)")} extra={tx("默认 10 GiB。每分钟检查，超过容量或天数任一限制时，从最旧记录开始清理，回收报文及数据库空间。", "Defaults to 10 GiB. Checked every minute; either limit removes oldest records and reclaims payload and database space.")}><InputNumber aria-label={tx("流量文件存储上限（GiB）", "Traffic storage limit (GiB)")} min={1} max={10240} value={draft.maxStorageGb} onChange={(value) => value !== null && setDraft({ ...draft, maxStorageGb: value })} /></Form.Item>
				<Alert type="info" title={tx("出口仍在代理页面设置。无法解密或捕获服务异常时允许旁路，已有连接可能需要重试。", "Configure egress on the Proxies page. Unsupported TLS and capture failures allow bypass; existing connections may need retrying.")} />
			</Form> : null}
		</Drawer>
	</Page>;
}
