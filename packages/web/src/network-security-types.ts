/** Project-scoped outbound isolation, independent of traffic auditing. */
export interface NetworkSecurityRule {
	/** Literal IPv4/IPv6 address or CIDR; domains are deliberately not accepted. */
	cidr: string;
	protocol: "tcp" | "udp" | "any";
	/** Inclusive range, e.g. 443 or 8000-8100. Empty means all ports. */
	ports: string;
}

export interface NetworkSecurityConfig {
	enabled: boolean;
	allow: NetworkSecurityRule[];
}

export interface NetworkSecurityStatus {
	projectId: string;
	config: NetworkSecurityConfig;
	state: "disabled" | "protected" | "stopped" | "blocked";
	detail: string;
}
