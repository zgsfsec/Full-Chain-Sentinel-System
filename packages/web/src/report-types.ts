/** Project-scoped reports shared by the agent tools, HTTP API and console. */
export type ReportSource = "session" | "goal" | "engine";

export interface ReportTemplateSummary {
	id: string;
	name: string;
	revision: string;
	createdAt: string;
	updatedAt: string;
	/** Built-in templates ship with the console: they cannot be edited or deleted, only copied. */
	builtin: boolean;
}

export interface ReportTemplate extends ReportTemplateSummary {
	markdown: string;
}

/** Frozen when a conversation or engine applies a template. */
export type ReportTemplateSnapshot = Pick<ReportTemplate, "id" | "name" | "revision" | "markdown">;

export interface ReportTemplateList {
	items: ReportTemplateSummary[];
	/** The project's default template; null means the project follows `globalDefaultId`. */
	defaultTemplateId: string | null;
	/** The built-in template used when neither a selection nor a project default names one. */
	globalDefaultId: string;
}

export interface ReportProvenance {
	/** The template the report was written against; absent on reports archived before templates were required. */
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
}

export interface ReportDetail extends ReportSummary {
	markdown: string;
	images: ReportImage[];
	attachments: ReportAttachment[];
	revision: string;
}

export interface ReportPage {
	items: ReportSummary[];
	total: number;
	page: number;
	pageSize: number;
}
