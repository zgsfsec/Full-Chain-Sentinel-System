/**
 * 设置 → 安全: the administrator's password, and the console's passwordless
 * entry. Two sub-pages behind one section switch, as on 设置 → 模型.
 *
 * Both go straight over REST (they are about the HTTP session, not about the
 * agent conversation) and both ask for the current password. The passwordless
 * entry is one URL that logs in whoever opens it: the server shows it again
 * here on request, so the page can offer it to copy, and it dies with the
 * password it stood in for. The password page says so, because the entry page
 * is not on screen to show it; each page reads the server when it opens, so
 * neither has to tell the other. Logout lives in the sider footer; the server
 * refuses tokens issued before it.
 */
import { CopyOutlined, EyeInvisibleOutlined, EyeOutlined, ReloadOutlined } from "@ant-design/icons";
import { Alert, Button, Form, Input, Segmented, Space, Switch } from "antd";
import { useCallback, useEffect, useState } from "react";
import { getLanguage, t } from "../i18n.ts";
import { SettingsNote } from "../ui/Settings.tsx";

type SecuritySection = "password" | "passwordless";

/** Where the server listens for the entry string: `PASSWORDLESS_PATH_PREFIX` in src/auth.ts. */
const ENTRY_PATH_PREFIX = "/auth/auto/";

/** What the page needs from `GET /api/auth/passwordless`. */
interface PasswordlessEntry {
	enabled: boolean;
	token: string | null;
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

const CONNECTION_FAILED = { zh: "连接失败，请检查网络后重试。", en: "Connection failed. Check your network and try again." };

function connectionFailed(): string {
	return getLanguage() === "en" ? CONNECTION_FAILED.en : CONNECTION_FAILED.zh;
}

/** A secret shown as its last four characters: enough to tell two apart, not enough to use. */
function maskSecret(value: string): string {
	return `${"•".repeat(12)}${value.slice(-4)}`;
}

/** A link with the secret at its end masked; the origin and the path stay readable. */
function maskLink(link: string, secret: string): string {
	return `${link.slice(0, link.length - secret.length)}${maskSecret(secret)}`;
}

/** 32 random bytes as base64url, the same shape the server generates. */
function generateToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

/** The one-line answer of a failed request, in the console's language. */
function failureText(data: { error?: unknown }, fallback: string): string {
	return typeof data.error === "string" ? data.error : fallback;
}

export function SecurityPanel({ username }: { username: string | null }) {
	const [section, setSection] = useState<SecuritySection>("password");
	return (
		<>
			<div className="security-section-nav" role="tablist" aria-label={t("安全设置分区")}>
				<Segmented
					block
					value={section}
					onChange={(value) => setSection(value as SecuritySection)}
					options={[
						{ value: "password", label: t("修改密码") },
						{ value: "passwordless", label: t("免密登录") },
					]}
				/>
			</div>
			{section === "password" ? <PasswordSection username={username} /> : <PasswordlessSection />}
		</>
	);
}

/** 修改密码: the administrator's own password. */
function PasswordSection({ username }: { username: string | null }) {
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [confirm, setConfirm] = useState("");
	const [error, setError] = useState("");
	const [saved, setSaved] = useState(false);
	const [busy, setBusy] = useState(false);

	const submit = async () => {
		if (busy) return;
		if (!current || !next || !confirm) return;
		setSaved(false);
		if (next.length < 8) {
			setError(t("密码至少 {n} 个字符", { n: 8 }));
			return;
		}
		if (next !== confirm) {
			setError(t("两次输入的新密码不一致"));
			return;
		}
		setBusy(true);
		setError("");
		try {
			const response = await fetch("/api/auth/change-password", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ current, next }),
			});
			const data = (await response.json().catch(() => ({}))) as { error?: unknown };
			if (!response.ok) {
				setError(failureText(data, t("修改失败")));
				return;
			}
			setCurrent("");
			setNext("");
			setConfirm("");
			setSaved(true);
		} catch {
			setError(connectionFailed());
		} finally {
			setBusy(false);
		}
	};

	return (
		<>
			<SettingsNote>{t("至少 8 个字符。修改后其他已登录的会话（包括别的浏览器）会全部退出。")}</SettingsNote>
			<SettingsNote>{t("修改密码后，免密登录链接同时失效，需要重新开启。")}</SettingsNote>
			<Form layout="vertical" className="security-form" onFinish={() => void submit()} requiredMark={false} disabled={busy}>
				<Form.Item label={t("当前密码")} htmlFor="security-current-password" required>
					<Input.Password
						id="security-current-password"
						required
						value={current}
						autoComplete="current-password"
						onChange={(event) => setCurrent(event.target.value)}
					/>
				</Form.Item>
				<Form.Item label={t("新密码")} htmlFor="security-new-password" required>
					<Input.Password
						id="security-new-password"
						required
						value={next}
						autoComplete="new-password"
						onChange={(event) => setNext(event.target.value)}
					/>
				</Form.Item>
				<Form.Item label={t("确认新密码")} htmlFor="security-confirm-password" required>
					<Input.Password
						id="security-confirm-password"
						required
						value={confirm}
						autoComplete="new-password"
						onChange={(event) => setConfirm(event.target.value)}
					/>
				</Form.Item>

				{error ? <Alert type="error" showIcon title={error} className="ui-page__alert" /> : null}
				{saved ? <Alert type="success" showIcon title={t("密码已修改。")} className="ui-page__alert" /> : null}

				<Button type="primary" htmlType="submit" loading={busy} disabled={!current || !next || !confirm}>
					{busy ? t("保存中…") : t("修改密码")}
				</Button>
			</Form>
			<SettingsNote>
				{t("当前登录：{user}。退出登录在侧栏底部；修改后其他已登录的会话（包括别的浏览器）会全部退出。", {
					user: username ?? t("未知"),
				})}
			</SettingsNote>
			<SettingsNote>{t("密码只以哈希存在本机，从不保存明文。")}</SettingsNote>
		</>
	);
}

