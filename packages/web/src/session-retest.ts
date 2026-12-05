/**
 * The findings one conversation was opened to retest.
 *
 * A retest conversation is narrower than an ordinary one: its hub tools read
 * records and report retest conclusions, and nothing that changes a record's
 * status, rating or place in the hub is mounted. That scope is stored the way
 * the preset and the mode are — as a `custom` session entry (`zg-retest`) — so
 * it travels with the conversation, survives a restart, and a reopened retest
 * still cannot rewrite the records it was asked to check.
 *
 * `null` means "not a retest conversation", which is what an absent entry
 * means too: the session runs with the ordinary hub tools.
 */

export const SESSION_RETEST_CUSTOM_TYPE = "zg-retest";

/** The finding ids one `zg-retest` entry carries; `null` clears it. */
export function sessionRetestFromEntry(data: unknown): string[] | null | undefined {
	if (data === null) return null;
	if (typeof data !== "object") return undefined;
	const ids = (data as { ids?: unknown }).ids;
	if (!Array.isArray(ids)) return undefined;
	const list = ids.filter((id): id is string => typeof id === "string" && id.length > 0);
	return list.length > 0 ? list : undefined;
}

/** The ids set by the last `zg-retest` entry on a branch; null means this is not a retest conversation. */
export function readSessionRetest(entries: readonly unknown[]): string[] | null {
	let found: string[] | null = null;
	for (const entry of entries) {
		const value = entry as { type?: string; customType?: string; data?: unknown };
		if (value.type !== "custom" || value.customType !== SESSION_RETEST_CUSTOM_TYPE) continue;
		found = sessionRetestFromEntry(value.data) ?? null;
	}
	return found;
}
