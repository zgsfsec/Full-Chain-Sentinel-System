/**
 * 资产与工具 → 打法库：the playbook cards.
 *
 * A card says when it applies, what in a tool call brings it in, the short hint
 * the supervisor sends and the method the agent reads with `playbook_read`. A
 * change is saved as soon as it is made: nothing here gates a command, so an
 * edit can take effect at once, and the page always shows what is stored.
 *
 * The box at the bottom runs a piece of text past the stored cards' triggers —
 * the same check the supervisor makes on a tool call — so a trigger can be
 * tried before anything depends on it.
 */

import { DeleteOutlined, EditOutlined, PlusOutlined, ThunderboltOutlined } from "@ant-design/icons";
import { Alert, Button, Input, Modal, Popconfirm, Select, Space, Switch, Table, Tag, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";
import { Fragment, useState, type ReactNode } from "react";
import { t } from "../i18n.ts";
import type {
	SentinelPlaybookSave,
	SentinelPlaybookSignal,
	SentinelPlaybookTestResult,
	SentinelPlaybookView,
} from "../types.ts";
import { SettingsNote, SettingsSection } from "../ui/Settings.tsx";
import "./PlaybooksPanel.css";

const { Text } = Typography;

/** What one save, or one delete, came to. Null when the console did not answer. */
export type PlaybookActionOutcome = { ok: true } | { ok: false; error: string } | null;

/** A card while it is being written or rewritten in its dialog. */
interface CardDraft {
	id: string | null;
	name: string;
	when: string;
	tags: string[];
	all: string[];
	any: string[];
	summary: string;
	text: string;
}

function draftOf(card: SentinelPlaybookView): CardDraft {
	return {
		id: card.id,
		name: card.name,
		when: card.when,
		tags: [...card.tags],
		all: [...card.match.all],
		any: [...card.match.any],
		summary: card.summary,
		text: card.text,
	};
}

function emptyDraft(): CardDraft {
	return { id: null, name: "", when: "", tags: [], all: [], any: [], summary: "", text: "" };
}

function saveOf(draft: CardDraft): SentinelPlaybookSave {
	return {
		...(draft.id ? { id: draft.id } : {}),
		name: draft.name,
		when: draft.when,
		tags: draft.tags,
		match: { all: draft.all, any: draft.any },
		summary: draft.summary,
		text: draft.text,
		// A new card starts switched on; an edited one keeps whatever it had.
		enabled: draft.id ? undefined : true,
	};
}

/** The card as it is stored, with its switch changed. */
function toggled(card: SentinelPlaybookView, enabled: boolean): SentinelPlaybookSave {
	return { id: card.id, name: card.name, when: card.when, tags: card.tags, match: card.match, summary: card.summary, text: card.text, enabled };
}

/** Why the dialog cannot be submitted, or null. The console checks the same things again. */
function draftProblem(draft: CardDraft): string | null {
	if (draft.name.trim() === "") return t("名称要填");
	if (draft.when.trim() === "") return t("适用情况要填");
	if (draft.all.length === 0 && draft.any.length === 0) return t("触发条件至少写一个");
	for (const line of [...draft.all, ...draft.any]) {
		if (!line.startsWith("re:")) continue;
		try {
			new RegExp(line.slice(3), "im");
		} catch (error) {
			return t("这个正则无法解析：{error}", { error: error instanceof Error ? error.message : String(error) });
		}
	}
	if (draft.summary.trim() === "") return t("摘要要填");
	if (draft.text.trim() === "") return t("正文要填");
	return null;
}

/** How a trigger line reads: a signal by what it recognises, a keyword or regex as written. */
function condition(line: string, signals: readonly SentinelPlaybookSignal[]): ReactNode {
	if (line.startsWith("@")) {
		const signal = signals.find((entry) => `@${entry.name}` === line);
		return (
			<Tag color="blue" variant="filled">
				{signal?.label ?? line}
			</Tag>
		);
	}
	return <Text code>{line}</Text>;
}

function triggerCell(row: SentinelPlaybookView, signals: readonly SentinelPlaybookSignal[]): ReactNode {
	if (row.match.all.length === 0 && row.match.any.length === 0) {
		return <Text type="secondary">{t("没有触发条件，这张卡不会生效")}</Text>;
	}
	const joined = (lines: string[], word: string) =>
		lines.map((line, index) => (
			<Fragment key={line}>
				{index > 0 ? <Text type="secondary">{word}</Text> : null}
				{condition(line, signals)}
			</Fragment>
		));
	return (
		<Space size={4} wrap>
			{joined(row.match.all, t("且"))}
			{row.match.any.length > 0 ? (
				<>
					<Text type="secondary">{row.match.all.length > 0 ? t("且任一") : t("任一")}</Text>
					{joined(row.match.any, t("或"))}
				</>
			) : null}
		</Space>
	);
}

export function PlaybooksPanel({
	data,
	onSave,
	onDelete,
	onTest,
}: {
	/** The stored cards and the built-in signals; null until the console has answered. */
	data: { playbooks: SentinelPlaybookView[]; signals: SentinelPlaybookSignal[] } | null;
	/** Creates or replaces a card, and settles once the console answered. */
	onSave(playbook: SentinelPlaybookSave): Promise<PlaybookActionOutcome>;
	onDelete(id: string): Promise<PlaybookActionOutcome>;
	/** Runs a piece of text past the stored cards' triggers. Nothing is executed and no hint is sent. */
	onTest(text: string): Promise<SentinelPlaybookTestResult | null>;
}) {
	const [draft, setDraft] = useState<CardDraft | null>(null);
	const [draftError, setDraftError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [switching, setSwitching] = useState<string | null>(null);
	const [testText, setTestText] = useState("");
	const [testing, setTesting] = useState(false);
	const [testResult, setTestResult] = useState<SentinelPlaybookTestResult | null>(null);

	const signals = data?.signals ?? [];
	// Signals are picked from the list and arrive as `@name`; anything typed is a keyword or a `re:` pattern.
	const signalOptions = signals.map((signal) => ({ value: `@${signal.name}`, label: signal.label }));

	const open = (card: SentinelPlaybookView | null) => {
		setDraft(card ? draftOf(card) : emptyDraft());
		setDraftError(null);
	};

	const submit = async () => {
		if (draft === null || saving) return;
		const problem = draftProblem(draft);
		if (problem) {
			setDraftError(problem);
			return;
		}
		setSaving(true);
		try {
			const outcome = await onSave(saveOf(draft));
			// The dialog stays open on a refusal, with the reason, so what was typed is not lost.
			if (outcome === null) setDraftError(t("控制台没有回应，请重试"));
			else if (!outcome.ok) setDraftError(outcome.error);
			else setDraft(null);
		} finally {
			setSaving(false);
		}
	};

	const toggle = async (card: SentinelPlaybookView, enabled: boolean) => {
		setSwitching(card.id);
		try {
			await onSave(toggled(card, enabled));
		} finally {
			setSwitching(null);
		}
	};

	const runTest = async () => {
		const text = testText.trim();
		if (text === "" || testing) return;
		setTesting(true);
		setTestResult(null);
		try {
			setTestResult(await onTest(text));
		} finally {
			setTesting(false);
		}
	};

	if (data === null) {
		return <SettingsSection title={t("打法库")}>{t("正在读取打法卡…")}</SettingsSection>;
	}

	const columns: ColumnsType<SentinelPlaybookView> = [
		{
			title: t("启用"),
			width: 72,
			dataIndex: "enabled",
			render: (_: unknown, row) => (
				<Switch
					size="small"
					aria-label={t("启用「{title}」", { title: row.name })}
					checked={row.enabled}
					loading={switching === row.id}
					// Without its body a save would be refused, so the card has to be re-edited first.
					disabled={row.textMissing}
					title={row.textMissing ? t("这张卡的正文文件丢了，请重新编辑") : undefined}
					onChange={(enabled) => void toggle(row, enabled)}
				/>
			),
		},
		{
			title: t("打法卡"),
			dataIndex: "name",
			render: (_: unknown, row) => (
				<div className="playbooks-panel__card">
					<Space size={6} wrap>
						<Text strong>{row.name}</Text>
						<Tag variant="filled">{row.builtin ? t("内置") : t("自定义")}</Tag>
						{row.textMissing ? (
							<Tag color="warning" variant="filled">
								{t("正文文件丢失")}
							</Tag>
						) : null}
					</Space>
					<Text type="secondary" className="playbooks-panel__when">
						{row.when}
					</Text>
				</div>
			),
		},
		{
			title: t("触发条件"),
			dataIndex: "match",
			render: (_: unknown, row) => triggerCell(row, signals),
		},
		{
			title: t("操作"),
			width: 140,
			render: (_: unknown, row) => (
				<Space size={0}>
					<Button type="link" size="small" icon={<EditOutlined />} onClick={() => open(row)}>
						{t("编辑")}
					</Button>
					{/* A built-in card can be switched off, not removed: it would be seeded again on the next start. */}
					{row.builtin ? null : (
						<Popconfirm title={t("删除这张打法卡？")} onConfirm={() => void onDelete(row.id)}>
							<Button type="link" size="small" danger icon={<DeleteOutlined />}>
								{t("删除")}
							</Button>
						</Popconfirm>
					)}
				</Space>
			),
		},
	];

	return (
		<>
			<SettingsSection
				title={t("打法库")}
				description={t(
					"工具返回的内容命中某张卡的触发条件时，监督者会判断它与主 Agent 正在做的事是否相关，相关才提醒主 Agent 去读这张卡。每张卡每个对话只提醒一次，观察模式下只记录不发送；对话要先打开监督。",
				)}
				extra={
					<Button icon={<PlusOutlined />} onClick={() => open(null)}>
						{t("添加打法卡")}
					</Button>
				}
			>
				<Table<SentinelPlaybookView>
					rowKey="id"
					size="small"
					pagination={false}
					columns={columns}
					dataSource={data.playbooks}
					locale={{ emptyText: t("还没有打法卡") }}
				/>
				<SettingsNote>
					{t("触发条件每行一个：直接写关键词，不分大小写；从列表里选信号，用内置识别；re: 开头是正则。「必须出现」的每一行都要出现，「至少出现一个」里出现一行即可。关键词和正则在参数和返回内容里都找；内置信号只认返回内容，JSON、XML、地址类参数三个信号也认参数里的请求。")}
				</SettingsNote>
			</SettingsSection>

			<SettingsSection title={t("试一试")} description={t("贴一段工具的参数或返回内容，看会命中哪些启用中的卡。用的是已保存的卡，不会发送提醒。")}>
				<div className="playbooks-panel__test">
					<Input.TextArea
						className="playbooks-panel__text"
						value={testText}
						onChange={(event) => setTestText(event.target.value)}
						placeholder={"HTTP/1.1 200 OK\nContent-Type: application/json\nSet-Cookie: JSESSIONID=8E0A2B1C;"}
						autoSize={{ minRows: 3, maxRows: 10 }}
						spellCheck={false}
					/>
					<Button icon={<ThunderboltOutlined />} loading={testing} onClick={() => void runTest()} disabled={testText.trim() === ""}>
						{t("测试")}
					</Button>
				</div>
				{testResult ? (
					<div className="playbooks-panel__result">
						{testResult.hits.length === 0 ? (
							<Text>{t("没有命中任何启用中的打法卡。")}</Text>
						) : (
							<ul className="playbooks-panel__hits">
								{testResult.hits.map((hit) => (
									<li key={hit.id}>
										<Text strong>{hit.name}</Text>
										<Text code className="playbooks-panel__evidence">
											{hit.evidence}
										</Text>
									</li>
								))}
							</ul>
						)}
					</div>
				) : null}
			</SettingsSection>

			<Modal
				title={draft?.id ? t("编辑打法卡") : t("添加打法卡")}
				open={draft !== null}
				okText={t("确定")}
				cancelText={t("取消")}
				confirmLoading={saving}
				width={720}
				onCancel={() => setDraft(null)}
				onOk={() => void submit()}
				destroyOnHidden
			>
				{draft ? (
					<div className="playbooks-panel__form">
						{draftError ? <Alert type="error" showIcon title={draftError} /> : null}
						<label>
							<span>{t("名称")}</span>
							<Input
								autoFocus
								value={draft.name}
								maxLength={60}
								placeholder={t("例如：Fastjson 反序列化")}
								onChange={(event) => setDraft({ ...draft, name: event.target.value })}
							/>
						</label>
						<label>
							<span>{t("适用情况")}</span>
							<Input
								value={draft.when}
								maxLength={200}
								placeholder={t("一句话：什么情况下这张卡适用")}
								onChange={(event) => setDraft({ ...draft, when: event.target.value })}
							/>
						</label>
						<label>
							<span>{t("标签")}</span>
							<Select
								mode="tags"
								value={draft.tags}
								tokenSeparators={[",", "，"]}
								placeholder={t("例如：Java、反序列化")}
								onChange={(tags) => setDraft({ ...draft, tags })}
							/>
						</label>
						<label>
							<span>{t("必须出现")}</span>
							<Select
								mode="tags"
								value={draft.all}
								options={signalOptions}
								// A signal is searched by what it recognises: its value is `@name`, which nobody types.
								optionFilterProp="label"
								tokenSeparators={["\n"]}
								placeholder={t("选一个信号，或直接写关键词")}
								onChange={(all) => setDraft({ ...draft, all })}
							/>
						</label>
						<label>
							<span>{t("至少出现一个（可留空）")}</span>
							<Select
								mode="tags"
								value={draft.any}
								options={signalOptions}
								optionFilterProp="label"
								tokenSeparators={["\n"]}
								placeholder={t("选一个信号，或直接写关键词")}
								onChange={(any) => setDraft({ ...draft, any })}
							/>
						</label>
						<label>
							<span>{t("摘要")}</span>
							<Input.TextArea
								value={draft.summary}
								maxLength={600}
								showCount
								placeholder={t("提醒里带给主 Agent 的内容，几百字以内")}
								autoSize={{ minRows: 3, maxRows: 8 }}
								onChange={(event) => setDraft({ ...draft, summary: event.target.value })}
							/>
						</label>
						<label>
							<span>{t("正文")}</span>
							<Input.TextArea
								className="playbooks-panel__text"
								value={draft.text}
								maxLength={65536}
								placeholder={t("主 Agent 用 playbook_read 读到的完整打法")}
								autoSize={{ minRows: 8, maxRows: 20 }}
								spellCheck={false}
								onChange={(event) => setDraft({ ...draft, text: event.target.value })}
							/>
						</label>
					</div>
				) : null}
			</Modal>
		</>
	);
}
