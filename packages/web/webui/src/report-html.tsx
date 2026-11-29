/**
 * Fills an HTML report template in the browser. The agent writes Markdown; this
 * turns that Markdown, the field values and the title into the finished document
 * a template lays out, for the console to show, download and print.
 *
 * The document is assembled from three trusted sources only: the template (which
 * the server already refused scripts and active content in), HTML rendered from
 * Markdown without its raw HTML, and field values inserted as escaped text.
 *
 * A chart (`{{pie:字段名}}`, `{{bars:字段名}}`) is drawn here from the table its
 * field holds, as static markup. A chapter placed with `{{details:章节名}}` has
 * each of its third-level subsections folded into a native `details` element,
 * closed until opened. The one stylesheet these need is added to the document
 * without specificity, so the template's own styles always win.
 */

import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
	findReportSection,
	HTML_PLACEHOLDER_PATTERN,
	parseHtmlPlaceholder,
	splitReportSections,
	type ReportSection,
} from "../../src/report-html-template.ts";
import type { HtmlReportTemplateSnapshot, ReportDetail } from "../../src/report-types.ts";
import { getLanguage } from "./i18n.ts";

const tx = (zh: string, en: string) => (getLanguage() === "en" ? en : zh);
/** What a field with no value shows as. */
const EMPTY_FIELD = "—";

export interface HtmlReportInput {
	title: string;
	projectName: string;
	/** ISO date. */
	createdAt: string;
	markdown: string;
	template: HtmlReportTemplateSnapshot;
	fields: Readonly<Record<string, string>>;
	/** Archived images by their Markdown reference, as data URLs; one missing here shows as unavailable. */
	images?: ReadonlyMap<string, string>;
	/** Mark an unfilled field where it goes, so the console's preview shows what is still to fill in. */
	markUnfilled?: boolean;
}

export interface HtmlReportResult {
	/** A complete document, ready for a sandboxed frame or a file. */
	html: string;
	/** What the template and the report did not line up on, for the operator to see. */
	warnings: string[];
}

interface Heading {
	id: string;
	level: number;
	text: string;
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (character) => {
		switch (character) {
			case "&":
				return "&amp;";
			case "<":
				return "&lt;";
			case ">":
				return "&gt;";
			case '"':
				return "&quot;";
			default:
				return "&#39;";
		}
	});
}

function textOf(children: ReactNode): string {
	if (typeof children === "string" || typeof children === "number") return String(children);
	if (Array.isArray(children)) return children.map(textOf).join("");
	if (children && typeof children === "object" && "props" in children)
		return textOf((children as { props: { children?: ReactNode } }).props.children);
	return "";
}

interface TocNode {
	heading: Heading;
	children: TocNode[];
}

/** Each heading nests under the nearest heading before it that is one level up. */
function tocTree(headings: readonly Heading[]): TocNode[] {
	const roots: TocNode[] = [];
	const stack: TocNode[] = [];
	for (const heading of headings) {
		const node: TocNode = { heading, children: [] };
		while (stack.length > 0 && stack[stack.length - 1].heading.level >= heading.level) stack.pop();
		(stack.at(-1)?.children ?? roots).push(node);
		stack.push(node);
	}
	return roots;
}

function tocHtml(nodes: readonly TocNode[]): string {
	if (nodes.length === 0) return "";
	return `<ul>${nodes
		.map(
			(node) =>
				`<li><a href="#${node.heading.id}">${escapeHtml(node.heading.text)}</a>${tocHtml(node.children)}</li>`,
		)
		.join("")}</ul>`;
}

/**
 * The table of contents. A lone top-level heading is the document's title, which
 * the template usually shows on its own, so it is left out; everything else is
 * listed. A report whose chapters are the top level keeps them all.
 */
function tableOfContents(headings: readonly Heading[]): string {
	const top = Math.min(...headings.map((heading) => heading.level));
	const loneTitle = headings.filter((heading) => heading.level === top).length === 1;
	return tocHtml(tocTree(loneTitle ? headings.filter((heading) => heading.level !== top) : headings));
}

