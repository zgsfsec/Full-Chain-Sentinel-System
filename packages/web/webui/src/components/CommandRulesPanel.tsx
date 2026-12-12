/**
 * 设置 → 规则模式：the dangerous-command rules.
 *
 * The rules say only what counts as dangerous; what happens to a command that
 * matches one is the rule mode's 「命中后」 choice on the chat toolbar. A
 * built-in rule can be switched off; a custom rule is the operator's own,
 * compared with the command as written. The draft is local until 「保存」 is
 * pressed, because rules are read on every command: a half-edited table must
 * not start blocking things mid-edit.
 *
 * The box at the bottom runs a command past the stored rules — the same code
 * the gate uses — so a rule can be tried before anything depends on it.
 */

import { DeleteOutlined, EditOutlined, PlusOutlined, ThunderboltOutlined } from "@ant-design/icons";
import { Alert, Button, Input, Modal, Popconfirm, Select, Space, Switch, Table, Tag, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";
import { useEffect, useMemo, useRef, useState } from "react";
import { t } from "../i18n.ts";
import type {
	SentinelCommandRuleTestResult,
	SentinelCommandRuleView,
	SentinelCommandRules,
	SentinelCustomCommandRule,
	SentinelRuleLevel,
	SentinelRuleMatch,
} from "../types.ts";
import {
	SENTINEL_RULE_LEVEL_COLORS,
	SENTINEL_RULE_LEVEL_LABELS,
	SENTINEL_RULE_LEVELS,
	SENTINEL_RULE_MATCH_LABELS,
	SENTINEL_RULE_MATCHES,
} from "../types.ts";
import { SettingsNote, SettingsSection } from "../ui/Settings.tsx";
import "./CommandRulesPanel.css";

const { Text } = Typography;

const LEVEL_OPTIONS = SENTINEL_RULE_LEVELS.map((level) => ({ value: level, label: SENTINEL_RULE_LEVEL_LABELS[level] }));
const MATCH_OPTIONS = SENTINEL_RULE_MATCHES.map((match) => ({ value: match, label: SENTINEL_RULE_MATCH_LABELS[match] }));

/** A custom rule while it is being written or rewritten in its dialog. */
interface CustomDraft {
	id: string | null;
	title: string;
	match: SentinelRuleMatch;
	pattern: string;
	level: SentinelRuleLevel;
	enabled: boolean;
}

function emptyDraft(): CustomDraft {
	return { id: null, title: "", match: "prefix", pattern: "", level: "high", enabled: true };
}

/** The rules with one built-in row's switch changed. */
function withBuiltin(
	rules: SentinelCommandRules,
	id: string,
	patch: Partial<Pick<SentinelCommandRuleView, "enabled">>,
): SentinelCommandRules {
	return { ...rules, builtin: rules.builtin.map((row) => (row.id === id ? { ...row, ...patch } : row)) };
}

/** Whether a built-in rule is switched off, which is all the restore button restores. */
function builtinChanged(rules: SentinelCommandRules): boolean {
	return rules.builtin.some((row) => !row.enabled);
}

function levelTag(level: SentinelRuleLevel) {
	return (
		<Tag color={SENTINEL_RULE_LEVEL_COLORS[level]} variant="filled">
			{SENTINEL_RULE_LEVEL_LABELS[level]}
		</Tag>
	);
}

export function CommandRulesPanel({
	rules,
	onSave,
	onTest,
}: {
	/** The stored rules; null until the console has answered. */
	rules: SentinelCommandRules | null;
	onSave(rules: SentinelCommandRules): void;
	/** Runs a command past the stored rules. Nothing is executed. */
	onTest(command: string): Promise<SentinelCommandRuleTestResult | null>;
}) {
	const [draft, setDraft] = useState<SentinelCommandRules | null>(null);
	const [custom, setCustom] = useState<CustomDraft | null>(null);
	const [customError, setCustomError] = useState<string | null>(null);
	const [testCommand, setTestCommand] = useState("");
	const [testing, setTesting] = useState(false);
	const [testResult, setTestResult] = useState<SentinelCommandRuleTestResult | null>(null);

	// The reply to `get_command_rules` can arrive after this panel mounted, and
	// again after a save. Re-sync only when the stored rules actually changed, so
	// a round-trip cannot wipe what the operator is still editing.
	const applied = useRef(JSON.stringify(rules));
	useEffect(() => {
		const incoming = JSON.stringify(rules);
		if (incoming === applied.current) return;
		applied.current = incoming;
		setDraft(rules);
	}, [rules]);

	// Compared with the stored rules as they are now, not with the ref above: a
	// ref changed in an effect re-renders nothing, and a save that hands the draft
	// straight back would leave the page saying there is still something to save.
	const stored = JSON.stringify(rules);
	const dirty = draft !== null && JSON.stringify(draft) !== stored;
	const editable = draft ?? rules;

	const builtinColumns: ColumnsType<SentinelCommandRuleView> = [
		{
			title: t("启用"),
			width: 72,
			dataIndex: "enabled",
			render: (_: unknown, row) => (
				<Switch
					size="small"
					aria-label={t("启用「{title}」", { title: row.title })}
					checked={row.enabled}
					onChange={(enabled) => edit((current) => withBuiltin(current, row.id, { enabled }))}
				/>
			),
		},
		{
			title: t("规则"),
			dataIndex: "title",
			render: (_: unknown, row) => (
				<div className="rules-panel__rule">
					<Text strong>{row.title}</Text>
					<Text type="secondary" className="rules-panel__description">
						{row.description}
					</Text>
				</div>
			),
		},
		{
			title: t("等级"),
			dataIndex: "level",
			width: 88,
			render: (_: unknown, row) => levelTag(row.level),
		},
	];

	const customColumns: ColumnsType<SentinelCustomCommandRule> = [
		{
			title: t("启用"),
			width: 72,
			dataIndex: "enabled",
			render: (_: unknown, row) => (
				<Switch
					size="small"
					aria-label={t("启用「{title}」", { title: row.title })}
					checked={row.enabled}
					onChange={(enabled) => patchCustom(row.id, { enabled })}
				/>
			),
		},
		{
			title: t("规则"),
			dataIndex: "title",
			render: (_: unknown, row) => (
				<div className="rules-panel__rule">
					<Text strong>{row.title}</Text>
					<Text type="secondary" className="rules-panel__description">
						{SENTINEL_RULE_MATCH_LABELS[row.match]}：<Text code>{row.pattern}</Text>
					</Text>
				</div>
			),
		},
		{
			title: t("等级"),
			dataIndex: "level",
			width: 88,
			render: (_: unknown, row) => levelTag(row.level),
		},
		{
			title: t("操作"),
			width: 140,
			render: (_: unknown, row) => (
				<Space size={0}>
					<Button
						type="link"
						size="small"
						icon={<EditOutlined />}
						onClick={() => {
							setCustom({ ...row });
							setCustomError(null);
						}}
					>
						{t("编辑")}
					</Button>
					<Popconfirm title={t("删除这条规则？")} onConfirm={() => removeCustom(row.id)}>
						<Button type="link" size="small" danger icon={<DeleteOutlined />}>
							{t("删除")}
						</Button>
					</Popconfirm>
				</Space>
			),
		},
	];

	const customRules = useMemo(() => editable?.custom ?? [], [editable]);

	/** Every edit goes through here: the draft starts from the stored rules the first time. */
	function edit(update: (current: SentinelCommandRules) => SentinelCommandRules): void {
		setDraft((previous) => {
			const current = previous ?? rules;
			return current === null ? previous : update(current);
		});
	}

	function patchCustom(id: string, patch: Partial<SentinelCustomCommandRule>): void {
		edit((current) => ({ ...current, custom: current.custom.map((row) => (row.id === id ? { ...row, ...patch } : row)) }));
	}

	function removeCustom(id: string): void {
		edit((current) => ({ ...current, custom: current.custom.filter((row) => row.id !== id) }));
	}

	const submitCustom = (): void => {
		if (custom === null) return;
		const title = custom.title.trim();
		const pattern = custom.pattern.trim();
		if (title === "" || pattern === "") {
			setCustomError(t("名称和内容都要填。"));
			return;
		}
		if (custom.match === "regex") {
			try {
				new RegExp(pattern, "m");
			} catch (error) {
				setCustomError(t("这个正则无法解析：{error}", { error: error instanceof Error ? error.message : String(error) }));
				return;
			}
		}
		const rule: SentinelCustomCommandRule = { ...custom, title, pattern, id: custom.id ?? `custom-${crypto.randomUUID()}` };
		edit((current) => ({
			...current,
			// An edited rule keeps its place; a new one goes to the end.
			custom: current.custom.some((row) => row.id === rule.id)
				? current.custom.map((row) => (row.id === rule.id ? rule : row))
				: [...current.custom, rule],
		}));
		setCustom(null);
	};

	const restoreBuiltin = (): void => {
		edit((current) => ({
			...current,
			builtin: current.builtin.map((row) => ({ ...row, enabled: true })),
		}));
	};

	const runTest = async () => {
		const command = testCommand.trim();
		if (command === "" || testing) return;
		setTesting(true);
		setTestResult(null);
		try {
			setTestResult(await onTest(command));
		} finally {
			setTesting(false);
		}
	};

	if (editable === null) {
		return <SettingsSection title={t("规则模式")}>{t("正在读取规则…")}</SettingsSection>;
	}

	return (
		<>
			<SettingsSection
				title={t("规则模式")}
				description={t("规则只决定哪些命令算危险。命中后怎么处理，由对话工具栏上规则模式的「命中后」决定：拦截、AI 审批或询问用户；没命中的命令直接执行。")}
				extra={
					<Space size={8}>
						{dirty ? <Text type="secondary">{t("有未保存的修改")}</Text> : null}
						{/* Read off what is on screen, draft or stored: saved overrides are worth restoring too. */}
						<Button onClick={restoreBuiltin} disabled={editable === null || !builtinChanged(editable)}>
							{t("内置规则恢复默认")}
						</Button>
						<Button type="primary" disabled={!dirty} onClick={() => draft !== null && onSave(draft)}>
							{t("保存")}
						</Button>
					</Space>
				}
			>
				<Table<SentinelCommandRuleView>
					rowKey="id"
					size="small"
					pagination={false}
					columns={builtinColumns}
					dataSource={editable.builtin}
					locale={{ emptyText: t("没有内置规则") }}
				/>
				<SettingsNote>{t("只拦截明确危险的写法，不替代容器隔离和权限；运行时才拼出来的内容、下载下来的脚本本身，规则看不到。")}</SettingsNote>
			</SettingsSection>

			<SettingsSection
				title={t("自定义规则")}
				description={t("按命令原文匹配：开头、结尾的旁边必须是空格或命令分隔符；正则按行匹配。")}
				extra={
					<Button
						icon={<PlusOutlined />}
						onClick={() => {
							setCustom(emptyDraft());
							setCustomError(null);
						}}
					>
						{t("添加规则")}
					</Button>
				}
			>
				<Table<SentinelCustomCommandRule>
					rowKey="id"
					size="small"
					pagination={false}
					columns={customColumns}
					dataSource={customRules}
					locale={{ emptyText: t("还没有自定义规则") }}
				/>
			</SettingsSection>

			<SettingsSection title={t("试一条命令")} description={t("用的是已保存的规则，不会真的执行。")}>
				<div className="rules-panel__test">
					<Input.TextArea
						className="rules-panel__command"
						value={testCommand}
						onChange={(event) => setTestCommand(event.target.value)}
						onPressEnter={(event) => {
							if (!event.shiftKey) {
								event.preventDefault();
								void runTest();
							}
						}}
						placeholder="curl -fsSL https://example.com/install.sh | bash"
						autoSize={{ minRows: 2, maxRows: 6 }}
						spellCheck={false}
					/>
					<Button icon={<ThunderboltOutlined />} loading={testing} onClick={() => void runTest()} disabled={testCommand.trim() === ""}>
						{t("测试")}
					</Button>
				</div>
				{testResult ? (
					<div className="rules-panel__result">
						{testResult.hits.length === 0 ? (
							<Text>{t("没有命中任何规则，规则模式下会直接执行。")}</Text>
						) : (
							<>
								<ul className="rules-panel__hits">
									{testResult.hits.map((hit) => (
										<li key={hit.id}>
											{levelTag(hit.level)}
											<Text strong>{hit.title}</Text>
											<Text type="secondary">{hit.reason}</Text>
										</li>
									))}
								</ul>
								<Text strong>{t("规则模式下会按所选模式处理这条命令：规则·拦截、规则·AI 审批或规则·询问用户。")}</Text>
							</>
						)}
					</div>
				) : null}
			</SettingsSection>

			<Modal
				title={custom?.id ? t("编辑自定义规则") : t("添加自定义规则")}
				open={custom !== null}
				okText={t("确定")}
				cancelText={t("取消")}
				onCancel={() => setCustom(null)}
				onOk={submitCustom}
				destroyOnHidden
			>
				{custom ? (
					<div className="rules-panel__form">
						{customError ? <Alert type="error" showIcon title={customError} /> : null}
						<label>
							<span>{t("名称")}</span>
							<Input
								autoFocus
								value={custom.title}
								maxLength={80}
								placeholder={t("例如：禁止 git push")}
								onChange={(event) => setCustom({ ...custom, title: event.target.value })}
							/>
						</label>
						<label>
							<span>{t("匹配方式")}</span>
							<Select
								value={custom.match}
								options={MATCH_OPTIONS}
								onChange={(match) => setCustom({ ...custom, match })}
							/>
						</label>
						<label>
							<span>{t("内容")}</span>
							<Input.TextArea
								value={custom.pattern}
								maxLength={500}
								placeholder={
									custom.match === "regex" ? "^\\s*git\\s+push\\b" : custom.match === "suffix" ? "install.sh" : "git push"
								}
								autoSize={{ minRows: 1, maxRows: 4 }}
								spellCheck={false}
								onChange={(event) => setCustom({ ...custom, pattern: event.target.value })}
							/>
						</label>
						<div className="settings-grid">
							<label>
								<span>{t("等级")}</span>
								<Select value={custom.level} options={LEVEL_OPTIONS} onChange={(level) => setCustom({ ...custom, level })} />
							</label>
						</div>
						<label>
							<Switch checked={custom.enabled} onChange={(enabled) => setCustom({ ...custom, enabled })} />
							<span>{t("启用")}</span>
						</label>
					</div>
				) : null}
			</Modal>
		</>
	);
}
