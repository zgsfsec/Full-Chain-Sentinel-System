/** Model connection tests use the same configured Pi runtime as auxiliary calls. */

import { type AuxiliaryModelConfig, completeAuxiliaryModel } from "./auxiliary-model.ts";
import { t } from "./i18n.ts";
import { DEFAULT_MODEL_API } from "./model-config.ts";
import type { SentinelTestResult } from "./protocol.ts";

const PROBE_TIMEOUT_MS = 10000;
const PROBE_MAX_TOKENS = 64;

function probePathHint(api: string): string {
	switch (api) {
		case "anthropic-messages":
			return t("Anthropic 兼容端点的 Base URL 通常是根地址，请求路径固定为 /v1/messages。");
		case "google-generative-ai":
			return t("Google 兼容端点的 Base URL 通常以 /v1beta 结尾，模型 ID 会拼进路径。");
		case "openai-responses":
			return t("OpenAI 兼容端点通常需要 Base URL 以 /v1 结尾，该协议请求 /responses。");
		case "openai-completions":
			return t("OpenAI 兼容端点通常需要 Base URL 以 /v1 结尾。");
		default:
			return "";
	}
}

export async function testModelConfig(config: AuxiliaryModelConfig): Promise<SentinelTestResult> {
	if (!config.baseUrl.trim() || !config.modelId.trim()) {
		return { ok: false, message: t("Base URL 和模型 ID 不能为空") };
	}
	const pathHint = probePathHint(config.capabilities?.api ?? DEFAULT_MODEL_API);
	const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
	let status: number | undefined;
	try {
		const reply = await completeAuxiliaryModel(config, {
			systemPrompt: "Reply with OK.",
			input: "ping",
			signal,
			maxTokens: PROBE_MAX_TOKENS,
			onResponse: (response) => {
				status = response.status;
			},
		});
		// Some reasoning models exhaust the small probe budget before emitting text.
		// Parsed output usage still proves the SDK received a model completion.
		if (!reply.content.trim() && !reply.reasoning.trim() && reply.usage.output === 0) {
			throw new Error("Pi SDK returned no model output.");
		}
		return {
			ok: true,
			message: t("连接成功：端点可用，模型 {model} 可调用。", { model: config.modelId }),
		};
	} catch (error) {
		if (signal.aborted) {
			return {
				ok: false,
				message: t("连接超时（{seconds}s）：{url}", { seconds: PROBE_TIMEOUT_MS / 1000, url: config.baseUrl }),
				detail: t("端点无响应。确认服务已启动、地址端口正确。{hint}", { hint: pathHint }),
			};
		}
		const detail = (error instanceof Error ? error.message : String(error)).slice(0, 400);
		if (/model/i.test(detail) && /not found|does not exist/i.test(detail)) {
			return {
				ok: false,
				message: t("端点可达，但模型 {model} 不存在。", { model: config.modelId }),
				detail: t("请核对模型 ID（注意大小写和版本后缀）。"),
			};
		}
		switch (status) {
			case 401:
			case 403:
				return {
					ok: false,
					message: t("认证失败（HTTP {status}）：API Key 无效或未填写。", { status }),
					detail: t("本地无鉴权端点请留空 API Key；中转服务请检查令牌。"),
				};
			case 404:
				return {
					ok: false,
					message: t("路径不存在（404）：{url}", { url: config.baseUrl }),
					detail: pathHint || detail,
				};
			default:
				return {
					ok: false,
					message:
						status !== undefined && status >= 400
							? t("端点返回错误（HTTP {status}）", { status })
							: t("连接失败：{message}", { message: detail }),
					detail,
				};
		}
	}
}
