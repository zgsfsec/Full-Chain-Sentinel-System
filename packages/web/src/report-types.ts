/** Project-scoped reports shared by the agent tools, HTTP API and console. */
export type ReportSource = "session" | "goal" | "engine";

/**
 * A report is one of two kinds, and so is a template. A Markdown template says
 * what a Markdown report contains. An HTML template says what an HTML report
 * contains and how it looks: the chapters the agent writes, the fields, and the
 * page the console fills them into.
 */
export type ReportTemplateKind = "markdown" | "html";

export interface ReportTemplateSummary {
	id: string;
	name: string;
	revision: string;
	createdAt: string;
	updatedAt: string;
	/** Built-in templates ship with the console: they cannot be edited or deleted, only copied. */
	builtin: boolean;
	kind: ReportTemplateKind;
}

/** Markdown sections, fixed text and writing notes that the agent fills in. */
export interface ReportTemplate extends ReportTemplateSummary {
	kind: "markdown";
	markdown: string;
}

/** One value an HTML template places with `{{field:name}}`. */
export interface HtmlTemplateField {
	/** Placeholder name: letters, digits, `-` and `_`. */
	name: string;
	/** The field's title, shown to the operator and to the agent that reports it. */
	label: string;
	/** What belongs in the field. The agent reads it when it reports the value. */
	description: string;
	/** agent: the agent reports it when it submits the report. operator: the operator fills it in the report center. */
	source: "agent" | "operator";
	/** Agent fields only: a submission without it is refused. */
	required: boolean;
	/** text is inserted escaped; markdown is rendered to HTML first. */
	format: "text" | "markdown";
}

/**
 * One chapter an HTML template places with `{{section:name}}`. The agent writes
 * it as a `##` heading of that name and what follows it; a report without it is
 * refused, which is what makes the template state what the report contains.
 */
export interface HtmlTemplateSection {
	/** The heading it is placed by and written under; numbering is ignored when matched. */
	name: string;
	/** What the chapter holds. The agent reads it when it writes the report. */
	description: string;
}

/** HTML and CSS with placeholders; the console fills them in when the report is shown or exported. */
export interface HtmlReportTemplate extends ReportTemplateSummary {
	kind: "html";
	html: string;
	sections: HtmlTemplateSection[];
	fields: HtmlTemplateField[];
}

export type AnyReportTemplate = ReportTemplate | HtmlReportTemplate;

/** Frozen when a conversation or an engine chooses a template. */
export type ReportTemplateSnapshot = Pick<ReportTemplate, "id" | "name" | "revision" | "markdown">;
export type HtmlReportTemplateSnapshot = Pick<
	HtmlReportTemplate,
	"id" | "name" | "revision" | "html" | "sections" | "fields"
>;
export type AnyReportTemplateSnapshot = ReportTemplateSnapshot | HtmlReportTemplateSnapshot;

export interface ReportTemplateList {
	items: ReportTemplateSummary[];
}

export interface ReportProvenance {
	/** The Markdown template the report was written against; absent on reports archived before templates were required. */
	reportTemplate?: ReportTemplateSnapshot;
	projectId: string;
	projectName: string;
	source: ReportSource;
	sessionId?: string;
	sessionName?: string;
	goalId?: string;
	engineId?: string;
	engineName?: string;
	/** Only on task reports archived when an engineering run still wrote one report per task. */
	taskId?: string;
	taskName?: string;
}

export interface ReportImage {
	id: string;
	source: string;
	filename: string;
	mimeType: string;
	size: number;
}

export interface ReportAttachment {
	id: string;
	/** Original Markdown reference or evidence path. */
	source: string;
	/** Relative path inside the downloaded ZIP. */
	filename: string;
	size: number;
}

export interface ReportSummary extends ReportProvenance {
	id: string;
	title: string;
	createdAt: string;
	imageCount: number;
	size: number;
	/** What the report is: a Markdown document, or a web page the console fills its HTML template with. */
	kind: ReportTemplateKind;
}

export interface ReportDetail extends ReportSummary {
	markdown: string;
	images: ReportImage[];
	attachments: ReportAttachment[];
	revision: string;
	/** The HTML template frozen when an HTML report was submitted; null on a Markdown report. */
	htmlTemplate: HtmlReportTemplateSnapshot | null;
	/** Field values by field name: what the agent reported and what the operator filled in. Empty on a Markdown report. */
	fields: Record<string, string>;
}

export interface ReportPage {
	items: ReportSummary[];
	total: number;
	page: number;
	pageSize: number;
}
