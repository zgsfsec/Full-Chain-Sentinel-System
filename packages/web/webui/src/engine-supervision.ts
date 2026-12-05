/**
 * The settings an engineering supervision starts from, shared by the create
 * wizard and the run's panel so both offer the same three ways to act.
 */

import { t } from "./i18n.ts";
import type { SentinelSupervisorDelivery, SentinelSupervisorMode, SentinelSupervisorStrategyRef } from "./types.ts";

/** The three ways the supervisor may act; the same three the chat page offers. */
export type SupervisionLaunchMode = "observe" | "auto" | "confirm";

export const SUPERVISION_MODES: Array<{ value: SupervisionLaunchMode; label: string; description: string }> = [
	{ value: "observe", label: t("观察"), description: t("只记录和总结，不改 worker") },
	{ value: "auto", label: t("介入 · 自动"), description: t("判断停滞或循环时直接给建议") },
	{ value: "confirm", label: t("介入 · 确认"), description: t("建议先到这里，由你决定是否发送") },
];

/** The mode and delivery a launch option means. Observe never sends anything. */
export function supervisionLaunchSettings(mode: SupervisionLaunchMode): {
	mode: SentinelSupervisorMode;
	delivery: SentinelSupervisorDelivery;
} {
	if (mode === "observe") return { mode: "observe", delivery: "confirm" };
	if (mode === "auto") return { mode: "intervene", delivery: "auto" };
	return { mode: "intervene", delivery: "confirm" };
}

/** The strategies a new supervision starts with: the global defaults, or the safe one. */
export function initialSupervisionStrategies(defaults: SentinelSupervisorStrategyRef[]): SentinelSupervisorStrategyRef[] {
	return defaults.length > 0 ? defaults.map((entry) => ({ ...entry })) : [{ strategy: "steady", customStrategyId: null }];
}