/** One Markdown fragment to HTML, numbering its headings and recording them for the table of contents. */
function renderMarkdown(
	markdown: string,
	images: ReadonlyMap<string, string>,
	headings: Heading[],
	nextId: () => string,
): string {
	const heading = (level: number) => ({ children }: { children?: ReactNode }) => {
		const id = nextId();
		headings.push({ id, level, text: textOf(children) });
		switch (level) {
			case 1:
				return <h1 id={id}>{children}</h1>;
			case 3:
				return <h3 id={id}>{children}</h3>;
			case 4:
				return <h4 id={id}>{children}</h4>;
			case 5:
				return <h5 id={id}>{children}</h5>;
			case 6:
				return <h6 id={id}>{children}</h6>;
			default:
				return <h2 id={id}>{children}</h2>;
		}
	};
	return renderToStaticMarkup(
		<Markdown
			remarkPlugins={[remarkGfm]}
			skipHtml
			// Every image source passes through `urlTransform` first, so what reaches the component is the archived
			// data already, or nothing when the report never archived that image.
			urlTransform={(url, key) => (key === "src" ? (images.get(url) ?? "") : defaultUrlTransform(url))}
			components={{
				h1: heading(1),
				h2: heading(2),
				h3: heading(3),
				h4: heading(4),
				h5: heading(5),
				h6: heading(6),
				a: ({ children, href }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
				img: ({ src, alt }) =>
					typeof src === "string" && src ? (
						<img src={src} alt={alt ?? ""} />
					) : (
						<span className="report-image-missing">{tx("图片不可用", "Image unavailable")}{alt ? ` · ${alt}` : ""}</span>
					),
			}}
		>
			{markdown}
		</Markdown>,
	);
}

function formatCreatedAt(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime())
		? iso
		: date.toLocaleString(getLanguage() === "en" ? "en-US" : "zh-CN", { hour12: false });
}

/** One row of the table a chart is drawn from: what a slice or a bar is named, and how much of it there is. */
export interface ChartRow {
	label: string;
	value: number;
}

/**
 * The rows a chart is drawn from: the table of a Markdown field, whose first
 * cell names a row and second cell counts it. The header and the alignment row
 * carry no count, so they drop out on their own, and so does a row without a
 * positive number.
 */
export function chartRows(markdown: string): ChartRow[] {
	const rows: ChartRow[] = [];
	for (const line of markdown.split(/\r?\n/)) {
		if (!line.trim().startsWith("|")) continue;
		const cells = line
			.trim()
			.replace(/^\|/, "")
			.replace(/\|$/, "")
			.split("|")
			.map((cell) => cell.trim());
		const value = Number(cells[1]?.replace(/[,\s]/g, ""));
		if (!cells[0] || !Number.isFinite(value) || value <= 0) continue;
		rows.push({ label: cells[0], value });
	}
	return rows;
}

/**
 * The colors of a chart. A template matches them to its own palette through
 * these variables; what follows each comma is what a template gets without
 * setting any, and what reads on a light page and a dark one alike.
 */
const NAMED_COLORS: readonly [RegExp, string][] = [
	[/严重|危急|\bcritical\b/i, "var(--report-high, #e11d48)"],
	[/高危|\bhigh\b/i, "var(--report-high, #e11d48)"],
	[/中危|\bmedium\b/i, "var(--report-mid, #f59e0b)"],
	[/低危|\blow\b/i, "var(--report-low, #10b981)"],
	// Only the severity by itself: 「信息泄露」 is a kind of finding, not a level.
	[/^(信息级?|提示|info\w*)$/i, "var(--report-chart-muted, #94a3b8)"],
];
const PALETTE = [
	"var(--report-chart-1, #4f46e5)",
	"var(--report-chart-2, #06b6d4)",
	"var(--report-chart-3, #ec4899)",
	"var(--report-chart-4, #84cc16)",
	"var(--report-chart-5, #f97316)",
	"var(--report-chart-6, #94a3b8)",
];

/** A severity is always drawn in its own color; anything else takes the next color of the palette. */
const sliceColor = (row: ChartRow, index: number): string =>
	NAMED_COLORS.find(([pattern]) => pattern.test(row.label))?.[1] ?? PALETTE[index % PALETTE.length];

