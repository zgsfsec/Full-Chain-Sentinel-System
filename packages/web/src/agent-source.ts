/**
 * How a stored record says which agent produced it. The console shows these
 * labels as they are and translates them by prefix, so the wording is part of
 * the stored data: records written before Swarm name a task, later ones a member.
 */

/** The source label of a Swarm member's conversation, e.g. `工程成员「@recon」`. */
export function memberSourceLabel(title: string): string {
	return `工程成员「${title}」`;
}

/** The member, or the task of a record from before Swarm, that a source label names. */
export function sourceLabelName(source: string): { kind: "member" | "legacy-task"; name: string } | undefined {
	const match = /^工程(成员|任务)「(.+)」$/.exec(source);
	if (!match) return undefined;
	return { kind: match[1] === "成员" ? "member" : "legacy-task", name: match[2] ?? "" };
}
