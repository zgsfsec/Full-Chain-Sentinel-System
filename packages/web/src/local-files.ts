/**
 * Host file access for the console's file panel in a local executor project.
 *
 * Unlike container projects, local paths are host paths and are deliberately
 * not confined to the project work directory. Relative paths resolve against
 * that directory; absolute paths are used as given.
 */

import {
	closeSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { t } from "./i18n.ts";
import type { SentinelFileEntry, SentinelFilePreview } from "./protocol.ts";

/** Bytes returned for an inline preview (text or image). */
const PREVIEW_MAX_BYTES = 256 * 1024;

/** Largest single upload or download. */
const TRANSFER_MAX_BYTES = 32 * 1024 * 1024;

const IMAGE_MIME_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".bmp": "image/bmp",
	".svg": "image/svg+xml",
};

function checkAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
}

/** Resolve an operator-supplied path; relative names are below workDir. */
export function resolveLocalPath(workDir: string, input: string): string {
	const trimmed = (input ?? "").trim();
	if (trimmed.includes("\0")) throw new Error(t("路径包含非法字符"));
	if (trimmed === "") return resolve(workDir);
	return resolve(resolve(workDir), trimmed);
}

function errorCode(error: unknown): string | undefined {
	return (error as { code?: string }).code;
}

function protectedRoot(workDir: string): (target: string) => boolean {
	const root = resolve(workDir);
	return (target) => target === root || target === parse(target).root;
}

function isPermissionError(error: unknown): boolean {
	const code = errorCode(error);
	return code === "EACCES" || code === "EPERM";
}

function describeListError(error: unknown): Error {
	const code = errorCode(error);
	if (code === "ENOENT" || code === "ENOTDIR") return new Error(t("目录不存在或不可读"));
	if (isPermissionError(error)) return new Error(t("读取目录失败：权限不足"));
	return error instanceof Error ? error : new Error(String(error));
}

function isBinary(bytes: Buffer): boolean {
	return bytes.subarray(0, 8000).includes(0);
}

export async function localListFiles(
	workDir: string,
	path: string,
	signal?: AbortSignal,
): Promise<{ path: string; entries: SentinelFileEntry[] }> {
	checkAborted(signal);
	const target = resolveLocalPath(workDir, path);
	let names: string[];
	try {
		names = readdirSync(target);
	} catch (error) {
		throw describeListError(error);
	}
	const entries = names.map((name) => describeEntry(target, name));
	entries.sort(byTypeThenName);
	checkAborted(signal);
	return { path: target, entries };
}

function describeEntry(hostDir: string, name: string): SentinelFileEntry {
	const full = join(hostDir, name);
	let type: SentinelFileEntry["type"] = "file";
	let size = 0;
	let mtime = 0;
	try {
		const info = statSync(full);
		type = info.isDirectory() ? "dir" : "file";
		size = info.isDirectory() ? 0 : info.size;
		mtime = Math.floor(info.mtimeMs / 1000);
	} catch {
		try {
			const info = lstatSync(full);
			size = info.size;
			mtime = Math.floor(info.mtimeMs / 1000);
		} catch {
			// It disappeared between readdir and stat; list it with zeroes.
		}
	}
	return { name, path: join(hostDir, name), type, size, mtime };
}

function byTypeThenName(a: SentinelFileEntry, b: SentinelFileEntry): number {
	return a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1;
}

