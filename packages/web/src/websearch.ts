/**
 * Web-search clients: Tavily (/search, /extract, /usage) and DeepSeek
 * (/v1/tools/search, /v1/tools/fetch, /user/balance).
 *
 * Like the asset-mapping platforms, the console calls the providers itself over
 * HTTPS with the operator's key — the agent never holds the key and never
 * shells out to reach the API. Both providers are general web search engines
 * (not asset databases), so they complement FOFA/Quake/Hunter: they answer
 * "what is publicly written about this target", not "what does the internet
 * expose".
 *
 * The Tavily response shapes here were verified against the live API (2025-01):
 * /usage answers `{"key":{usage,limit,…},"account":{current_plan,plan_usage,
 * plan_limit,…}}`, where a `null` key limit means "no per-key cap beyond the
 * plan". Error codes: 401/403 bad key, 429 rate limit, 432 plan limit, 433 key
 * quota — the 4xx quota codes and 5xx are retryable on another key.
 *
 * DeepSeek's Search and Fetch APIs share the DeepSeek bearer auth and return
 * structured result lists / Markdown pages. Search and Fetch are billed per
 * successful request (not per result); 402 means insufficient balance, 429 is
 * the account QPS limit, and 408/429/5xx are retryable on another key.
 */

import { t } from "./i18n.ts";
import type { SentinelTestResult, SentinelWebSearchProvider } from "./protocol.ts";

/** Per-request ceiling. A search under load can take several seconds. */
const REQUEST_TIMEOUT_MS = 30_000;

export const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
export const TAVILY_EXTRACT_URL = "https://api.tavily.com/extract";
export const TAVILY_USAGE_URL = "https://api.tavily.com/usage";

export const DEEPSEEK_API_BASE_URL = "https://api.deepseek.com";
export const DEEPSEEK_SEARCH_URL = `${DEEPSEEK_API_BASE_URL}/v1/tools/search`;
export const DEEPSEEK_FETCH_URL = `${DEEPSEEK_API_BASE_URL}/v1/tools/fetch`;
export const DEEPSEEK_BALANCE_URL = `${DEEPSEEK_API_BASE_URL}/user/balance`;

function deepseekEndpoint(path: string): string {
	const configuredBase = process.env.TSEC_WEBSEARCH_DEEPSEEK_BASE_URL?.trim().replace(/\/+$/, "");
	return `${configuredBase || DEEPSEEK_API_BASE_URL}${path}`;
}

/** Injected for tests; the real console always uses the global fetch. */
export type WebFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Base error for both providers; `retryable` lets the tool rotate to another key. */
export class WebSearchApiError extends Error {
	readonly retryable: boolean;

	constructor(message: string, retryable: boolean) {
		super(message);
		this.name = "WebSearchApiError";
		this.retryable = retryable;
	}
}

export class TavilyError extends WebSearchApiError {
	constructor(message: string, retryable: boolean) {
		super(message, retryable);
		this.name = "TavilyError";
	}
}

export class DeepSeekError extends WebSearchApiError {
	constructor(message: string, retryable: boolean) {
		super(message, retryable);
		this.name = "DeepSeekError";
	}
}

/** One search hit, normalized. `content` is the provider's page excerpt or summary. */
export interface WebSearchHit {
	title: string;
	url: string;
	content: string;
	score: number;
	publishedDate: string;
}

export interface WebSearchResult {
	query: string;
	answer?: string;
	results: WebSearchHit[];
	raw: unknown;
	latencyMs: number;
	/** The key id that served the call, so the tool can report pool rotation. */
	keyId: string;
	provider: SentinelWebSearchProvider;
}

export interface WebSearchOptions {
	key: string;
	keyId: string;
	query: string;
	maxResults?: number;
	depth?: "basic" | "advanced";
	topic?: "general" | "news";
	days?: number;
	includeDomains?: string[];
	excludeDomains?: string[];
	searchUrl?: string;
	fetchImpl?: WebFetch;
	signal?: AbortSignal;
}

export interface WebExtractResult {
	urls: string[];
	/** One entry per URL that came back, clipped later by the tool. */
	pages: Array<{ url: string; content: string }>;
	failed: Array<{ url: string; error: string }>;
	raw: unknown;
	latencyMs: number;
	keyId: string;
	provider: SentinelWebSearchProvider;
}

