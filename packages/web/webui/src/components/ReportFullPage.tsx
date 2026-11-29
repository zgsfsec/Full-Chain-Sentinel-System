/**
 * A report as a page of its own, reached from its link (`#report?projectId=…&id=…`): the report has the whole
 * window, as the page that was downloaded would show it. Nothing of the console is here: no navigation, no notice,
 * no mark for a field left empty. Only what keeps the report from being shown says so, with the way back. It runs
 * inside the signed-in console, so the link opens nothing for anyone who could not sign in and read the report.
 */
import { ArrowLeftOutlined } from "@ant-design/icons";
import { Button, Result, Skeleton, Space } from "antd";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { ReportDetail } from "../../../src/report-types.ts";
import { getLanguage } from "../i18n.ts";
import { parseReportPage } from "../report-link.ts";
import { readJson } from "../read-json.ts";
import { ReportHeader, ReportMarkdown, reportUrl } from "./ReportCenterPage.tsx";
import { useHtmlReport } from "./ReportHtmlView.tsx";
import "./ReportCenterPage.css";

const tx = (zh: string, en: string) => getLanguage() === "en" ? en : zh;

export function ReportFullPage({ hash }: { hash: string }) {
	const route = parseReportPage(hash);
	const [report, setReport] = useState<ReportDetail | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		if (!route) return;
		const controller = new AbortController();
		setError(null);
		void readJson<ReportDetail>(reportUrl(route.projectId, route.id), controller.signal)
			.then((next) => { if (!controller.signal.aborted) setReport(next); })
			.catch((failure: unknown) => {
				if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
			});
		return () => controller.abort();
	}, [route?.projectId, route?.id, attempt]);
	// Read, not checked: no mark for a field left empty, no word about how the template and the report line up.
	const html = useHtmlReport(report, report?.fields ?? {}, report?.kind === "html", false);
	const back = <Button href="#" icon={<ArrowLeftOutlined />}>{tx("返回控制台", "Back to console")}</Button>;
	let body: ReactNode;
	if (!route)
		body = <Result status="warning" title={tx("报告链接无效", "Invalid report link")} subTitle={tx("请从报告中心重新打开。", "Open the report again from the report center.")} extra={back} />;
	else if (error)
		body = <Result status="warning" title={tx("报告打不开", "The report could not be opened")} subTitle={error} extra={<Space>{back}<Button onClick={() => setAttempt((value) => value + 1)}>{tx("重试", "Retry")}</Button></Space>} />;
	// The report is fetched after the first render; until then the page says it is on its way.
	else if (!report) body = <Skeleton active paragraph={{ rows: 10 }} />;
	// A Markdown report is a document: it is laid out on the page itself.
	else if (report.kind !== "html")
		body = <article className="report-document report-fullpage__paper"><ReportHeader report={report} /><ReportMarkdown report={report} /></article>;
	// An HTML report is a page of its own, in all of the window and scrolling there.
	else if (html.error)
		body = <Result status="warning" title={tx("报告显示不了", "The report could not be displayed")} subTitle={html.error} extra={back} />;
	else body = <iframe className="report-fullpage__page" sandbox="" srcDoc={html.html ?? ""} title={report.title} />;
	const framed = !!report && report.kind === "html" && !html.error;
	return <main className={`report-fullpage${framed ? " report-fullpage--page" : ""}`} aria-label={tx("报告整页视图", "Report full page")}>{body}</main>;
}
