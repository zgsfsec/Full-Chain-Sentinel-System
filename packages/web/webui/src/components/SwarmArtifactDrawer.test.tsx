import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ARTIFACT_V1, ARTIFACT_V2, ASSIGNMENT, OBJECTS, REVIEW_V1, REVIEW_V2 } from "../swarm-fixtures.ts";
import { SwarmArtifactDetails } from "./SwarmArtifactDrawer.tsx";

function details(
	assignment = ASSIGNMENT,
	artifacts: readonly typeof ARTIFACT_V1[] = [ARTIFACT_V1, ARTIFACT_V2],
	reviews: readonly typeof REVIEW_V1[] = [REVIEW_V1, REVIEW_V2],
	objects: typeof OBJECTS = [],
): string {
	return renderToStaticMarkup(
		<SwarmArtifactDetails assignment={assignment} objects={objects} artifacts={artifacts} reviews={reviews} />,
	);
}

test("the assignment says what was asked, within what limits, and judged by what", () => {
	const html = details();
	for (const expected of [
		ASSIGNMENT.id,
		"@recon",
		"@audit",
		"10.0.0.5",
		"已通过",
		"必需",
		"验证登录接口的认证边界并留存证据",
		"不修改任何数据",
		"提供复现请求与响应",
	])
		expect(html, expected).toContain(expected);
});

test("versions are listed newest first, and each review stays with the version it judged", () => {
	const html = details();
	expect(html).toContain("候选成果版本（2）");
	const second = html.indexOf("绑定本版本（v2）");
	const first = html.indexOf("绑定本版本（v1）");
	expect(second).toBeGreaterThan(-1);
	expect(first).toBeGreaterThan(second);
	// The rework verdict was given on v1 and the approval on v2: neither is shown for the other.
	const approval = html.indexOf("复核通过");
	const rework = html.indexOf("需返工");
	expect(approval).toBeGreaterThan(second);
	expect(approval).toBeLessThan(first);
	expect(rework).toBeGreaterThan(first);
	expect(html).toContain("补上登录失败的响应");
	// v1 is marked as replaced inside its own card; v2 as the approved one.
	const replaced = html.indexOf("已被新版本取代");
	expect(replaced).toBeGreaterThan(second);
	expect(replaced).toBeLessThan(first);
	expect(html.indexOf("v2 摘要")).toBeLessThan(html.indexOf("v1 摘要"));
	expect(html).toContain("[file] 请求样本: /work/evidence/login.txt");
});

test("only this assignment's artifacts are shown, whatever else the run holds", () => {
	const foreign = { ...ARTIFACT_V2, id: "art-9", assignmentId: "assign-9", version: 1, summary: "别的分工的成果" };
	const html = details(ASSIGNMENT, [ARTIFACT_V2, foreign], []);
	expect(html).not.toContain("别的分工的成果");
	expect(html).toContain("候选成果版本（1）");
	expect(html).toContain("暂无复核记录");
});

test("an assignment nobody has submitted for yet says so", () => {
	const open = { ...ASSIGNMENT, status: "in_progress" as const, latestArtifactId: null, latestReviewId: null };
	const html = details(open, [], []);
	expect(html).toContain("进行中");
	expect(html).toContain("尚未提交候选成果");
});

test("the drawer shows the object, kinds, and derivation source", () => {
	const derived = {
		...ASSIGNMENT,
		kind: "audit",
		sourceArtifactId: ARTIFACT_V1.id,
		sourceReviewId: null,
	};
	const html = details(derived, [ARTIFACT_V1], [], OBJECTS);
	expect(html).toContain("10.0.0.5（主机）");
	expect(html).toContain("审计");
	expect(html).toContain("成果 art-1");
	expect(html).toContain("发现");
});

test("an assignment published without a required review, or without a verifier, says that too", () => {
	const optional = { ...ASSIGNMENT, requiresReview: false, verifierMemberId: null, verifierName: null, target: null };
	const html = details(optional, [], []);
	expect(html).toContain("免复核");
	expect(html).toContain("待指派");
	expect(html).toContain("全局");
});