export interface WebExtractOptions {
	key: string;
	keyId: string;
	urls: string[];
	depth?: "basic" | "advanced";
	extractUrl?: string;
	fetchImpl?: WebFetch;
	signal?: AbortSignal;
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** One HTTP call with the request timeout combined with the caller's abort. */
async function request(
	fetchImpl: WebFetch,
	url: string,
	init: RequestInit,
	signal?: AbortSignal,
): Promise<{ status: number; body: string }> {
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	let response: Response;
	try {
		response = await fetchImpl(url, { ...init, signal: combined });
	} catch (error) {
		if (signal?.aborted) throw new WebSearchApiError(t("已取消"), false);
		const reason = timeout.aborted
			? t("请求超时（{seconds} 秒）", { seconds: REQUEST_TIMEOUT_MS / 1000 })
			: t("网络错误");
		const detail = error instanceof Error ? error.message : String(error);
		throw new WebSearchApiError(t("{reason}：{detail}", { reason, detail }), true);
	}
	const body = await response.text().catch(() => "");
	return { status: response.status, body };
}

function parseJson(body: string, status: number): Record<string, unknown> {
	if (!body.trim()) {
		throw new WebSearchApiError(t("接口返回空响应（HTTP {status}）", { status }), status >= 500 || status === 429);
	}
	try {
		const parsed = JSON.parse(body) as unknown;
		if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
	} catch {
		// fall through to the status-based message
	}
	throw new WebSearchApiError(
		t("接口返回的不是 JSON（HTTP {status}）：{body}", { status, body: body.slice(0, 120) }),
		status >= 500,
	);
}

/** Map an HTTP failure to a Chinese message; quota codes retry on another key. */
function httpError(status: number): TavilyError {
	if (status === 401 || status === 403) return new TavilyError(t("API Key 无效或已过期（HTTP 401）"), false);
	if (status === 429) return new TavilyError(t("请求过于频繁（HTTP 429）"), true);
	if (status === 432) return new TavilyError(t("套餐额度已用尽（HTTP 432）"), true);
	if (status === 433) return new TavilyError(t("该 Key 的搜索额度已用尽（HTTP 433）"), true);
	return new TavilyError(t("接口错误（HTTP {status}）", { status }), status >= 500);
}

function clampMaxResults(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 5;
	return Math.min(Math.max(Math.round(value), 1), 20);
}

function cleanDomains(value: string[] | undefined): string[] {
	return (value ?? []).map((domain) => domain.trim()).filter((domain) => domain.length > 0);
}

export async function searchWeb(options: WebSearchOptions): Promise<WebSearchResult> {
	const started = Date.now();
	const { status, body } = await request(
		options.fetchImpl ?? fetch,
		options.searchUrl ?? TAVILY_SEARCH_URL,
		{
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${options.key}` },
			body: JSON.stringify({
				query: options.query,
				max_results: clampMaxResults(options.maxResults),
				search_depth: options.depth === "advanced" ? "advanced" : "basic",
				topic: options.topic === "news" ? "news" : "general",
				...(options.topic === "news" && typeof options.days === "number" ? { days: Math.round(options.days) } : {}),
				...(cleanDomains(options.includeDomains).length > 0
					? { include_domains: cleanDomains(options.includeDomains) }
					: {}),
				...(cleanDomains(options.excludeDomains).length > 0
					? { exclude_domains: cleanDomains(options.excludeDomains) }
					: {}),
			}),
		},
		options.signal,
	);
	if (status !== 200) throw httpError(status);
	const data = parseJson(body, status);
	const rows = Array.isArray(data.results) ? data.results : [];
	const results = rows.map((row) => {
		const hit = (row ?? {}) as Record<string, unknown>;
		return {
			title: text(hit.title),
			url: text(hit.url),
			content: text(hit.content),
			score: typeof hit.score === "number" ? hit.score : 0,
			publishedDate: text(hit.published_date),
		};
	});
	const answer = text(data.answer);
	return {
		query: text(data.query) || options.query,
		...(answer ? { answer } : {}),
		results,
		raw: data,
		latencyMs: Date.now() - started,
		keyId: options.keyId,
		provider: "tavily",
	};
}

function normalizeExtractUrls(urls: string[]): string[] {
	return urls
		.map((url) => url.trim())
		.filter((url) => /^https?:\/\//i.test(url))
		.slice(0, 10);
}

export async function extractWeb(options: WebExtractOptions): Promise<WebExtractResult> {
	const urls = normalizeExtractUrls(options.urls);
	if (urls.length === 0) throw new TavilyError(t("urls 必须是 1-10 个 http(s) 地址"), false);
	const started = Date.now();
	const { status, body } = await request(
		options.fetchImpl ?? fetch,
		options.extractUrl ?? TAVILY_EXTRACT_URL,
		{
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${options.key}` },
			body: JSON.stringify({ urls, extract_depth: options.depth === "advanced" ? "advanced" : "basic" }),
		},
		options.signal,
	);
	if (status !== 200) throw httpError(status);
	const data = parseJson(body, status);
	const pages: Array<{ url: string; content: string }> = [];
	for (const row of Array.isArray(data.results) ? data.results : []) {
		const hit = (row ?? {}) as Record<string, unknown>;
		const url = text(hit.url);
		const content = text(hit.raw_content);
		if (url && content) pages.push({ url, content });
	}
	const failed: Array<{ url: string; error: string }> = [];
	for (const row of Array.isArray(data.failed_results) ? data.failed_results : []) {
		const hit = (row ?? {}) as Record<string, unknown>;
		const url = text(hit.url);
		if (url) failed.push({ url, error: text(hit.error) || t("抓取失败") });
	}
	return { urls, pages, failed, raw: data, latencyMs: Date.now() - started, keyId: options.keyId, provider: "tavily" };
}