export async function localReadFilePreview(
	workDir: string,
	path: string,
	signal?: AbortSignal,
): Promise<SentinelFilePreview> {
	checkAborted(signal);
	const target = resolveLocalPath(workDir, path);
	let fd: number | undefined;
	try {
		fd = openSync(target, "r");
		const info = fstatSync(fd);
		if (!info.isFile()) throw new Error(t("读取文件失败：不是普通文件"));
		const size = info.size;
		const truncated = size > PREVIEW_MAX_BYTES;
		const bytes = Buffer.alloc(Math.min(size, PREVIEW_MAX_BYTES));
		let read = 0;
		while (read < bytes.length) {
			const count = readSync(fd, bytes, read, bytes.length - read, read);
			if (count === 0) break;
			read += count;
		}
		const chunk = bytes.subarray(0, read);
		checkAborted(signal);
		const mimeType = IMAGE_MIME_TYPES[pathExt(target)];
		if (isBinary(chunk)) {
			if (mimeType)
				return { path: target, kind: "image", size, truncated, data: chunk.toString("base64"), mimeType };
			return { path: target, kind: "binary", size, truncated };
		}
		return { path: target, kind: "text", size, truncated, text: chunk.toString("utf-8") };
	} catch (error) {
		if (error instanceof Error && error.message.startsWith(t("读取文件失败"))) throw error;
		throw errorFailure("读取文件", error);
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function errorFailure(action: string, error: unknown): Error {
	const code = errorCode(error);
	if (code === "ENOENT" || code === "ENOTDIR") return new Error(t("{action}失败：文件不存在或不可读", { action }));
	if (code === "EACCES" || code === "EPERM") return new Error(t("{action}失败：权限不足", { action }));
	const detail = error instanceof Error ? error.message : String(error);
	return new Error(t("{action}失败：{detail}", { action, detail }));
}

/** Lowercased extension, kept separate so only filesystem paths reach it. */
function pathExt(file: string): string {
	const base = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
	const dot = base.lastIndexOf(".");
	return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

export async function localDownloadFile(
	workDir: string,
	path: string,
	signal?: AbortSignal,
): Promise<{ path: string; size: number; data: string }> {
	checkAborted(signal);
	const target = resolveLocalPath(workDir, path);
	let info: ReturnType<typeof statSync>;
	try {
		info = statSync(target);
	} catch (error) {
		throw errorFailure("下载", error);
	}
	if (!info.isFile()) throw new Error(t("下载失败：不是普通文件"));
	if (info.size > TRANSFER_MAX_BYTES) {
		throw new Error(t("下载失败：文件超过 {max}MB 上限", { max: TRANSFER_MAX_BYTES / 1024 / 1024 }));
	}
	let data: Buffer;
	try {
		data = readFileSync(target);
	} catch (error) {
		throw errorFailure("下载", error);
	}
	checkAborted(signal);
	return { path: target, size: data.length, data: data.toString("base64") };
}

export async function localWriteFile(
	workDir: string,
	path: string,
	content: Buffer,
	signal?: AbortSignal,
): Promise<{ path: string; size: number }> {
	checkAborted(signal);
	const target = resolveLocalPath(workDir, path);
	if (content.length > TRANSFER_MAX_BYTES) {
		throw new Error(t("上传失败：文件超过 {max}MB 上限", { max: TRANSFER_MAX_BYTES / 1024 / 1024 }));
	}
	try {
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	} catch (error) {
		throw errorFailure("写入", error);
	}
	checkAborted(signal);
	return { path: target, size: content.length };
}

export async function localDeletePath(workDir: string, path: string, signal?: AbortSignal): Promise<void> {
	checkAborted(signal);
	const target = resolveLocalPath(workDir, path);
	if (protectedRoot(workDir)(target)) {
		throw new Error(t("删除失败：不允许操作项目根目录或文件系统根目录"));
	}
	try {
		rmSync(target, { recursive: true });
	} catch (error) {
		throw errorFailure("删除", error);
	}
	checkAborted(signal);
}

export async function localRenamePath(
	workDir: string,
	from: string,
	to: string,
	signal?: AbortSignal,
): Promise<{ from: string; to: string }> {
	checkAborted(signal);
	const source = resolveLocalPath(workDir, from);
	const target = resolveLocalPath(workDir, to);
	if (protectedRoot(workDir)(source) || protectedRoot(workDir)(target)) {
		throw new Error(t("重命名失败：不允许操作项目根目录或文件系统根目录"));
	}
	try {
		lstatSync(source);
	} catch (error) {
		throw errorFailure("重命名", error);
	}
	try {
		lstatSync(target);
		throw new Error(t("重命名失败：目标已存在"));
	} catch (error) {
		if (error instanceof Error && error.message === t("重命名失败：目标已存在")) throw error;
		if (errorCode(error) !== "ENOENT") throw errorFailure("重命名", error);
	}
	try {
		mkdirSync(dirname(target), { recursive: true });
		renameSync(source, target);
	} catch (error) {
		throw errorFailure("重命名", error);
	}
	checkAborted(signal);
	return { from: source, to: target };
}

export async function localMakeDirectory(
	workDir: string,
	path: string,
	signal?: AbortSignal,
): Promise<{ path: string }> {
	checkAborted(signal);
	const target = resolveLocalPath(workDir, path);
	if (protectedRoot(workDir)(target)) throw new Error(t("新建目录失败：目录已存在"));
	try {
		mkdirSync(target, { recursive: true });
	} catch (error) {
		if (errorCode(error) === "EEXIST") throw new Error(t("新建目录失败：目标已存在"));
		throw errorFailure("新建目录", error);
	}
	checkAborted(signal);
	return { path: target };
}
