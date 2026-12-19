import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ASSIGNMENT, AUDIT, COORDINATOR, LOCAL_BOARD, RECON } from "../swarm-fixtures.ts";
import { SwarmLocalBoardDetails } from "./SwarmLocalBoardDrawer.tsx";

function details(
	member = RECON,
	boards: readonly typeof LOCAL_BOARD[] | undefined = [LOCAL_BOARD],
	assignments: readonly typeof ASSIGNMENT[] = [ASSIGNMENT],
): string {
	return renderToStaticMarkup(<SwarmLocalBoardDetails member={member} assignments={assignments} boards={boards} />);
}

test("the local board shows its assignment, goal, origin and the four kinds of entries", () => {
	const html = details();
	for (const expected of [
		"登录面排查",
		"已通过",
		"rev 3",
		"目标：",
		"确认登录接口的认证边界",
		"来源：",
		"assignment:assign-1，负责人:@recon",
		"事实（2）",
		"待探索意图（1）",
		"死路（1）",
		"线索（1）",
		"login-path",
		"登录接口是 POST /api/login",
		"logout",
		"验证登出后令牌是否仍可用",
		"captcha",
		"验证码无法绕过",
		"cookie",
		"响应头带了旧会话 cookie",
	])
		expect(html, expected).toContain(expected);
	expect(html).toContain("仅该分工负责人可读写；这里是操作员的只读视图。");
});

test("a board with no entries still shows the four empty sections", () => {
	const empty = {
		...LOCAL_BOARD,
		facts: [],
		intents: [],
		deadEnds: [],
		hints: [],
		goal: "",
		origin: "",
	};
	const html = details(RECON, [empty]);
	for (const expected of ["事实（0）", "待探索意图（0）", "死路（0）", "线索（0）"]) expect(html).toContain(expected);
	expect(html.match(/暂无/g)).toHaveLength(4);
	expect(html).not.toContain("目标：");
	expect(html).not.toContain("来源：");
});

test("while the request is in flight the body says it is reading, and an empty result says nothing was written", () => {
	const loading = renderToStaticMarkup(
		<SwarmLocalBoardDetails member={RECON} assignments={[ASSIGNMENT]} boards={undefined} />,
	);
	expect(loading).toContain("正在读取私有小黑板…");
	const empty = details(RECON, []);
	expect(empty).toContain("该执行者尚未写入小黑板");
	expect(empty).toContain("local_board");
});

test("only an executor has a local board; coordinator and verifier are told so", () => {
	for (const member of [COORDINATOR, AUDIT])
		expect(details(member, [LOCAL_BOARD])).toContain("只有执行者拥有私有小黑板");
	const coordinatorLoading = renderToStaticMarkup(
		<SwarmLocalBoardDetails member={COORDINATOR} assignments={[ASSIGNMENT]} boards={undefined} />,
	);
	expect(coordinatorLoading).not.toContain("正在读取私有小黑板…");
});

test("one assignment's board is picked by default, and several offer a switch", () => {
	const secondAssignment = {
		...ASSIGNMENT,
		id: "assign-2",
		seq: 2,
		title: "审计日志排查",
		status: "in_progress" as const,
	};
	const secondBoard = {
		...LOCAL_BOARD,
		assignmentId: secondAssignment.id,
		facts: [{ key: "audit-log", content: "日志在 /var/log/app", createdAt: 9, updatedAt: 9 }],
		intents: [],
		deadEnds: [],
		hints: [],
		// Older than the approved one: the in-progress assignment still wins as the default.
		updatedAt: 1,
	};
	// A single board has no switcher.
	expect(details()).not.toContain("ant-segmented");
	const html = details(RECON, [LOCAL_BOARD, secondBoard], [ASSIGNMENT, secondAssignment]);
	expect(html).toContain("ant-segmented");
	expect(html).toContain("登录面排查");
	expect(html).toContain("审计日志排查");
	// The default view is the still-running assignment, not the most recently updated one.
	expect(html).toContain("audit-log");
	expect(html).not.toContain("login-path");
});
