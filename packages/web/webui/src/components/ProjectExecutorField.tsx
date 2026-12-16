import { Alert, Form, Select } from "antd";
import { t } from "../i18n.ts";
import type { SentinelExecutorInfo } from "../types.ts";

/** The sentinel option that asks the server to create a dedicated executor with the project. */
export const NEW_EXECUTOR = "__new__";

/** Choose an existing executor for a new project, or leave it with one of its own. */
export function ProjectExecutorField({
	executors,
	value,
	disabled,
	onChange,
}: {
	executors: SentinelExecutorInfo[];
	value: string;
	disabled: boolean;
	onChange: (value: string) => void;
}) {
	const list = Array.isArray(executors) ? executors : [];
	return (
		<>
			<Form.Item
				label={t("执行器")}
				extra={t("关联已有执行器会与其中的项目共享容器、代理与出网策略；保持独立则随项目自动创建专属执行器。")}
			>
				<Select<string>
					aria-label={t("执行器")}
					style={{ width: "100%" }}
					disabled={disabled}
					value={value}
					options={[
						{ value: NEW_EXECUTOR, label: t("新建独立执行器（推荐）") },
						...list.map((executor) => ({
							value: executor.id,
							label: t("{name}（{count} 个项目）", { name: executor.name, count: executor.projectCount }),
						})),
					]}
					onChange={onChange}
				/>
			</Form.Item>
			{value !== NEW_EXECUTOR ? (
				<Alert
					type="info"
					showIcon
					title={t("代理、出口 IP、流量审计、MITM 与容器安全监控跟随所选执行器，创建后仍可在项目列表切换执行器。")}
				/>
			) : null}
		</>
	);
}
