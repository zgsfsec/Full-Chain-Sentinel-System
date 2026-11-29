/** Markdown templates say what a report contains; HTML templates how it looks. Each kind has its own routes. */
export const REPORT_TEMPLATES_URL = "/api/reports/templates";
export const HTML_REPORT_TEMPLATES_URL = "/api/reports/html-templates";

async function templateRequest<T>(base: string, suffix = "", options?: RequestInit): Promise<T> {
	const response = await fetch(`${base}${suffix}`, options);
	const body = (await response.json()) as T & { error?: string };
	if (!response.ok) throw new Error(body.error ?? `请求失败（${response.status}）`);
	return body;
}

export function reportTemplateRequest<T>(suffix = "", options?: RequestInit): Promise<T> {
	return templateRequest<T>(REPORT_TEMPLATES_URL, suffix, options);
}

export function htmlReportTemplateRequest<T>(suffix = "", options?: RequestInit): Promise<T> {
	return templateRequest<T>(HTML_REPORT_TEMPLATES_URL, suffix, options);
}
