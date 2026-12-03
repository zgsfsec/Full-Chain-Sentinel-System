/** Project-scoped outbound isolation, independent of traffic auditing. */
export interface NetworkSecurityRule {
	/** IP/CIDR, or a domain in allowlist mode. *.example.com includes the apex. */
	cidr: string;
	protocol: "tcp" | "udp" | "any";
	/** Inclusive range, e.g. 443 or 8000-8100. Empty means all ports. */
	ports: string;
}

export interface NetworkSecurityConfig {
	enabled: boolean;
	allow: NetworkSecurityRule[];
	/** private keeps the existing private-network restriction. */
	mode?: "private" | "allowlist";
	/** Includes the host and Docker peers; metadata still needs an explicit IP rule. */
	allowPrivate?: boolean;
	agentAdditions?: "auto" | "approval";
}

export interface NetworkSecurityStatus {
	projectId: string;
	config: NetworkSecurityConfig;
	state: "disabled" | "protected" | "stopped" | "blocked";
	detail: string;
	/** Pending requests and recent changes, newest first. */
	requests?: NetworkSecurityChange[];
}

export interface NetworkSecurityChange {
	id: string;
	projectId: string;
	sessionId: string;
	rule: NetworkSecurityRule;
	reason: string;
	at: number;
	state: "pending" | "approved" | "rejected" | "auto" | "blocked";
	detail?: string;
}
