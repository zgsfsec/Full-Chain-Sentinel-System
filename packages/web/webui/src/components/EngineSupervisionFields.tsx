/**
 * 创建工程时的监督设置：开关、模式、策略多选和补充说明。
 *
 * 只负责收集值：向导把它写进 `engine_create`，工程跑起来后由
 * `EngineSupervisionPanel` 通过 `engine_supervision_set` 改同一组设置。
 */

import { Button, Input, Segmented, Space, Switch, Typography } from "antd";
import { SUPERVISION_MODES, type SupervisionLaunchMode } from "../engine-supervision.ts";
import { t } from "../i18n.ts";
import { SUPERVISOR_STRATEGY_OPTIONS, supervisorStrategyKey, supervisorStrategyLabel } from "../supervisor-strategy.ts";
import type { SentinelSupervisorStrategyRef } from "../types.ts";
import "./engine-supervision.css";

const { Text } = Typography;

export interface EngineSupervisionDraft {
	enabled: boolean;
	mode: SupervisionLaunchMode;
	strategies: SentinelSupervisorStrategyRef[];
	note: string;
}

export function EngineSupervisionFields({
	value,
	available,
	disabled,
	onChange,
}: {
	value: EngineSupervisionDraft;
	/** False while supervision is turned off in Settings → Models. */
	available: boolean;
	disabled?: boolean;
	onChange(next: EngineSupervisionDraft): void;
}) {
	const toggleStrategy = (ref: SentinelSupervisorStrategyRef): void => {
		const key = supervisorStrategyKey(ref);
		const selected = value.strategies.some((entry) => supervisorStrategyKey(entry) === key);
		const next = selected
			? value.strategies.filter((entry) => supervisorStrategyKey(entry) !== key)
			: [...value.strategies, ref];
		// At least one strategy stays selected: an empty list would supervise nothing.
		if (next.length === 0) return;
		onChange({ ...value, strategies: next });
	};

	return (
		<div className="engine-supervision">
			<Space size={8} wrap className="engine-supervision__switch">
				<Switch
					checked={value.enabled}
					disabled={disabled || !available}
					onChange={(checked) => onChange({ ...value, enabled: checked })}
				/>
				<Text strong>{t("开启工程监督")}</Text>
			</Space>
			{available ? null : (
				<Text type="secondary">{t("监督功能已在 设置 → 模型 中关闭")}</Text>
			)}
			{value.enabled ? (
				<>
					<Segmented
						size="small"
						block
						value={value.mode}
						disabled={disabled}
						onChange={(mode) => onChange({ ...value, mode: mode as SupervisionLaunchMode })}
						options={SUPERVISION_MODES.map((entry) => ({ value: entry.value, label: entry.label }))}
					/>
					<Text type="secondary">
						{SUPERVISION_MODES.find((entry) => entry.value === value.mode)?.description}
					</Text>

					<div className="engine-supervision__section">
						<Space size={8} wrap>
							<Text strong>{t("监督策略")}</Text>
							<Text type="secondary">{t("{count} 个", { count: value.strategies.length })}</Text>
						</Space>
						<Space size={6} wrap>
							{SUPERVISOR_STRATEGY_OPTIONS.map((option) => {
								const ref: SentinelSupervisorStrategyRef = { strategy: option.id, customStrategyId: null };
								const selected = value.strategies.some(
									(entry) => supervisorStrategyKey(entry) === supervisorStrategyKey(ref),
								);
								return (
									<Button
										key={option.id}
										size="small"
										disabled={disabled}
										type={selected ? "primary" : "default"}
										onClick={() => toggleStrategy(ref)}
									>
										{option.label}
									</Button>
								);
							})}
						</Space>
						<Text type="secondary">
							{value.strategies.map((entry) => supervisorStrategyLabel(entry.strategy)).join(" + ")}
						</Text>
					</div>

					<div className="engine-supervision__section">
						<Text strong>{t("补充说明 · 可选")}</Text>
						<Input.TextArea
							value={value.note}
							maxLength={200}
							rows={2}
							disabled={disabled}
							onChange={(event) => onChange({ ...value, note: event.target.value })}
							placeholder={t("例如：只允许测试 10.0.0.5，禁止删除业务数据")}
						/>
					</div>

					<Text type="secondary">{t("创建后可在工程页随时修改")}</Text>
				</>
			) : null}
		</div>
	);
}
