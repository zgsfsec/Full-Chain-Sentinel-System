/** Project-scoped MITM centre views. */
export interface MitmConfig {
	bind: "127.0.0.1" | "0.0.0.0";
	/** Zero requests an unused port from Docker. */
	port: number;
	skipStatic: boolean;
	/** Maximum stored bytes per request or response, in MiB. */
	maxCaptureMb: number;
	maxConnections: number;
	authEnabled: boolean;
	authUsername: string;
	/** Passwords and their hashes are never returned to the browser. */
	hasPassword: boolean;
	downstream: {
		enabled: boolean;
		/** HTTP, HTTPS or SOCKS5 URL without credentials. */
		url: string;
		username: string;
		hasPassword: boolean;
	};
}

/** Project-scoped settings; omitted fields keep their saved values. */
export type MitmConfigInput = { projectId: string } & Omit<Partial<MitmConfig>, "downstream" | "hasPassword"> & {
		password?: string;
		downstream?: Partial<Omit<MitmConfig["downstream"], "hasPassword">> & {
			/** Omit or leave blank to retain; clear username to remove authentication. */
			password?: string;
		};
	};

/**
 * Hosts a project keeps out of its traffic list. `a.test.com` is that host
 * alone; `*.test.com` is every host under `test.com`, the domain itself not
 * included. The traffic is still captured; it is only not listed.
 */
export interface MitmHostFilter {
	hosts: string[];
}

export interface MitmStatus {
	project: { id: string; name: string };
	config: MitmConfig;
	state: "running" | "stopped" | "missing" | "unavailable";
	port: number | null;
	lanIps: string[];
	ca: { fingerprint: string; subject: string; expires: string } | null;
	error?: string;
}

export interface MitmStorage {
	/** Blob metadata plus database/WAL sizes; not a recursive directory scan. */
	usedBytes: number;
	freeBytes: number;
	capacityBytes: number;
	lowSpace: boolean;
	updatedAt: number;
}

export interface MitmHeader {
	n: string;
	v: string;
}

export interface MitmFlow {
	id: string;
	ts: number;
	method: string;
	scheme: string;
	host: string;
	port: number;
	path: string;
	query: string;
	status: number | null;
	durationMs: number | null;
	reqSize: number;
	respSize: number;
	error: string | null;
	note: string;
}

export interface MitmFlowPage {
	items: MitmFlow[];
	total: number;
	page: number;
	pageSize: number;
	nextCursor?: string | null;
	/** A recent count may lag new captures; rows are always queried live. */
	totalCached?: boolean;
	totalUpdatedAt?: number;
}

export interface MitmBody {
	text: string;
	encoding: "utf8" | "base64";
	size: number;
	truncated: boolean;
	captureTruncated: boolean;
}

export interface MitmFlowDetail extends MitmFlow {
	reqHeaders: MitmHeader[];
	respHeaders: MitmHeader[];
	request: MitmBody;
	response: MitmBody;
}

/** Byte offsets refer to the saved raw HTTP message, before UTF-8/Base64 encoding. */
export interface MitmBodyChunk extends MitmBody {
	available: boolean;
	offset: number;
	bytesRead: number;
	nextOffset: number | null;
}
