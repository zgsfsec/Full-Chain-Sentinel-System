import type { SentinelVulnPoc } from "../src/protocol.ts";

export const fixturePoc: SentinelVulnPoc = {
	filename: "poc.sh",
	script: "#!/bin/sh\nprintf 'fixture proof\\n'\n",
	command: "sh poc.sh",
	successCriteria: "prints fixture proof",
	output: "fixture proof\n",
};
