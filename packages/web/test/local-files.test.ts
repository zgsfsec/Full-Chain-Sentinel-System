import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	localDeletePath,
	localDownloadFile,
	localListFiles,
	localMakeDirectory,
	localReadFilePreview,
	localRenamePath,
	localWriteFile,
	resolveLocalPath,
} from "../src/local-files.ts";

let root = "";
let workDir = "";
let outside = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-local-files-"));
	workDir = join(root, "work");
	outside = join(root, "outside");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

test("relative paths resolve below the work directory and absolute host paths are unrestricted", async () => {
	const written = await localWriteFile(workDir, "notes/a.txt", Buffer.from("inside"));
	expect(written.path).toBe(join(workDir, "notes", "a.txt"));
	expect(readFileSync(written.path, "utf8")).toBe("inside");

	const absolute = join(outside, "secret.txt");
	const result = await localWriteFile(workDir, absolute, Buffer.from("outside"));
	expect(result.path).toBe(absolute);
	expect(resolveLocalPath(workDir, "notes/../notes/a.txt")).toBe(join(workDir, "notes", "a.txt"));
	const preview = await localReadFilePreview(workDir, absolute);
	expect(preview).toMatchObject({ path: absolute, kind: "text", text: "outside" });
});

test("listing returns host absolute paths and downloads arbitrary host files", async () => {
	await localWriteFile(workDir, "a.txt", Buffer.from("a"));
	await localWriteFile(workDir, "dir/b.txt", Buffer.from("b"));
	const listed = await localListFiles(workDir, "");
	expect(listed.path).toBe(resolve(workDir));
	expect(listed.entries.map((entry) => entry.name)).toEqual(["dir", "a.txt"]);
	expect(listed.entries.find((entry) => entry.name === "a.txt")?.path).toBe(join(workDir, "a.txt"));

	const absolute = join(outside, "download.txt");
	await localWriteFile(workDir, absolute, Buffer.from("outside"));
	const downloaded = await localDownloadFile(workDir, absolute);
	expect(downloaded.path).toBe(absolute);
	expect(Buffer.from(downloaded.data, "base64").toString("utf8")).toBe("outside");
});

test("renames and deletes host paths outside the project while protecting roots", async () => {
	const source = join(outside, "one.txt");
	const target = join(outside, "two.txt");
	await localWriteFile(workDir, source, Buffer.from("one"));
	await localRenamePath(workDir, source, target);
	expect(readFileSync(target, "utf8")).toBe("one");

	await expect(localDeletePath(workDir, "")).rejects.toThrow("不允许操作项目根目录");
	await expect(localDeletePath(workDir, resolve("/"))).rejects.toThrow("不允许操作项目根目录");
	await expect(localRenamePath(workDir, target, join(outside, "one.txt"))).resolves.toEqual({
		from: target,
		to: join(outside, "one.txt"),
	});
	await localDeletePath(workDir, join(outside, "one.txt"));
	expect(() => readFileSync(join(outside, "one.txt"))).toThrow();
});

test("creates nested directories and refuses to replace a file with a directory", async () => {
	const created = await localMakeDirectory(workDir, join(outside, "nested"));
	expect(created.path).toBe(join(outside, "nested"));
	await localWriteFile(workDir, join(outside, "file"), Buffer.from("x"));
	await expect(localMakeDirectory(workDir, join(outside, "file"))).rejects.toThrow("新建目录失败：目标已存在");
});
