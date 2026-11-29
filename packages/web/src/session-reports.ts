/** Report-center tools are an explicit, branch-local choice for ordinary conversations. */
import { validateHtmlTemplateFields, validateHtmlTemplateSections } from "./report-html-template.ts";
import type { AnyReportTemplateSnapshot } from "./report-types.ts";

export const SESSION_REPORTS_CUSTOM_TYPE = "sentinel-reports";
export const SESSION_REPORT_TEMPLATE_CUSTOM_TYPE = "sentinel-report-template";

/**
 * The template the branch's reports are written against, of either kind: its
 * data is a Markdown template or an HTML one. undefined means none is chosen on
 * this branch. null is what a conversation from before templates were required
 * carries, that time's explicit "no template": it submits nothing until one is
 * chosen. An entry whose tables no longer parse is skipped, since a report could
 * not be laid out from it either.
 */
export function readSessionReportTemplate(entries: readonly unknown[]): AnyReportTemplateSnapshot | null | undefined {
	let template: AnyReportTemplateSnapshot | null | undefined;
	for (const entry of entries) {
		if (
			!entry ||
			typeof entry !== "object" ||
			!("customType" in entry) ||
			entry.customType !== SESSION_REPORT_TEMPLATE_CUSTOM_TYPE ||
			!("type" in entry) ||
			entry.type !== "custom" ||
			!("data" in entry)
		)
			continue;
		const value = entry.data;
		if (value === null) template = null;
		else if (
			value &&
			typeof value === "object" &&
			"id" in value &&
			typeof value.id === "string" &&
			"name" in value &&
			typeof value.name === "string" &&
			"revision" in value &&
			typeof value.revision === "string"
		) {
			if ("html" in value && typeof value.html === "string" && "fields" in value) {
				try {
					template = {
						id: value.id,
						name: value.name,
						revision: value.revision,
						html: value.html,
						// An entry from before templates had chapters carries no chapter table.
						sections: validateHtmlTemplateSections(("sections" in value ? value.sections : undefined) ?? []),
						fields: validateHtmlTemplateFields(value.fields),
					};
				} catch {
					// A corrupt table leaves the last good entry in place.
				}
			} else if ("markdown" in value && typeof value.markdown === "string")
				template = { id: value.id, name: value.name, revision: value.revision, markdown: value.markdown };
		}
	}
	return template;
}

/** Missing or cleared entries mean off, including conversations created before the switch existed. */
export function readSessionReports(entries: readonly unknown[]): boolean {
	let enabled = false;
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const value = entry as { type?: unknown; customType?: unknown; data?: unknown };
		if (value.type !== "custom" || value.customType !== SESSION_REPORTS_CUSTOM_TYPE) continue;
		if (value.data === null) enabled = false;
		else if (typeof value.data === "object") {
			const next = (value.data as { enabled?: unknown }).enabled;
			if (typeof next === "boolean") enabled = next;
		}
	}
	return enabled;
}
