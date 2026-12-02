import type { MitmFlow, MitmFlowDetail, MitmFlowPage } from "./mitm-types.ts";

export interface TrafficConfig {
	enabled: boolean;
	/** HTTP/HTTPS are always recorded when enabled; other protocols are opt-in. */
	recordOtherProtocols: boolean;
	maxCaptureMb: number;
	retentionDays: number;
	maxStorageGb: number;
}

export interface TrafficNote {
	kind: "http" | "websocket" | "connection";
	source?: string;
	httpVersion?: string;
	state?: string;
	reason?: string;
	reqTruncated?: boolean;
	respTruncated?: boolean;
}

export interface TrafficStatus {
	projectId: string;
	config: TrafficConfig;
	state: "running" | "disabled" | "stopped" | "unavailable" | "legacy";
	error: string | null;
	storage: { usedBytes: number; flows: number };
	activeConnections: number;
}

export type TrafficFlow = MitmFlow;
export type TrafficFlowDetail = MitmFlowDetail;
export type TrafficFlowPage = MitmFlowPage;
