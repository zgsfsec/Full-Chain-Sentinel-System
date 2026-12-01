import type { MitmConfigInput, MitmStatus } from "../../../src/mitm-types.ts";

export const config = {
	projectId: "project-1",
	downstream: {
		enabled: true,
		url: "socks5://host.docker.internal:1080",
		username: "operator",
		password: "downstream-secret",
	},
} satisfies MitmConfigInput;

export const status = {
	project: { id: "project-1", name: "Project" },
	config: {
		bind: "127.0.0.1",
		port: 8080,
		skipStatic: true,
		maxCaptureMb: 2,
		maxConnections: 128,
		authEnabled: false,
		authUsername: "",
		hasPassword: false,
		downstream: { enabled: true, url: "socks5://host.docker.internal:1080", username: "operator", hasPassword: true },
	},
	state: "running",
	port: 8080,
	lanIps: [],
	ca: null,
} satisfies MitmStatus;
