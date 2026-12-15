import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ARTIFACT_V1, ARTIFACT_V2, ASSIGNMENT, BOARD, OBJECTS, post, REVIEW_V1, REVIEW_V2 } from "../swarm-fixtures.ts";
import { SwarmBoardView } from "./SwarmBoardView.tsx";

function render(posts: typeof BOARD, highlightSeq: number | null = null, objects: typeof OBJECTS = []): string {
	return renderToStaticMarkup(
		<SwarmBoardView
			posts={posts}
			objects={objects}
			assignments={[ASSIGNMENT]}
			artifacts={[ARTIFACT_V1, ARTIFACT_V2]}
			reviews={[REVIEW_V1, REVIEW_V2]}
			highlightSeq={highlightSeq}
			onOpenAssignment={() => {}}
		/>,
	);
}

test("posts come in board order, each with its author, role, kind and the members it names", () => {
	const html = render(BOARD);
	const positions = BOARD.map((item) => html.indexOf(`id="swarm-post-${item.seq}"`));
	expect(positions.every((position) => position > -1)).toBe(true);
	expect([...positions].sort((left, right) => left - right)).toEqual(positions);
	for (const expected of ["#2", "@coordinator", "公开分工", "@recon", "【公开分工 assign-1】「登录面排查」", "操作员要求", "系统通知"])
		expect(html, expected).toContain(expected);
});

test("a structured post links to its assignment and shows where that work stands now", () => {
	const html = render(BOARD);
	expect(html).toContain("查看分工「登录面排查」(已通过)");
	expect(html).toContain("成果 v1 · 已被新版本取代");
	expect(html).toContain("成果 v2 · 已通过");
	expect(html).toContain("复核结论：需返工");
	expect(html).toContain("复核结论：复核通过");
	// Evidence is named, not summarized away.
	expect(html).toContain("[file] 请求样本: /work/evidence/login.txt");
});

test("an assignment and its artifacts show their object and kinds", () => {
	const html = render(BOARD, null, OBJECTS);
	expect(html).toContain("对象：10.0.0.5");
	expect(html).toContain("测试");
	expect(html).toContain("发现");
});

test("the post a jump from the graph lands on is the one marked", () => {
	const html = render(BOARD, 5);
	expect(html.match(/swarm-post--highlighted/g)).toHaveLength(1);
	expect(html).toMatch(/id="swarm-post-5"[^>]*class="[^"]*swarm-post--highlighted/);
});

test("what a member wrote is shown as it was written, never as markup", () => {
	const html = render([post(1, { body: "<script>alert(1)</script><img src=x onerror=alert(1)>" })]);
	expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;");
	expect(html).not.toContain("<script>");
	expect(html).not.toContain("<img src=x");
});

test("a board with nothing on it yet says what it is waiting for", () => {
	expect(render([])).toContain("黑板暂无消息");
});
