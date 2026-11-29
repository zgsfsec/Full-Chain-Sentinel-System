/**
 * An HTML report in the report center: the browser fills the report's HTML
 * template and shows the document in a frame of its own. The same document is
 * what gets downloaded, as one file with its images inside.
 */

import { DownloadOutlined } from "@ant-design/icons";
import { Alert, Button, Space, Typography } from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReportDetail } from "../../../src/report-types.ts";
import { getLanguage } from "../i18n.ts";
import { loadReportImages, renderHtmlReport } from "../report-html.tsx";
import "./ReportCenterPage.css";

const tx = (zh: string, en: string) => getLanguage() === "en" ? en : zh;
const failureText = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

/**
 * A document in a frame that allows nothing: no scripts, no access to the
 * console's origin, no navigation. Report content and template alike stay inside.
 */
export function HtmlReportFrame({ html, title, warnings = [] }: {
	html: string; title: string; warnings?: readonly string[];
}) {
	return <div className="report-html">
		{warnings.map((warning) => <Alert key={warning} type="warning" showIcon title={warning} />)}
		<div className="report-html__frame"><iframe sandbox="" srcDoc={html} title={title} /></div>
	</div>;
}

type LoadedImages = { images: Map<string, string>; failed: string[] };
const NO_IMAGES: LoadedImages = { images: new Map(), failed: [] };

export interface HtmlReportState {
	/** The document as last rendered for the view; null before the first rendering, or after a failure. */
	html: string | null;
	warnings: string[];
	/** Why the document could not be rendered; null when it could. */
	error: string | null;
	/** Renders the document without the marks for unfilled fields, for a download. */
	document: () => Promise<string>;
}

/**
 * Renders a report through the HTML template it was submitted with, whenever
 * `active`. `source` is the saved report, or the draft being edited: a draft
 * keeps the report's archived images and its template. `fields` are the values
 * to show: the saved ones and any the operator is still typing. `markUnfilled`
 * is for the console, where an unfilled field and a layout warning are worth a
 * word; a reader gets the report as it is.
 */
export function useHtmlReport(
	source: ReportDetail | null,
	fields: Readonly<Record<string, string>>,
	active: boolean,
	markUnfilled = true,
): HtmlReportState {
	const [loaded, setLoaded] = useState<LoadedImages>(NO_IMAGES);
	const reportId = source?.id ?? null;
	// The archive is read once per report; typing in a draft re-renders, but never re-reads it.
	useEffect(() => {
		if (!source) return;
		const controller = new AbortController();
		setLoaded(NO_IMAGES);
		void loadReportImages(source, controller.signal).then(
			(result) => { if (!controller.signal.aborted) setLoaded(result); },
			() => { /* An image that could not be read is reported in `failed`, never thrown. */ },
		);
		return () => controller.abort();
	}, [reportId]);
	const rendered = useMemo(() => {
		// Only an HTML report has a page to be laid out on; a Markdown one is never rendered here.
		if (!source?.htmlTemplate) return null;
		try {
			const result = renderHtmlReport({
				title: source.title,
				projectName: source.projectName,
				createdAt: source.createdAt,
				markdown: source.markdown,
				template: source.htmlTemplate,
				fields,
				images: loaded.images,
				markUnfilled,
			});
			if (loaded.failed.length > 0)
				result.warnings.push(
					tx(`${loaded.failed.length} 张图片未能载入，文档里显示为不可用。`, `${loaded.failed.length} image(s) could not be loaded and show as unavailable.`),
				);
			return { html: result.html, warnings: result.warnings, error: null };
		} catch (failure) {
			return { html: null, warnings: [], error: failureText(failure) };
		}
	}, [source, fields, loaded, markUnfilled]);
	const document = useCallback(async () => {
		if (!source?.htmlTemplate) throw new Error(tx("这份报告不是 HTML 报告。", "This report is not an HTML report."));
		return renderHtmlReport({
			title: source.title,
			projectName: source.projectName,
			createdAt: source.createdAt,
			markdown: source.markdown,
			template: source.htmlTemplate,
			fields,
			images: loaded.images,
		}).html;
	}, [source, fields, loaded]);
	return active && rendered ? { ...rendered, document } : { html: null, warnings: [], error: null, document };
}

export function ReportHtmlView({ state, onDownload, downloading }: {
	state: HtmlReportState;
	onDownload: () => void;
	downloading: boolean;
}) {
	return <div className="report-html">
		{state.error ? <Alert type="error" showIcon title={state.error} /> : null}
		{state.html ? <>
			<Space wrap className="report-html__bar">
				<Button type="primary" icon={<DownloadOutlined />} loading={downloading} onClick={onDownload}>{tx("下载 HTML 文件", "Download HTML file")}</Button>
				<Typography.Text type="secondary">{tx("单个 .html 文件，图片已内嵌，可直接用浏览器打开或打印成 PDF。", "One .html file with its images inside: open it in a browser or print it to PDF.")}</Typography.Text>
			</Space>
			<HtmlReportFrame html={state.html} title={tx("HTML 报告", "HTML report")} warnings={state.warnings} />
		</> : null}
	</div>;
}