/** 免密登录: reads the entry first, then shows the form for what the server holds. */
function PasswordlessSection() {
	const [entry, setEntry] = useState<PasswordlessEntry | null>(null);
	const [failed, setFailed] = useState(false);

	const load = useCallback(async () => {
		setFailed(false);
		try {
			const response = await fetch("/api/auth/passwordless", { cache: "no-store" });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			setEntry((await response.json()) as PasswordlessEntry);
		} catch {
			setFailed(true);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	if (failed) {
		return (
			<Alert
				type="error"
				showIcon
				title={connectionFailed()}
				className="ui-page__alert"
				action={<Button onClick={() => void load()}>{t("重试")}</Button>}
			/>
		);
	}
	if (!entry) return <Switch loading disabled aria-label={t("启用免密登录")} />;
	return <PasswordlessForm entry={entry} />;
}

/** The entry as a form: the switch, the string, the link to hand out, and the password that saves it. */
export function PasswordlessForm({ entry }: { entry: PasswordlessEntry }) {
	const [enabled, setEnabled] = useState(entry.enabled);
	const [token, setToken] = useState(entry.token ?? "");
	/** What the server holds right now; `null` when the entry is off there. */
	const [storedToken, setStoredToken] = useState(entry.enabled ? entry.token : null);
	const [revealed, setRevealed] = useState(false);
	const [current, setCurrent] = useState("");
	const [error, setError] = useState("");
	const [saved, setSaved] = useState(false);
	const [busy, setBusy] = useState(false);

	// The test renderer has no window; the link is then relative, which still shows its shape.
	const origin = typeof window === "undefined" ? "" : window.location.origin;
	const url = enabled && token ? `${origin}${ENTRY_PATH_PREFIX}${token}` : "";
	const isStored = storedToken !== null && storedToken === token;

	const submit = async () => {
		if (busy || !current) return;
		if (enabled && !TOKEN_PATTERN.test(token)) {
			setError(t("免密字符串只能是字母、数字、下划线或连字符，长度 16 到 128 个字符"));
			return;
		}
		setBusy(true);
		setError("");
		setSaved(false);
		try {
			const response = await fetch("/api/auth/passwordless", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ current, enabled, token }),
			});
			const data = (await response.json().catch(() => ({}))) as Partial<PasswordlessEntry> & { error?: unknown };
			if (!response.ok) {
				setError(failureText(data, t("修改失败")));
				return;
			}
			setCurrent("");
			setSaved(true);
			// What is stored now is what the server says, not what was typed.
			setStoredToken(data.enabled ? data.token ?? null : null);
		} catch {
			setError(connectionFailed());
		} finally {
			setBusy(false);
		}
	};

	const copy = async () => {
		if (!url) return;
		try {
			await navigator.clipboard.writeText(url);
		} catch {
			setError(getLanguage() === "en" ? "Copying failed. Select the link and copy it yourself." : "复制失败，请选中链接手动复制。");
		}
	};

	return (
		<>
			<SettingsNote>
				{t(
					"生成一个链接，打开即可免密登录。它等同于管理员密码：拿到链接的人拥有全部权限，访问时会把其他已登录的终端挤下线。修改管理员密码后链接自动失效。",
				)}
			</SettingsNote>
			<SettingsNote>{t("免密字符串原样保存在服务端的 auth.json 中，不像密码那样只存哈希。")}</SettingsNote>
			<Form
				layout="vertical"
				className="security-form security-entry"
				onFinish={() => void submit()}
				requiredMark={false}
				disabled={busy}
			>
				<Form.Item label={t("启用免密登录")} htmlFor="security-entry-enabled">
					<Switch
						id="security-entry-enabled"
						checked={enabled}
						onChange={(checked) => {
							setEnabled(checked);
							setSaved(false);
						}}
					/>
				</Form.Item>
				{enabled ? (
					<>
						<Form.Item label={t("免密字符串")} htmlFor="security-entry-token">
							<Input
								id="security-entry-token"
								// Masked and read-only until revealed: a custom string is typed
								// in the clear, never into a field that hides what it holds.
								value={revealed ? token : token ? maskSecret(token) : ""}
								readOnly={!revealed}
								spellCheck={false}
								autoComplete="off"
								placeholder={getLanguage() === "en" ? "Letters, digits, _ and -, 16 to 128 characters" : "字母、数字、下划线和连字符，16 到 128 位"}
								onFocus={() => setRevealed(true)}
								onChange={(event) => setToken(event.target.value)}
								suffix={
									<Space size={0}>
										<Button
											type="text"
											size="small"
											aria-label={revealed ? t("隐藏") : t("显示")}
											icon={revealed ? <EyeInvisibleOutlined /> : <EyeOutlined />}
											onClick={() => setRevealed((value) => !value)}
										/>
										<Button
											type="text"
											size="small"
											aria-label={t("随机生成")}
											title={t("随机生成")}
											icon={<ReloadOutlined />}
											onClick={() => {
												setToken(generateToken());
												setRevealed(true);
											}}
										/>
									</Space>
								}
							/>
						</Form.Item>
						<Form.Item
							label={t("完整链接")}
							htmlFor="security-entry-url"
							extra={isStored ? t("这是当前生效的链接。") : t("保存后才会生效。")}
						>
							<Input
								id="security-entry-url"
								readOnly
								value={revealed ? url : url ? maskLink(url, token) : ""}
								onFocus={() => setRevealed(true)}
								suffix={
									<Button
										type="text"
										size="small"
										aria-label={t("复制链接")}
										title={t("复制链接")}
										icon={<CopyOutlined />}
										onClick={() => void copy()}
									/>
								}
							/>
						</Form.Item>
					</>
				) : null}
				{error ? <Alert type="error" showIcon title={error} className="ui-page__alert" /> : null}
				{saved ? <Alert type="success" showIcon title={t("免密登录已保存。")} className="ui-page__alert" /> : null}
				<Form.Item label={t("当前密码")} htmlFor="security-entry-current" required>
					<Input.Password
						id="security-entry-current"
						required
						value={current}
						autoComplete="current-password"
						onChange={(event) => setCurrent(event.target.value)}
					/>
				</Form.Item>
				<Button type="primary" htmlType="submit" loading={busy} disabled={!current}>
					{busy ? t("保存中…") : t("保存")}
				</Button>
			</Form>
		</>
	);
}
