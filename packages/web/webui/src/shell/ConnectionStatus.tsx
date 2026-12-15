/**
 * Whether the console still talks to its backend, as one dot in the sidebar
 * footer.
 *
 * A lost socket is always being reconnected (ws.ts backs off and retries), so the
 * dot only has to say "not right now": amber and breathing until it is back. The
 * explanation, the 0.0.0.0 address hint included, is on hover; the same text is
 * kept in the element, hidden, because role="status" announces changed text and a
 * label would not be. The banner this replaces was an alert, so dropping the
 * announcement would have been a regression for screen readers. That banner also
 * stayed across the top of the page for the whole reconnect and said less than
 * the space it took.
 */

import { Tooltip } from "antd";
import { t } from "../i18n.ts";

export function ConnectionStatus({ connected }: { connected: boolean }) {
	const text = connected
		? t("已连接")
		: [
				t("与后端连接已断开，正在自动重连… 若浏览器提示 ERR_ADDRESS_INVALID，请确认打开的是"),
				`http://127.0.0.1:${t("端口")}`,
				t("（0.0.0.0 不是可访问地址）。"),
			].join(" ");
	return (
		<Tooltip title={text}>
			<span className="console-conn" role="status">
				<span className={connected ? "console-dot is-on" : "console-dot is-reconnecting"} />
				<span className="console-visually-hidden">{text}</span>
			</span>
		</Tooltip>
	);
}
