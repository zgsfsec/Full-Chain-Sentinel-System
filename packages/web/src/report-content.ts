/** Parse image references once, snapshot project files, and build portable downloads. */
import { randomUUID } from "node:crypto";
import { dirname, posix, resolve } from "node:path";
import { crc32 } from "node:zlib";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toContainerWorkPath } from "./files.ts";
import {
	collectReportAttachments,
	portableAttachmentLinks,
	REPORT_BUNDLE_MAX_BYTES,
	validateAttachmentLinks,
} from "./report-attachments.ts";
import { resolveReportedFields } from "./report-fields.ts";
import { readProjectFile } from "./report-files.ts";
import { isHtmlTemplateSnapshot, missingReportSections } from "./report-html-template.ts";
import type {
	AnyReportTemplateSnapshot,
	ReportAttachment,
	ReportDetail,
	ReportProvenance,
	ReportTemplateSnapshot,
} from "./report-types.ts";
import type { ArchivedReportImage, ReportStore } from "./reports.ts";

const MAX_MARKDOWN_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_IMAGES = 64;

interface MarkdownNode {
	type: string;
	url?: string;
	alt?: string | null;
	title?: string | null;
	identifier?: string;
	children?: MarkdownNode[];
	position?: { start: { offset?: number }; end: { offset?: number } };
}

interface ImageReference {
	source: string;
	alt: string;
	title?: string | null;
	start: number;
	end: number;
}

function imageReferences(markdown: string): ImageReference[] {
	const tree = fromMarkdown(markdown);
	const nodes: MarkdownNode[] = [];
	const visit = (node: MarkdownNode): void => {
		nodes.push(node);
		for (const child of node.children ?? []) visit(child);
	};
	visit(tree);
	const definitions = new Map<string, MarkdownNode>();
	for (const node of nodes) {
		if (node.type === "definition" && node.identifier && !definitions.has(node.identifier))
			definitions.set(node.identifier, node);
	}
	return nodes.flatMap((node) => {
		const reference =
			node.type === "image"
				? node
				: node.type === "imageReference" && node.identifier
					? definitions.get(node.identifier)
					: undefined;
		const start = node.position?.start.offset;
		const end = node.position?.end.offset;
		return reference?.url && start !== undefined && end !== undefined
			? [{ source: reference.url, alt: node.alt ?? "", title: reference.title, start, end }]
			: [];
	});
}

function imageType(data: Buffer): { extension: string; mimeType: string } {
	if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
		return { extension: "png", mimeType: "image/png" };
	if (data[0] === 255 && data[1] === 216 && data[2] === 255) return { extension: "jpg", mimeType: "image/jpeg" };
	if (/^GIF8[79]a/.test(data.subarray(0, 6).toString("ascii"))) return { extension: "gif", mimeType: "image/gif" };
	if (data.subarray(0, 4).toString() === "RIFF" && data.subarray(8, 12).toString() === "WEBP")
		return { extension: "webp", mimeType: "image/webp" };
	if (data.subarray(0, 2).toString() === "BM") return { extension: "bmp", mimeType: "image/bmp" };
	if (/^(?:\s|<\?xml[^>]*\?>|<!--[\s\S]*?-->)*<svg[\s>]/i.test(data.subarray(0, 4096).toString("utf8")))
		return { extension: "svg", mimeType: "image/svg+xml" };
	throw new Error("图片格式不支持，请使用 PNG、JPEG、GIF、WebP、BMP 或 SVG 文件。");
}

