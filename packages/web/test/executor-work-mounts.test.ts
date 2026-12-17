import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { containerNameFor, projectsRoot } from "../src/docker.ts";
import {
	addExecutor,
	ensureExecutorReady,
	findExecutor,
	startExecutor,
	stopExecutor,
	writeExecutorRecords,
} from "../src/executors.ts";
import { addProject, removeProject, setProjectExecutor } from "../src/projects.ts";
import { installFakeDocker } from "./fake-docker.ts";

const roots: string[] = [];
const restores: Array<() => void> = [];

afterEach(() => {
	for (const restore of restores.splice(0)) restore();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(log = true): { root: string; agentDir: string; logPath: string } {
	const root = mkdtempSync(join(tmpdir(), "sentinel-mounts-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const logPath = join(root, "docker.log");
	const fake = installFakeDocker(root, join(root, "legacy-work"), log ? logPath : undefined);
	restores.push(fake.restore);
	return { root, agentDir, logPath };
}

function calls(logPath: string): string[] {
	return existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n") : [];
}

function latestRun(logPath: string, container: string): string {
	const run = calls(logPath).findLast((line) => line.startsWith("run ") && line.includes(`--name ${container} `));
	expect(run).toBeDefined();
	return run ?? "";
}

test("an executor mounts only projects linked to it, and membership changes refresh its mounts", async () => {
	const { agentDir, logPath } = setup();
	const shared = await addExecutor(agentDir, { name: "共享执行器" });
	expect(shared.error).toBeUndefined();
	const sharedId = shared.executor?.id;
	if (!sharedId) throw new Error("执行器未创建");
	const sharedContainer = containerNameFor(sharedId);
	const firstMounts = latestRun(logPath, sharedContainer);
	expect(firstMounts).toContain(`-v ${join(agentDir, "executor-work", sharedId)}:/work`);
	expect(firstMounts).not.toContain(`-v ${projectsRoot()}:/work`);

	const a = await addProject(agentDir, { name: "A", executorId: sharedId });
	const b = await addProject(agentDir, { name: "B", executorId: sharedId });
	const projectA = a.project;
	const projectB = b.project;
	if (!projectA || !projectB) throw new Error("项目未创建");
	const foreign = join(projectsRoot(), "foreign-project");
	mkdirSync(foreign, { recursive: true });
	writeFileSync(join(foreign, "secret.txt"), "not mounted");
	const abMounts = latestRun(logPath, sharedContainer);
	expect(abMounts).toContain(`-v ${projectA.workDir}:/work/${projectA.workDirName}`);
	expect(abMounts).toContain(`-v ${projectB.workDir}:/work/${projectB.workDirName}`);
	expect(abMounts).not.toContain(foreign);
	expect(abMounts).not.toContain(`-v ${projectsRoot()}:/work`);
	expect(abMounts).not.toContain(`-v ${projectsRoot()}:${projectsRoot()}`);

	const second = await addExecutor(agentDir, { name: "第二执行器" });
	const secondId = second.executor?.id;
	if (!secondId) throw new Error("第二执行器未创建");
	const moved = await setProjectExecutor(agentDir, projectB.id, secondId);
	expect(moved.error).toBeUndefined();
	const secondMounts = latestRun(logPath, containerNameFor(secondId));
	expect(secondMounts).toContain(`-v ${projectB.workDir}:/work/${projectB.workDirName}`);
	expect(secondMounts).not.toContain(projectA.workDir);
	const remainingMounts = latestRun(logPath, sharedContainer);
	expect(remainingMounts).toContain(`-v ${projectA.workDir}:/work/${projectA.workDirName}`);
	expect(remainingMounts).not.toContain(projectB.workDir);

	expect((await removeProject(agentDir, projectA.id, "data")).error).toBeUndefined();
	const emptyMounts = latestRun(logPath, sharedContainer);
	expect(emptyMounts).not.toContain(projectA.workDir);
	expect(emptyMounts).not.toContain(projectB.workDir);
	expect(emptyMounts).toContain(`-v ${join(agentDir, "executor-work", sharedId)}:/work`);
});

test("a stopped executor drops its old container on membership change and recreates mounts on start", async () => {
	const { agentDir, logPath } = setup();
	const shared = await addExecutor(agentDir, { name: "共享执行器" });
	const sharedId = shared.executor?.id;
	if (!sharedId) throw new Error("执行器未创建");
	const a = await addProject(agentDir, { name: "A", executorId: sharedId });
	const projectA = a.project;
	if (!projectA) throw new Error("项目未创建");
	const stopped = await stopExecutor(agentDir, sharedId);
	expect(stopped.error).toBeUndefined();

	const b = await addProject(agentDir, { name: "B", executorId: sharedId });
	const projectB = b.project;
	if (!projectB) throw new Error("项目未创建");
	const container = containerNameFor(sharedId);
	expect(calls(logPath)).toContain(`rm -f ${container}`);
	expect((await startExecutor(agentDir, sharedId)).error).toBeUndefined();
	const mounts = latestRun(logPath, container);
	expect(mounts).toContain(`-v ${projectA.workDir}:/work/${projectA.workDirName}`);
	expect(mounts).toContain(`-v ${projectB.workDir}:/work/${projectB.workDirName}`);
	expect(mounts).not.toContain(`-v ${projectsRoot()}:/work`);
});

test("an executor without the new mount layout is rebuilt on first readiness check", async () => {
	const { agentDir, logPath } = setup();
	const createdAt = new Date().toISOString();
	writeExecutorRecords(agentDir, {
		executors: [{ id: "legacy-shared", name: "旧执行器", gateway: false, createdAt }],
	});
	const a = await addProject(agentDir, { name: "A", executorId: "legacy-shared" });
	const projectA = a.project;
	if (!projectA) throw new Error("项目未创建");
	expect(findExecutor(agentDir, "legacy-shared")?.workMountVersion).toBeUndefined();
	expect(await ensureExecutorReady(agentDir, "legacy-shared")).toBe(true);
	expect(findExecutor(agentDir, "legacy-shared")?.workMountVersion).toBe(1);
	const mounts = latestRun(logPath, containerNameFor("legacy-shared"));
	expect(mounts).toContain(`-v ${projectA.workDir}:/work/${projectA.workDirName}`);
	expect(mounts).not.toContain(`-v ${projectsRoot()}:/work`);
});