/** What /usage reports for one key, normalized. */
export interface TavilyKeyUsage {
	plan: string;
	/** Credits used / cap; `null` limit means unlimited. */
	keyUsed: number;
	keyLimit: number | null;
	planUsed: number;
	planLimit: number | null;
}

export interface TavilyUsageOptions {
	key: string;
	usageUrl?: string;
	fetchImpl?: WebFetch;
	signal?: AbortSignal;
}

export async function tavilyUsage(options: TavilyUsageOptions): Promise<TavilyKeyUsage> {
	const { status, body } = await request(
		options.fetchImpl ?? fetch,
		options.usageUrl ?? TAVILY_USAGE_URL,
		{ method: "GET", headers: { authorization: `Bearer ${options.key}` } },
		options.signal,
	);
	if (status !== 200) throw httpError(status);
	const data = parseJson(body, status);
	const key = (data.key ?? {}) as Record<string, unknown>;
	const account = (data.account ?? {}) as Record<string, unknown>;
	const asNumber = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
	const asLimit = (value: unknown): number | null =>
		typeof value === "number" && Number.isFinite(value) ? value : null;
	return {
		plan: text(account.current_plan) || t("未知套餐"),
		keyUsed: asNumber(key.usage),
		keyLimit: asLimit(key.limit),
		planUsed: asNumber(account.plan_usage),
		planLimit: asLimit(account.plan_limit),
	};
}

/**
 * Credits left for one key: the tighter of the key's own cap and the plan cap.
 * A null cap on both sides reads as unlimited, which the pool sorts last among
 * equals but treats as usable.
 */
export function usageRemaining(usage: TavilyKeyUsage): number | null {
	const keyLeft = usage.keyLimit === null ? null : Math.max(0, usage.keyLimit - usage.keyUsed);
	const planLeft = usage.planLimit === null ? null : Math.max(0, usage.planLimit - usage.planUsed);
	if (keyLeft === null && planLeft === null) return null;
	if (keyLeft === null) return planLeft;
	if (planLeft === null) return keyLeft;
	return Math.min(keyLeft, planLeft);
}

/** Probe one key: does it work, and what does the account have left. */
export async function probeTavilyKey(
	options: TavilyUsageOptions,
): Promise<SentinelTestResult & { usage?: TavilyKeyUsage }> {
	const usage = await tavilyUsage(options);
	const left = usageRemaining(usage);
	const quota = `${t("套餐 {plan} · 本套餐已用 {used}", { plan: usage.plan, used: usage.planUsed })}${
		usage.planLimit === null ? "" : ` / ${usage.planLimit}`
	}${left === null ? "" : t(" · 剩余 {left}", { left })}`;
	return { ok: true, message: t("Tavily 连接正常（{quota}）", { quota }), usage };
}

