import { getLanguage } from "./i18n.ts";

/** Rewrite a swarm task brief for preview; the caller only replaces its text after confirmation. */
export async function optimizeTaskBrief(brief: string, signal?: AbortSignal): Promise<string> {
	const response = await fetch("/api/engines/optimize-brief", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ brief }),
		signal,
	});
	const payload = (await response.json().catch(() => null)) as { brief?: unknown; error?: unknown } | null;
	if (!response.ok) {
		const fallback =
			getLanguage() === "en" ? `Request failed (${response.status})` : `请求失败（${response.status}）`;
		throw new Error(payload && typeof payload.error === "string" ? payload.error : fallback);
	}
	if (!payload || typeof payload.brief !== "string" || !payload.brief.trim()) {
		throw new Error(getLanguage() === "en" ? "Optimization failed" : "优化失败");
	}
	return payload.brief;
}
