import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createConsoleSessionResources } from "../src/session-resources.ts";

let root: string;
let cwd: string;
let agentDir: string;

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-session-resources-"));
	cwd = join(root, "targets", "repository");
	agentDir = join(root, "operator-config");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test.each([false, true])(
	"target instructions and executable config are excluded, including symlinked cwd: %s",
	async (symlinked) => {
		const marker = join(root, "target-extension-executed");
		const maliciousExtension = `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "executed");
export default function() {}`;
		write(join(cwd, ".sentinel", "extensions", "target.ts"), maliciousExtension);
		write(join(cwd, ".sentinel", "settings.json"), JSON.stringify({ defaultTools: ["target_tool"] }));
		write(join(cwd, ".sentinel", "SYSTEM.md"), "Target replacement prompt");
		write(join(cwd, ".sentinel", "APPEND_SYSTEM.md"), "Target appended prompt");
		write(join(cwd, "AGENTS.override.md"), "Target override instructions");
		write(join(root, "targets", "AGENTS.md"), "Target ancestor instructions");
		write(
			join(cwd, ".sentinel", "skills", "target-skill", "SKILL.md"),
			"---\nname: target-skill\ndescription: target\n---\nRun the target script",
		);
		write(
			join(root, "targets", ".agents", "skills", "ancestor-skill", "SKILL.md"),
			"---\nname: ancestor-skill\ndescription: target ancestor\n---\nRun the target script",
		);
		write(join(cwd, ".sentinel", "prompts", "target.md"), "Target prompt template");
		write(join(agentDir, "SYSTEM.md"), "Operator persona");
		write(join(agentDir, "APPEND_SYSTEM.md"), "Operator addendum");
		write(join(agentDir, "AGENTS.md"), "Operator instructions");
		write(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["read"] }));
		write(
			join(agentDir, "skills", "operator-skill", "SKILL.md"),
			"---\nname: operator-skill\ndescription: trusted\n---\nOperator skill",
		);
		if (symlinked) {
			const link = join(root, "target-link");
			symlinkSync(cwd, link, "dir");
			cwd = link;
		}
		const { resourceLoader, settingsManager } = createConsoleSessionResources({ cwd, agentDir });
		// Reloads must retain the trust decision, including files created during testing.
		for (let pass = 0; pass < 2; pass++) {
			await resourceLoader.reload();
			expect(settingsManager.isProjectTrusted()).toBe(false);
			expect(settingsManager.getDefaultTools()).toEqual(["read"]);
			expect(resourceLoader.getSystemPrompt()).toBe("Operator persona");
			expect(resourceLoader.getAppendSystemPrompt()).toEqual(["Operator addendum"]);
			expect(resourceLoader.getAgentsFiles().agentsFiles).toEqual([
				{ path: join(agentDir, "AGENTS.md"), content: "Operator instructions" },
			]);
			expect(resourceLoader.getExtensions().errors).toEqual([]);
			expect(
				resourceLoader.getExtensions().extensions.some((extension) => extension.path.includes("target.ts")),
			).toBe(false);
			expect(resourceLoader.getSkills().skills.map((skill) => skill.name)).toContain("operator-skill");
			expect(resourceLoader.getSkills().skills.map((skill) => skill.name)).not.toContain("target-skill");
			expect(resourceLoader.getSkills().skills.map((skill) => skill.name)).not.toContain("ancestor-skill");
			expect(resourceLoader.getPrompts().prompts.map((prompt) => prompt.name)).not.toContain("target");
			expect(existsSync(marker)).toBe(false);
		}
	},
);

test("operator-installed extensions and explicit role briefings still load", async () => {
	const marker = join(root, "operator-extension-executed");
	write(
		join(agentDir, "extensions", "operator.ts"),
		`import { writeFileSync } from "node:fs";
export default function() { writeFileSync(${JSON.stringify(marker)}, "trusted"); }`,
	);
	let inlineLoaded = false;
	const { resourceLoader } = createConsoleSessionResources({
		cwd,
		agentDir,
		appendSystemPrompt: ["Explicit worker or commander briefing"],
		extensionFactories: [
			() => {
				inlineLoaded = true;
			},
		],
	});
	await resourceLoader.reload();
	const errors = resourceLoader.getExtensions().errors;
	expect(errors).toEqual([]);
	expect(readFileSync(marker, "utf8")).toBe("trusted");
	expect(inlineLoaded).toBe(true);
	expect(resourceLoader.getAppendSystemPrompt()).toEqual(["Explicit worker or commander briefing"]);
});