// ---------------------------------------------------------------------------
// DeepSeek Search / Fetch / Balance
// ---------------------------------------------------------------------------

export interface DeepSeekSearchOptions {
	key: string;
	keyId: string;
	query: string;
	maxResults?: number;
	topic?: "general" | "news";
	days?: number;
	includeDomains?: string[];
	excludeDomains?: string[];
	searchUrl?: string;
	fetchImpl?: WebFetch;
	signal?: AbortSignal;
}

export interface DeepSeekFetchOptions {
	key: string;
	keyId: string;
	urls: string[];
	fetchUrl?: string;
	fetchImpl?: WebFetch;
	signal?: AbortSignal;
}

export interface DeepSeekBalanceInfo {
	currency: string;
	total: string;
	granted: string;
	toppedUp: string;
}

export interface DeepSeekBalance {
	available: boolean;
	infos: DeepSeekBalanceInfo[];
}

export interface DeepSeekBalanceOptions {
	key: string;
	balanceUrl?: string;
	fetchImpl?: WebFetch;
	signal?: AbortSignal;
}

function parseApiErrorMessage(body: string): string {
	try {
		const parsed = JSON.parse(body) as { error?: { message?: unknown } };
		return typeof parsed.error?.message === "string" ? parsed.error.message.trim() : "";
	} catch {
		return "";
	}
}

/** Map a DeepSeek HTTP failure; balance/QPS/transient errors may rotate another key. */
function deepseekHttpError(status: number, body = ""): DeepSeekError {
	const apiMessage = parseApiErrorMessage(body);
	const detail = apiMessage ? `：${apiMessage}` : "";
	if (status === 400) return new DeepSeekError(t("请求参数错误（HTTP {status}）{detail}", { status, detail }), false);
	if (status === 401) return new DeepSeekError(t("API Key 无效或已过期（HTTP 401）"), false);
	if (status === 402) return new DeepSeekError(t("账号余额不足（HTTP 402）"), true);
	if (status === 403) return new DeepSeekError(t("Fetch 请求被安全策略拒绝（HTTP 403）"), false);
	if (status === 404) return new DeepSeekError(t("未能获取可用的网页内容（HTTP 404）"), false);
	if (status === 408) return new DeepSeekError(t("读取请求体超时（HTTP 408）"), true);
	if (status === 413) return new DeepSeekError(t("请求体超过大小限制（HTTP 413）"), false);
	if (status === 429) return new DeepSeekError(t("请求过于频繁（HTTP 429）"), true);
	return new DeepSeekError(t("接口错误（HTTP {status}）", { status }), status >= 500);
}

function clampDeepSeekCount(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 5;
	return Math.min(Math.max(Math.round(value), 1), 50);
}

/** DeepSeek supports site:/OR/-site: operators in the query and after:<date>. */
function deepseekQuery(
	query: string,
	options: Pick<DeepSeekSearchOptions, "includeDomains" | "excludeDomains" | "topic" | "days">,
): string {
	const parts = [query.trim()];
	const includes = cleanDomains(options.includeDomains).map((domain) => `site:${domain}`);
	if (includes.length > 0) parts.push(includes.length === 1 ? includes[0]! : includes.join(" OR "));
	for (const domain of cleanDomains(options.excludeDomains)) parts.push(`-site:${domain}`);
	if (
		options.topic === "news" &&
		typeof options.days === "number" &&
		Number.isFinite(options.days) &&
		options.days >= 1
	) {
		const since = new Date(Date.now() - Math.round(options.days) * 86_400_000);
		parts.push(`after:${since.toISOString().slice(0, 10)}`);
	}
	return parts.join(" ");
}

