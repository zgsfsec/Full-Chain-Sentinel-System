import type { AgentSession } from "@earendil-works/pi-coding-agent";

/**
 * End a session the way the SDK's own runtime does: the `session_shutdown` event
 * first, then `dispose()`.
 *
 * `AgentSession.dispose()` on its own emits no event, and the event is where
 * extensions let go of what they hold. The MCP extension closes its connections
 * only there, and a stdio server it started is a child process that lives as
 * long as its stdin stays open. So a session ended with `dispose()` alone left
 * one process behind per stdio server, for every sub-agent, task session and
 * rebuilt conversation, until the console itself exited
 * (https://github.com/zgsfsec/Full-Chain-Sentinel-System/issues/18).
 *
 * A caller that can wait should: the session is disposed once its extensions have
 * shut down, which is when a stdio server is gone. A caller that cannot may let
 * it run on with `void`: the shutdown has started by the time this returns, and
 * a session with nothing to shut down is disposed before it does.
 */
export async function disposeSession(session: AgentSession): Promise<void> {
	try {
		const runner = session.extensionRunner;
		if (runner.hasHandlers("session_shutdown")) await runner.emit({ type: "session_shutdown", reason: "quit" });
	} finally {
		session.dispose();
	}
}