/** A share of the whole in percent, with a decimal only where it needs one. */
function share(value: number, total: number): string {
	const percent = (value / total) * 100;
	const rounded = Number(percent.toFixed(1));
	return String(Number.isInteger(rounded) ? Math.round(percent) : rounded);
}

/**
 * What the console's own additions to the page need to hold together: the
 * charts, and the headings it keeps inside folded items. Every selector carries
 * no specificity, so the template's own styles win.
 */
const CONTENT_CSS = `
:where(.report-chart){box-sizing:border-box;display:flex;flex-wrap:wrap;align-items:center;gap:20px 24px;width:100%;margin:16px 0;font:inherit;color:inherit}
:where(.report-chart-pie){flex:none;width:168px;height:168px}
:where(.report-chart)>figcaption{flex:1 1 240px;min-width:0}
:where(.report-chart-ring){stroke:var(--report-track,color-mix(in srgb,currentColor 16%,transparent))}
:where(.report-chart-total){font-size:34px;font-weight:800;fill:var(--report-ink,currentColor)}
:where(.report-chart-caption){font-size:11px;font-weight:600;letter-spacing:.12em;fill:var(--report-muted,color-mix(in srgb,currentColor 70%,transparent))}
:where(.report-chart-legend){display:grid;gap:0;width:100%;margin:0;padding:0;list-style:none}
:where(.report-chart-legend>li){display:grid;grid-template-columns:12px minmax(0,1fr) auto 52px;align-items:center;gap:10px;margin:0;padding:8px 0;border-bottom:1px dashed var(--report-line,color-mix(in srgb,currentColor 18%,transparent));font-size:13.5px}
:where(.report-chart-legend>li:last-child){border-bottom:0}
:where(.report-chart-swatch){width:12px;height:12px;border-radius:3px;background:var(--slice)}
:where(.report-chart-legend b){font-size:15px;font-variant-numeric:tabular-nums}
:where(.report-chart-legend em){font-style:normal;font-variant-numeric:tabular-nums;text-align:right;color:var(--report-muted,color-mix(in srgb,currentColor 70%,transparent))}
:where(.report-chart-bars){display:grid;gap:12px;width:100%;margin:0;padding:0;list-style:none}
:where(.report-chart-bars>li){display:grid;grid-template-columns:104px minmax(0,1fr) 32px;align-items:center;gap:12px;margin:0;font-size:13.5px}
:where(.report-chart-track){display:block;height:8px;border-radius:99px;background:var(--report-track,color-mix(in srgb,currentColor 16%,transparent));overflow:hidden}
:where(.report-chart-fill){display:block;height:100%;border-radius:99px;background:var(--slice)}
:where(.report-chart-bars b){font-variant-numeric:tabular-nums;text-align:right}
:where(.report-chart-empty){flex:1 1 100%;padding:18px;border:1px dashed var(--report-line,color-mix(in srgb,currentColor 24%,transparent));border-radius:8px;font-size:13px;text-align:center;color:var(--report-muted,color-mix(in srgb,currentColor 70%,transparent))}
:where(.report-item-heading){display:none}
`;

/** The document with the console's stylesheet added once, as the last one in the head. */
function withContentStyles(document: string): string {
	const stylesheet = `<style id="report-content">${CONTENT_CSS}</style>`;
	const head = /<\/head\s*>/i.exec(document);
	return head ? `${document.slice(0, head.index)}${stylesheet}${document.slice(head.index)}` : stylesheet + document;
}

