import type { TrafficConfig, TrafficNote, TrafficStatus } from "../../../src/traffic-types.ts";

export const trafficConfig = {
	enabled: true,
	recordOtherProtocols: false,
	maxCaptureMb: 2,
	retentionDays: 30,
	maxStorageGb: 10,
} satisfies TrafficConfig;
export const trafficStatus = {
	projectId: "project-1",
	config: trafficConfig,
	state: "running",
	error: null,
	storage: { usedBytes: 1024, flows: 1 },
	activeConnections: 0,
} satisfies TrafficStatus;
export const trafficHttpNote = {
	kind: "http",
	httpVersion: "HTTP/2.0",
	state: "completed",
	respTruncated: true,
} satisfies TrafficNote;
export const trafficConnectionNote = {
	kind: "connection",
	source: "10.0.0.2:12345",
	state: "closed",
	reason: "non-http",
} satisfies TrafficNote;
