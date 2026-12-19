import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ARTIFACT_V1, ARTIFACT_V2, ASSIGNMENT, AUDIT, BOARD, COORDINATOR, member, RECON, REVIEW_V1, REVIEW_V2, TEAM } from "../swarm-fixtures.ts";
import { SwarmMembersView } from "./SwarmMembersView.tsx";

function render(members: typeof TEAM, assignments = [ASSIGNMENT]): string {
	return renderToStaticMarkup(
		<SwarmMembersView
			members={members}
			assignments={assignments}
			artifacts={[ARTIFACT_V1, ARTIFACT_V2]}
			reviews={[REVIEW_V1, REVIEW_V2]}
			posts={BOARD}
			onInspectEvents={() => {}}
			onOpenLocalBoard={() => {}}
			onOpenSession={() => {}}
			onOpenAssignment={() => {}}
			onJumpToPost={() => {}}
			onTalkToCoordinator={() => {}}
		/>,
	);
}

test("each member shows its role, its state and, when it is held, why", () => {
	const html = render([
		{ ...COORDINATOR, status: "working", stateReason: "working" },
		{ ...RECON, stateReason: "model_error", stateDetail: "模型请求失败：429" },
		{ ...AUDIT, stateReason: "queued_slot", stateDetail: "等待并发槽位" },
	]);
	for (const expected of ["@coordinator", "@recon", "@audit", "工作中", "等待", "模型错误", "模型请求失败：429", "等待并发槽位"])
		expect(html, expected).toContain(expected);
	// What a member runs as, and what it has to show for it.
	expect(html).toContain("预设：Web 侦察");
	expect(html).not.toContain("模型</th>");
	expect(html).toContain("漏洞：2");
	expect(html).toContain("Token：1,000");
});

test("a member's assignments carry readable states, and a cancelled one is not listed", () => {
	const cancelled = { ...ASSIGNMENT, id: "assign-2", seq: 2, title: "已取消的分工", status: "cancelled" as const };
	const html = render(TEAM, [ASSIGNMENT, cancelled]);
	expect(html).toContain("登录面排查 (已通过)");
	// The verifier holds the assignment too.
	expect(html.match(/登录面排查 \(已通过\)/g)).toHaveLength(2);
	expect(html).not.toContain("已取消的分工");
});

test("the last thing a member said is said in words, offered as a jump, and a silent member is shown as silent", () => {
	const html = render([RECON, member({ id: "m-new", name: "new", handle: "new" })]);
	// Not the body with its identifiers (`【候选成果 v2】分工 assign-1`), but what the post did.
	expect(html).toContain("提交成果 v2：「登录面排查」");
	expect(html).toContain("#6");
	expect(html).not.toContain("assign-1");
	expect(html).toContain("暂无发言");
});

test("only a member that has a conversation can be opened in the chat; the coordinator has none to open, but is the one to write to", () => {
	const withSession = render([COORDINATOR, RECON, AUDIT]);
	expect(withSession.match(/>在对话中查看<\/span>/g)).toHaveLength(1);
	expect(render([COORDINATOR]).match(/>在对话中查看<\/span>/g)).toBeNull();
	expect(withSession.match(/>发消息<\/span>/g)).toHaveLength(1);
	expect(render([RECON, AUDIT]).match(/>发消息<\/span>/g)).toBeNull();
});

test("only an executor offers a private local board to open", () => {
	// RECON is the only executor in the fixture team; neither the coordinator nor the verifier has a local board.
	expect(render(TEAM).match(/>小黑板<\/span>/g)).toHaveLength(1);
	expect(render([COORDINATOR, AUDIT])).not.toContain("小黑板");
});

test("a team nobody has joined yet says so", () => {
	expect(render([])).toContain("暂无团队成员");
});