export async function submitReport(options: {
	store: ReportStore;
	provenance: ReportProvenance;
	key: string;
	title: string;
	markdown?: string;
	path?: string;
	attachments?: string[];
	workDir: string;
	container?: string;
	/** Project directory inside the container (/work/<hash>, or /work for legacy). */
	containerRoot?: string;
	/** The project runs directly on the host, so report paths are host paths. */
	local?: boolean;
	/** The template the report is written against, frozen when reports were enabled; an HTML one also names the fields the agent reports. */
	template?: AnyReportTemplateSnapshot | null;
	fields?: unknown;
}): Promise<ReportDetail> {
	const prior = options.store.findSubmission(options.provenance.projectId, options.key);
	if (prior) return prior;
	const title = options.title.trim();
	if (!title || title.length > 120 || /[\r\n]/.test(title))
		throw new Error("报告标题需要 1–120 个字符，且只能占一行。");
	// Settled before any file is read: a report missing what its template requires is refused as it is.
	const htmlTemplate = isHtmlTemplateSnapshot(options.template) ? options.template : null;
	// A Markdown report names the template it was written against; an HTML one is laid out from the page it freezes instead.
	const markdownTemplate: ReportTemplateSnapshot | null =
		!htmlTemplate && options.template && !isHtmlTemplateSnapshot(options.template) ? options.template : null;
	let fields: Record<string, string> = {};
	if (htmlTemplate) {
		const reported = resolveReportedFields(htmlTemplate, options.fields);
		if (reported.error) throw new Error(reported.error);
		fields = reported.fields;
	}
	if ((options.markdown !== undefined) === (options.path !== undefined))
		throw new Error("markdown 和 path 必须且只能提供一个。");
	const markdown =
		options.path !== undefined
			? (
					await readProjectFile(
						options.path,
						options.workDir,
						options.container,
						MAX_MARKDOWN_BYTES,
						options.containerRoot,
						options.local,
					)
				).toString("utf8")
			: (options.markdown ?? "");
	if (!markdown.trim()) throw new Error("报告正文不能为空。");
	if (Buffer.byteLength(markdown) > MAX_MARKDOWN_BYTES) throw new Error("报告正文超过 1 MB 上限。");
	// The chapters an HTML template places are the ones it says the report has.
	if (htmlTemplate) {
		const missing = missingReportSections(htmlTemplate.sections, markdown);
		if (missing.length > 0)
			throw new Error(
				`报告缺少模板要求的章节：${missing.join("、")}。请用这些二级标题补上后重新提交（标题逐字一致，可带编号）。`,
			);
	}
	const documentPath = options.path ? toContainerWorkPath(options.path, options.workDir) : undefined;
	const base = options.local
		? options.path
			? dirname(resolve(options.workDir, options.path))
			: options.workDir
		: documentPath
			? posix.dirname(documentPath)
			: "/work";
	const sources = [...new Set(imageReferences(markdown).map((image) => image.source))];
	if (sources.length > MAX_IMAGES) throw new Error(`每份报告最多包含 ${MAX_IMAGES} 张图片。`);
	const images: ArchivedReportImage[] = [];
	let total = Buffer.byteLength(markdown);
	for (const source of sources) {
		let data: Buffer;
		const inline = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(source);
		if (inline) {
			data = Buffer.from(inline[1], "base64");
		} else {
			if (/^[a-z][a-z0-9+.-]*:/i.test(source) || source.startsWith("//")) {
				throw new Error(
					options.local
						? `请先把图片保存到本地文件（宿主绝对路径或项目工作目录下的相对路径），再使用本地路径引用：${source.slice(0, 200)}`
						: `请先把图片保存到项目工作目录，再使用本地路径引用：${source.slice(0, 200)}`,
				);
			}
			let path: string;
			try {
				path = decodeURIComponent(source.split(/[?#]/, 1)[0]);
			} catch {
				throw new Error(`图片路径编码无效：${source}`);
			}
			const imagePath = options.local ? resolve(base, path) : path.startsWith("/") ? path : posix.join(base, path);
			try {
				data = await readProjectFile(
					imagePath,
					options.workDir,
					options.container,
					MAX_IMAGE_BYTES,
					options.containerRoot,
					options.local,
				);
			} catch (error) {
				throw new Error(`报告图片归档失败（${source}）：${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (data.length > MAX_IMAGE_BYTES) throw new Error(`单张图片超过 8 MB 上限：${source.slice(0, 200)}`);
		total += data.length;
		if (total > MAX_TOTAL_BYTES) throw new Error("报告和图片合计超过 32 MB 上限。");
		const type = imageType(data);
		const id = randomUUID();
		images.push({
			id,
			source,
			filename: `${id}.${type.extension}`,
			mimeType: type.mimeType,
			size: data.length,
			data,
		});
	}
	const attachments = await collectReportAttachments({
		agentDir: options.store.agentDir,
		provenance: options.provenance,
		markdown,
		base,
		workDir: options.workDir,
		container: options.container,
		containerRoot: options.containerRoot,
		local: options.local,
		paths: options.attachments,
		reservedBytes: total,
	});
	return options.store.save({
		provenance: markdownTemplate ? { ...options.provenance, reportTemplate: markdownTemplate } : options.provenance,
		key: options.key,
		title,
		markdown,
		images,
		attachments,
		htmlTemplate,
		fields,
	});
}

/** Editing reuses archived evidence and never needs a running container or the original files. */
export function validateReportEdit(report: ReportDetail, title: string, markdown: string): void {
	if (!title.trim() || title.trim().length > 120 || /[\r\n]/.test(title))
		throw new Error("报告标题需要 1–120 个字符，且只能占一行。");
	if (!markdown.trim()) throw new Error("报告正文不能为空。");
	if (Buffer.byteLength(markdown) > MAX_MARKDOWN_BYTES) throw new Error("报告正文超过 1 MB 上限。");
	if (Buffer.byteLength(markdown) + report.images.reduce((sum, image) => sum + image.size, 0) > MAX_TOTAL_BYTES)
		throw new Error("报告和图片合计超过 32 MB 上限。");
	if (
		Buffer.byteLength(markdown) +
			report.images.reduce((sum, image) => sum + image.size, 0) +
			report.attachments.reduce((sum, file) => sum + file.size, 0) >
		REPORT_BUNDLE_MAX_BYTES
	)
		throw new Error("报告、图片和附件合计超过 128 MB 上限。");
	validateAttachmentLinks(markdown, report.markdown, report.attachments);
	const archived = new Set(report.images.map((image) => image.source));
	for (const image of imageReferences(markdown)) {
		if (!archived.has(image.source))
			throw new Error(`图片尚未归档，请保留已有图片路径：${image.source.slice(0, 160)}`);
	}
}

/** Replaces actual Markdown image nodes, including reference-style images, without touching code examples. */
export function portableReportMarkdown(
	report: ReportDetail,
	attachments: ReportAttachment[] = report.attachments,
): string {
	const images = new Map(report.images.map((image) => [image.source, image.filename]));
	let markdown = report.markdown;
	for (const reference of imageReferences(markdown).reverse()) {
		const filename = images.get(reference.source);
		if (!filename) continue;
		const alt = reference.alt.replace(/[\\[\]]/g, "\\$&");
		const title = reference.title ? ` "${reference.title.replace(/[\\"]/g, "\\$&")}"` : "";
		markdown = `${markdown.slice(0, reference.start)}![${alt}](images/${filename}${title})${markdown.slice(reference.end)}`;
	}
	return portableAttachmentLinks(markdown, attachments);
}

/** ZIP's stored format needs no external archiver and preserves exact Markdown/image bytes. */
export function reportZip(files: { name: string; data: Uint8Array }[]): Buffer {
	const entries: Buffer[] = [];
	const directory: Buffer[] = [];
	let offset = 0;
	for (const file of files) {
		const name = Buffer.from(file.name, "utf8");
		const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data);
		const checksum = crc32(data);
		const header = Buffer.alloc(30);
		header.writeUInt32LE(0x04034b50, 0);
		header.writeUInt16LE(20, 4);
		header.writeUInt16LE(0x0800, 6);
		header.writeUInt16LE(0x0021, 12);
		header.writeUInt32LE(checksum, 14);
		header.writeUInt32LE(data.length, 18);
		header.writeUInt32LE(data.length, 22);
		header.writeUInt16LE(name.length, 26);
		entries.push(header, name, data);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		header.copy(central, 6, 4, 30);
		central.writeUInt32LE(offset, 42);
		directory.push(central, name);
		offset += header.length + name.length + data.length;
	}
	const central = Buffer.concat(directory);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(central.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...entries, central, end]);
}
