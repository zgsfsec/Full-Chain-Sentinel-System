/**
 * The address that opens one report as a page of its own: the console's address with `#report?…` after it. Signed
 * in, the console shows that report and nothing else, whatever project is active and whether or not its container
 * runs: a report is read without one. Nothing here opens anything without the console's login: the link names a
 * report, it does not grant access to it.
 */

export const REPORT_PAGE_HASH = "#report?";

/** The report ids the report API accepts, which are the ids the console gives reports. */
const REPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A project id as the console writes them: a UUID, or the plain word an older project or a test carries. Never a slash or a scheme. */
const PROJECT_ID = /^[A-Za-z0-9._:-]{1,200}$/;

/** The part of an address that names a report, for putting after the console's address. */
export function reportPageHref(projectId: string, id: string): string {
	return `${REPORT_PAGE_HASH}${new URLSearchParams({ projectId, id })}`;
}

/** A link to copy and send: the console as it is open in this browser, with the report named after it. */
export function reportPageUrl(projectId: string, id: string, location: Pick<Location, "origin" | "pathname" | "search"> = window.location): string {
	return `${location.origin}${location.pathname}${location.search}${reportPageHref(projectId, id)}`;
}

/** The report an address names, or null when the address is not a report link or names something that cannot be a report. */
export function parseReportPage(hash: string): { projectId: string; id: string } | null {
	if (!hash.startsWith(REPORT_PAGE_HASH)) return null;
	const query = new URLSearchParams(hash.slice(REPORT_PAGE_HASH.length));
	const projectId = query.get("projectId");
	const id = query.get("id");
	// Only local object identifiers enter this way; it never accepts a destination URL.
	if (!projectId || !PROJECT_ID.test(projectId) || !id || !REPORT_ID.test(id)) return null;
	return { projectId, id };
}
