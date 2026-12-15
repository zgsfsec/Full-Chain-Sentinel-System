import { expect, test } from "vitest";
import { memberSourceLabel, sourceLabelName } from "../src/agent-source.ts";

test("a member's source label is parsed back into its name", () => {
	expect(memberSourceLabel("@recon")).toBe("工程成员「@recon」");
	expect(sourceLabelName(memberSourceLabel("@recon"))).toEqual({ kind: "member", name: "@recon" });
});

test("a record from before Swarm names its task, and any other source is not an agent label", () => {
	expect(sourceLabelName("工程任务「内网打点」")).toEqual({ kind: "legacy-task", name: "内网打点" });
	expect(sourceLabelName("主代理")).toBeUndefined();
	expect(sourceLabelName("工程成员")).toBeUndefined();
	expect(sourceLabelName("子代理 @recon")).toBeUndefined();
});