/** A ring with one arc per row, the total in the middle, and a legend with counts and shares. */
function pieChart(rows: readonly ChartRow[]): string {
	const total = rows.reduce((sum, row) => sum + row.value, 0);
	const radius = 72;
	const circumference = 2 * Math.PI * radius;
	let offset = 0;
	const arcs = rows
		.map((row, index) => {
			const length = (row.value / total) * circumference;
			const arc = `<circle cx="100" cy="100" r="${radius}" fill="none" stroke-width="24" style="stroke:${sliceColor(row, index)}" stroke-dasharray="${Math.max(length - 2, 0)} ${circumference}" stroke-dashoffset="${-offset}"/>`;
			offset += length;
			return arc;
		})
		.join("");
	const legend = rows
		.map(
			(row, index) =>
				`<li style="--slice:${sliceColor(row, index)}"><i class="report-chart-swatch"></i><span>${escapeHtml(row.label)}</span><b>${row.value}</b><em>${share(row.value, total)}%</em></li>`,
		)
		.join("");
	const described = rows.map((row) => `${row.label} ${row.value}`).join("，");
	return `<figure class="report-chart"><svg class="report-chart-pie" viewBox="0 0 200 200" role="img" aria-label="${escapeHtml(`${tx("饼图", "Pie chart")}：${described}，${tx("总计", "total")} ${total}`)}"><g transform="rotate(-90 100 100)"><circle cx="100" cy="100" r="${radius}" fill="none" class="report-chart-ring" stroke-width="24"/>${arcs}</g><text x="100" y="104" text-anchor="middle" class="report-chart-total">${total}</text><text x="100" y="126" text-anchor="middle" class="report-chart-caption">${tx("总计", "total")}</text></svg><figcaption><ul class="report-chart-legend">${legend}</ul></figcaption></figure>`;
}

/** One bar per row, sized against the largest row, with the count beside it. */
function barChart(rows: readonly ChartRow[]): string {
	const most = Math.max(0, ...rows.map((row) => row.value));
	const bars = rows
		.map(
			(row, index) =>
				`<li style="--slice:${sliceColor(row, index)}"><span>${escapeHtml(row.label)}</span><span class="report-chart-track"><span class="report-chart-fill" style="width:${most > 0 ? Math.round((row.value / most) * 100) : 0}%"></span></span><b>${row.value}</b></li>`,
		)
		.join("");
	return `<figure class="report-chart"><figcaption><ul class="report-chart-bars">${bars}</ul></figcaption></figure>`;
}

/**
 * A chapter's text in blocks that each open with a third-level heading, whatever
 * precedes the first of them first. A `###` line inside a code block is code,
 * so it opens nothing.
 */
export function splitSubsections(body: string): string[] {
	const blocks: string[] = [];
	let current: string[] = [];
	let fence: { mark: string; length: number } | undefined;
	const flush = () => {
		if (current.some((line) => line.trim())) blocks.push(current.join("\n"));
		current = [];
	};
	for (const line of body.split("\n")) {
		const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence) {
			current.push(line);
			// A fence closes with a line of the same mark, at least as long, and nothing after it.
			if (marker && marker[1][0] === fence.mark && marker[1].length >= fence.length && !marker[2].trim())
				fence = undefined;
			continue;
		}
		if (marker && !(marker[1][0] === "`" && marker[2].includes("`"))) {
			fence = { mark: marker[1][0], length: marker[1].length };
			current.push(line);
			continue;
		}
		if (/^\s{0,3}#{3}(?:\s|$)/.test(line)) {
			flush();
			current = [line];
			continue;
		}
		current.push(line);
	}
	flush();
	return blocks;
}

/**
 * A chapter with each of its third-level subsections folded into an item the
 * reader opens. It is HTML's own folding, so the page needs no script for it.
 *
 * The summary shows the subsection's heading. The heading itself, with the id
 * the contents link to, stays first inside the content, out of sight: a browser
 * opens a folded item by itself when a link leads to something inside it, but
 * not when that thing is the summary, which is always in view.
 */
function foldChapter(section: ReportSection, render: (markdown: string) => string): string {
	// The chapter's heading is rendered first, so the headings keep the order they are read in: the contents nest by it.
	const heading = render(section.heading);
	const parts = splitSubsections(section.body).map((block) => {
		if (!block.trimStart().startsWith("###")) return render(block);
		const lineEnd = block.indexOf("\n");
		const titled = render(lineEnd === -1 ? block : block.slice(0, lineEnd));
		const id = /\s(id="[^"]*")/.exec(titled);
		const summary = `<summary class="report-item-summary">${id ? titled.replace(id[0], "") : titled}</summary>`;
		const content = lineEnd === -1 ? "" : render(block.slice(lineEnd + 1));
		// A heading with nothing under it is a heading, not an item that opens onto nothing.
		if (!content.trim()) return titled;
		return `<details class="report-item">${summary}<div class="report-item-body">${titled.replace(/^<h3 /, '<h3 class="report-item-heading" ')}\n${content}</div></details>`;
	});
	return [heading, ...parts].join("\n");
}

