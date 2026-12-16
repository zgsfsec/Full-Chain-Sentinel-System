/**
 * What the 网络工具 page exchanges with the server.
 *
 * Every tool runs inside the current project's work container, so these types
 * describe a command that ran there and what came back, never a host-side one.
 */

/** The four diagnostics the page offers. */
export const NETWORK_TOOLS = ["ping", "curl", "traceroute", "dig"] as const;

export type NetworkTool = (typeof NETWORK_TOOLS)[number];

/** What the page sends for one run. Only `tool` and `target` are always read. */
export interface NetworkToolRunInput {
	projectId: string;
	tool: string;
	/** ping / traceroute: a host name or an IP address. curl: an http(s) URL. dig: a name. */
	target: string;
	/** ping only: how many echo requests, 1 to 10. */
	count?: number;
	/** curl only: `GET` or `HEAD`. */
	method?: string;
	/** dig only: the record type, such as `A` or `MX`. */
	recordType?: string;
	/** dig only: which DNS server to ask; absent uses the container's resolver. */
	server?: string;
}

/** One run, as the page shows it: the command, what it printed, how it ended. */
export interface NetworkToolRunResult {
	tool: NetworkTool;
	/** The command line that actually ran, for the operator to read and repeat. */
	command: string;
	ok: boolean;
	exitCode: number;
	durationMs: number;
	/** stdout and stderr together, cut to a size a browser can show. */
	output: string;
	truncated: boolean;
	/** Why nothing ran (container down, tool missing, input refused), else null. */
	error: string | null;
}

/** One `地址 主机名` line the console keeps for one executor environment. */
export interface ContainerHostEntry {
	ip: string;
	host: string;
}

/** What the page shows about the container's `/etc/hosts`. */
export interface ContainerHostsView {
	projectId: string;
	container: string;
	/** False means there is nothing to read or write until the container is started. */
	running: boolean;
	/** The entries the console manages, which are also written into the container. */
	entries: ContainerHostEntry[];
	/** The whole file as it is inside the container, or null when it is not running. */
	content: string | null;
}

export interface ContainerHostsInput {
	projectId: string;
	entries: ContainerHostEntry[];
}