export async function deepseekSearchWeb(options: DeepSeekSearchOptions): Promise<WebSearchResult> {
	const started = Date.now();
	const { status, body } = await request(
		options.fetchImpl ?? fetch,
		options.searchUrl ?? deepseekEndpoint("/v1/tools/search"),
		{
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${options.key}` },
			body: JSON.stringify({
				query: deepseekQuery(options.query, options),
				count: clampDeepSeekCount(options.maxResults),
				need_content: false,
			}),
		},
		options.signal,
	);
	if (status !== 200) throw deepseekHttpError(status, body);
	const data = parseJson(body, status);
	const rows = Array.isArray(data.results) ? data.results : [];
	const results = rows.map((row) => {
		const hit = (row ?? {}) as Record<string, unknown>;
		return {
			title: text(hit.title),
			url: text(hit.url),
			// DeepSeek returns summary for model reading; fall back to snippet/content.
			content: text(hit.summary) || text(hit.snippet) || text(hit.content),
			score: typeof hit.rerank_score === "number" ? hit.rerank_score : 0,
			publishedDate: text(hit.date),
		};
	});
	return {
		query: options.query,
		results,
		raw: data,
		latencyMs: Date.now() - started,
		keyId: options.keyId,
		provider: "deepseek",
	};
}

export async function deepseekFetchWeb(options: DeepSeekFetchOptions): Promise<WebExtractResult> {
	const urls = normalizeExtractUrls(options.urls);
	if (urls.length === 0) throw new DeepSeekError(t("urls 必须是 1-10 个 http(s) 地址"), false);
	const started = Date.now();
	const pages: Array<{ url: string; content: string }> = [];
	const failed: Array<{ url: string; error: string }> = [];
	const raw: Array<{ url: string; response?: unknown; error?: string }> = [];
	const fetchImpl = options.fetchImpl ?? fetch;
	for (const url of urls) {
		const { status, body } = await request(
			fetchImpl,
			options.fetchUrl ?? deepseekEndpoint("/v1/tools/fetch"),
			{
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${options.key}` },
				body: JSON.stringify({ url }),
			},
			options.signal,
		);
		if (status !== 200) {
			// Blocked / unavailable / invalid URLs are per-URL failures; auth, balance,
			// rate-limit and upstream errors bubble up so key rotation can retry.
			if (status === 400 || status === 403 || status === 404) {
				const error = deepseekHttpError(status, body).message;
				failed.push({ url, error });
				raw.push({ url, error });
				continue;
			}
			throw deepseekHttpError(status, body);
		}
		const data = parseJson(body, status);
		const content = text(data.content);
		raw.push({ url, response: data });
		if (!content) {
			failed.push({ url, error: t("未能获取可用的网页内容") });
			continue;
		}
		pages.push({ url, content });
	}
	return {
		urls,
		pages,
		failed,
		raw,
		latencyMs: Date.now() - started,
		keyId: options.keyId,
		provider: "deepseek",
	};
}

export async function deepseekBalance(options: DeepSeekBalanceOptions): Promise<DeepSeekBalance> {
	const { status, body } = await request(
		options.fetchImpl ?? fetch,
		options.balanceUrl ?? deepseekEndpoint("/user/balance"),
		{ method: "GET", headers: { authorization: `Bearer ${options.key}` } },
		options.signal,
	);
	if (status !== 200) throw deepseekHttpError(status, body);
	const data = parseJson(body, status);
	const rows = Array.isArray(data.balance_infos) ? data.balance_infos : [];
	const infos = rows.map((row) => {
		const hit = (row ?? {}) as Record<string, unknown>;
		return {
			currency: text(hit.currency),
			total: text(hit.total_balance),
			granted: text(hit.granted_balance),
			toppedUp: text(hit.topped_up_balance),
		};
	});
	return { available: data.is_available !== false, infos };
}

export function deepSeekBalanceLabel(balance: DeepSeekBalance): string {
	const totals = balance.infos
		.filter((info) => info.currency || info.total)
		.map((info) => `${info.total || "0"}${info.currency ? ` ${info.currency}` : ""}`);
	return totals.length > 0 ? t("余额 {balance}", { balance: totals.join(" · ") }) : "";
}

/** Probe one DeepSeek key through the balance endpoint and report its balance. */
export async function probeDeepSeekKey(
	options: DeepSeekBalanceOptions,
): Promise<SentinelTestResult & { balance?: DeepSeekBalance }> {
	const balance = await deepseekBalance(options);
	const label = deepSeekBalanceLabel(balance);
	const message = !balance.available
		? t("DeepSeek 连接正常，但账户余额不足{quota}", { quota: label ? `（${label}）` : "" })
		: label
			? t("DeepSeek 连接正常（{quota}）", { quota: label })
			: t("DeepSeek 连接正常");
	return { ok: true, message, balance };
}