/** Fill the template: a complete document, and what did not line up. */
export function renderHtmlReport(input: HtmlReportInput): HtmlReportResult {
	const warnings: string[] = [];
	const images = input.images ?? new Map<string, string>();
	const headings: Heading[] = [];
	let ids = 0;
	const render = (markdown: string) => renderMarkdown(markdown, images, headings, () => `h-${++ids}`);

	const placeholders = [...input.template.html.matchAll(HTML_PLACEHOLDER_PATTERN)];
	// A report opens with its title as a top-level heading, as every Markdown
	// template has it. A template that shows `{{title}}` already shows that title,
	// so the body's opening heading is dropped there instead of printing it twice.
	const showsTitle = placeholders.some((match) => parseHtmlPlaceholder(match[1]).kind === "title");
	const markdown = showsTitle ? input.markdown.replace(/^[ \t]*#[ \t]+[^\n]*\n?/, "") : input.markdown;

	// The report in pieces, so a template can place a chapter on its own. A placed
	// chapter keeps its heading, which is what numbers it and puts it in the contents.
	const { preamble, sections } = splitReportSections(markdown);
	const intro = render(preamble);
	// A chapter placed with `{{details}}` has its third-level subsections folded, one item each.
	const folded = new Set(
		placeholders.flatMap((match) => {
			const placeholder = parseHtmlPlaceholder(match[1]);
			return placeholder.kind === "details" ? [placeholder.name] : [];
		}),
	);
	const chapters = sections.map((section, index) =>
		[...folded].some((name) => findReportSection(sections, name) === index)
			? foldChapter(section, render)
			: render(`${section.heading}\n${section.body}`),
	);
	const contents = tableOfContents(headings);

	const fieldValue = (name: string): string => {
		const field = input.template.fields.find((item) => item.name === name);
		const value = input.fields[name];
		if (value === undefined || value === "") {
			if (input.markUnfilled) {
				const label = field?.label ?? name;
				return `<span class="report-field-unfilled">${escapeHtml(tx(`【待填写：${label}】`, `[To fill in: ${label}]`))}</span>`;
			}
			return EMPTY_FIELD;
		}
		return field?.format === "markdown" ? render(value) : escapeHtml(value);
	};

	const usesBody = placeholders.some((match) => parseHtmlPlaceholder(match[1]).kind === "body");
	const placed = new Set<number>();
	const missing: string[] = [];
	let document = "";
	let copied = 0;
	let lastContentEnd = -1;
	let firstContentStart = -1;
	let charts = 0;
	for (const match of placeholders) {
		const start = match.index ?? 0;
		document += input.template.html.slice(copied, start);
		const placeholder = parseHtmlPlaceholder(match[1]);
		let piece: string;
		switch (placeholder.kind) {
			case "title":
				piece = escapeHtml(input.title);
				break;
			case "project":
				piece = escapeHtml(input.projectName);
				break;
			case "createdAt":
				piece = escapeHtml(formatCreatedAt(input.createdAt));
				break;
			case "toc":
				piece = contents;
				break;
			case "field":
				piece = fieldValue(placeholder.name);
				break;
			case "chart": {
				const field = input.template.fields.find((item) => item.name === placeholder.name);
				const value = input.fields[placeholder.name] ?? "";
				const rows = chartRows(value);
				if (rows.length > 0) {
					piece = placeholder.chart === "pie" ? pieChart(rows) : barChart(rows);
					charts += 1;
				} else if (!value.trim()) {
					// Nothing to draw yet: the gap is marked where the console's preview shows what is still to fill in.
					const inner = fieldValue(placeholder.name);
					piece = `<div class="report-chart-empty">${inner === EMPTY_FIELD ? tx("暂无数据", "No data") : inner}</div>`;
				} else {
					// Something was reported that is not a table of counts: shown as written rather than dropped.
					piece = render(value);
					warnings.push(
						tx(
							`字段「${field?.label ?? placeholder.name}」不是两列表格，画不成图表，已按原文显示。`,
							`The field “${field?.label ?? placeholder.name}” is not a two-column table, so it could not be drawn as a chart and is shown as written.`,
						),
					);
				}
				break;
			}
			case "body":
				piece = [intro, ...chapters].join("\n");
				lastContentEnd = document.length + piece.length;
				break;
			case "section":
			case "details": {
				// A placed chapter keeps its heading, which is what numbers it and lists it in the contents.
				const index = findReportSection(sections, placeholder.name);
				if (index === -1) missing.push(placeholder.name);
				else placed.add(index);
				piece = index === -1 ? "" : chapters[index];
				if (index !== -1 && firstContentStart === -1) firstContentStart = document.length;
				lastContentEnd = document.length + piece.length;
				break;
			}
			default:
				// The server refuses a template with a placeholder it does not know.
				piece = match[0];
		}
		document += piece;
		copied = start + match[0].length;
	}
	document += input.template.html.slice(copied);

	for (const name of missing) warnings.push(tx(`报告里没有章节「${name}」。`, `The report has no section “${name}”.`));
	// A template places the whole report with `{{body}}`, or its chapters one by
	// one with `{{section}}`: the server refuses one that does both. Placing by
	// chapter, nothing of the report is dropped: the opening text stands before
	// the first chapter the template placed, where the report has it, marked so a
	// template can show it as the summary it usually is, and the chapters the
	// template did not place follow the last one, in document order.
	if (!usesBody) {
		const leftover = sections.map((_, index) => index).filter((index) => !placed.has(index));
		if (leftover.length > 0)
			warnings.push(
				tx(
					`模板没有放置这些章节，已接在最后一个章节后面：${leftover.map((index) => sections[index].title).join("、")}`,
					`The template places none of these sections, so they follow the last placed one: ${leftover.map((index) => sections[index].title).join(", ")}`,
				),
			);
		const rest = leftover.map((index) => chapters[index]).join("\n");
		if (rest.trim() && lastContentEnd >= 0)
			document = `${document.slice(0, lastContentEnd)}\n${rest}\n${document.slice(lastContentEnd)}`;
		if (intro.trim() && firstContentStart >= 0)
			document = `${document.slice(0, firstContentStart)}<div class="report-lead">${intro}</div>\n${document.slice(firstContentStart)}`;
	}
	if (input.markUnfilled) {
		const unfilled = input.template.fields.filter(
			(field) => field.source === "operator" && !input.fields[field.name],
		);
		if (unfilled.length > 0)
			warnings.push(
				tx(`报告信息尚未填写：${unfilled.map((field) => field.label).join("、")}`, `Report information not filled in yet: ${unfilled.map((field) => field.label).join(", ")}`),
			);
	}
	const finished = /^\s*<!doctype/i.test(document) ? document : `<!doctype html>\n${document}`;
	// The console's stylesheet comes along when it drew a chart or folded a chapter.
	const own = charts > 0 || document.includes('<details class="report-item">');
	return { html: own ? withContentStyles(finished) : finished, warnings };
}

/** Archived images as data URLs by their Markdown reference, so one HTML file carries them. */
export async function loadReportImages(
	report: ReportDetail,
	signal?: AbortSignal,
): Promise<{ images: Map<string, string>; failed: string[] }> {
	const images = new Map<string, string>();
	const failed: string[] = [];
	const load = async (image: ReportDetail["images"][number]) => {
		try {
			const response = await fetch(
				`/api/reports/${encodeURIComponent(report.id)}/images/${encodeURIComponent(image.id)}?projectId=${encodeURIComponent(report.projectId)}`,
				{ signal },
			);
			if (!response.ok) throw new Error(String(response.status));
			const blob = await response.blob();
			const data = await new Promise<string>((resolve, reject) => {
				const reader = new FileReader();
				reader.onload = () => resolve(String(reader.result));
				reader.onerror = () => reject(reader.error);
				reader.readAsDataURL(blob);
			});
			images.set(image.source, data);
		} catch {
			if (!signal?.aborted) failed.push(image.source);
		}
	};
	await Promise.all(report.images.map(load));
	return { images, failed };
}

/** One self-contained file: the document with its images inside. */
export function downloadHtmlReport(filename: string, html: string): void {
	const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = filename;
	document.body.appendChild(anchor);
	anchor.click();
	anchor.remove();
	window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
