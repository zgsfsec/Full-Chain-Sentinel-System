/**
 * Minimal XLSX writer.
 *
 * An .xlsx file is a ZIP archive of SpreadsheetML parts. The console only needs
 * plain tables (header row, inline strings, numbers, column widths), so this
 * writes those parts directly and packs them with `node:zlib` — no third-party
 * spreadsheet dependency is bundled into the server.
 */

import { deflateRawSync } from "node:zlib";

/** A cell value: strings and finite numbers are written as their own types. */
export type XlsxCellValue = string | number | null | undefined;

export interface XlsxSheet {
	/** Sheet tab name; must not contain []:*?/\ and is limited to 31 characters. */
	name: string;
	/** First row, shown bold and frozen. */
	headers: readonly string[];
	/** Data rows; cells align with `headers` by index. */
	rows: readonly (readonly XlsxCellValue[])[];
	/** Column widths in character units, aligned with `headers`. */
	widths?: readonly number[];
}

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CONTENT_TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types";

/** Strip characters XML 1.0 forbids and escape the five predefined entities. */
function escapeXml(value: string): string {
	return value
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function columnName(index: number): string {
	let name = "";
	let current = index + 1;
	while (current > 0) {
		const remainder = (current - 1) % 26;
		name = String.fromCharCode(65 + remainder) + name;
		current = Math.floor((current - 1) / 26);
	}
	return name;
}

function headerRowXml(headers: readonly string[]): string {
	const cells = headers.map(
		(header, index) =>
			`<c r="${columnName(index)}1" s="1" t="inlineStr"><is><t xml:space="preserve">${escapeXml(header)}</t></is></c>`,
	);
	return `<row r="1">${cells.join("")}</row>`;
}

function cellXml(reference: string, value: XlsxCellValue): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return "";
		return `<c r="${reference}"><v>${value}</v></c>`;
	}
	if (value === "") return "";
	return `<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
}

function worksheetXml(sheet: XlsxSheet): string {
	const rowsXml: string[] = [headerRowXml(sheet.headers)];
	let maxColumns = sheet.headers.length;
	for (const [rowIndex, row] of sheet.rows.entries()) {
		const rowNumber = rowIndex + 2;
		maxColumns = Math.max(maxColumns, row.length);
		const cells: string[] = [];
		for (const [columnIndex, value] of row.entries()) {
			const cell = cellXml(`${columnName(columnIndex)}${rowNumber}`, value);
			if (cell) cells.push(cell);
		}
		if (cells.length > 0) rowsXml.push(`<row r="${rowNumber}">${cells.join("")}</row>`);
	}
	const lastRow = sheet.rows.length + 1;
	const dimension = `A1:${columnName(Math.max(0, maxColumns - 1))}${lastRow}`;
	const widths = sheet.widths ?? [];
	const colsXml = widths
		.map((width, columnIndex) =>
			width > 0 ? `<col min="${columnIndex + 1}" max="${columnIndex + 1}" width="${width}" customWidth="1"/>` : "",
		)
		.join("");
	return [
		XML_HEADER,
		`<worksheet xmlns="${MAIN_NS}">`,
		`<dimension ref="${dimension}"/>`,
		`<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>`,
		`<sheetFormatPr defaultRowHeight="15"/>`,
		colsXml ? `<cols>${colsXml}</cols>` : "",
		`<sheetData>${rowsXml.join("")}</sheetData>`,
		"</worksheet>",
	].join("");
}

function stylesXml(): string {
	return [
		XML_HEADER,
		`<styleSheet xmlns="${MAIN_NS}">`,
		'<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>',
		'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>',
		'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>',
		'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
		'<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>',
		'<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
		'<dxfs count="0"/>',
		'<tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/>',
		"</styleSheet>",
	].join("");
}

// --- ZIP container ---------------------------------------------------------

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let index = 0; index < 256; index += 1) {
		let value = index;
		for (let bit = 0; bit < 8; bit += 1) {
			value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
		}
		table[index] = value >>> 0;
	}
	return table;
})();

function crc32(data: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}

/** Fixed 1980-01-01 timestamp so the same input always produces the same archive. */
const DOS_DATE = 0x0021;

function zip(entries: readonly { name: string; data: Buffer }[]): Buffer {
	const localParts: Buffer[] = [];
	const centralParts: Buffer[] = [];
	let offset = 0;
	for (const entry of entries) {
		const name = Buffer.from(entry.name, "utf8");
		const compressed = deflateRawSync(entry.data);
		const checksum = crc32(entry.data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0, 6);
		local.writeUInt16LE(8, 8);
		local.writeUInt16LE(0, 10);
		local.writeUInt16LE(DOS_DATE, 12);
		local.writeUInt32LE(checksum, 14);
		local.writeUInt32LE(compressed.length, 18);
		local.writeUInt32LE(entry.data.length, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(0, 28);
		localParts.push(local, name, compressed);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0, 8);
		central.writeUInt16LE(8, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(DOS_DATE, 14);
		central.writeUInt32LE(checksum, 16);
		central.writeUInt32LE(compressed.length, 20);
		central.writeUInt32LE(entry.data.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt16LE(0, 30);
		central.writeUInt16LE(0, 32);
		central.writeUInt16LE(0, 34);
		central.writeUInt16LE(0, 36);
		central.writeUInt32LE(0, 38);
		central.writeUInt32LE(offset, 42);
		centralParts.push(central, name);

		offset += local.length + name.length + compressed.length;
	}
	const directory = Buffer.concat(centralParts);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(0, 4);
	end.writeUInt16LE(0, 6);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	end.writeUInt16LE(0, 20);
	return Buffer.concat([...localParts, directory, end]);
}

/** Build an .xlsx workbook from plain sheets. */
export function buildXlsx(sheets: readonly XlsxSheet[]): Buffer {
	if (sheets.length === 0) throw new Error("an xlsx workbook needs at least one sheet");
	const entries: { name: string; data: Buffer }[] = [];
	const xml = (name: string, content: string): void => {
		entries.push({ name, data: Buffer.from(content, "utf8") });
	};

	const sheetNames = sheets.map((sheet, index) => {
		const name =
			sheet.name
				.replace(/[[\]:*?/\\]/g, " ")
				.trim()
				.slice(0, 31) || `Sheet${index + 1}`;
		return name;
	});
	const parts = [
		'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
		'<Default Extension="xml" ContentType="application/xml"/>',
		'<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
		'<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
		...sheets.map(
			(_, index) =>
				`<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
		),
	];
	xml("[Content_Types].xml", `${XML_HEADER}<Types xmlns="${CONTENT_TYPES_NS}">${parts.join("")}</Types>`);
	xml(
		"_rels/.rels",
		`${XML_HEADER}<Relationships xmlns="${PKG_REL_NS}"><Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
	);
	const sheetEntries = sheetNames.map(
		(name, index) => `<sheet name="${escapeXml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`,
	);
	xml(
		"xl/workbook.xml",
		`${XML_HEADER}<workbook xmlns="${MAIN_NS}" xmlns:r="${REL_NS}"><sheets>${sheetEntries.join("")}</sheets></workbook>`,
	);
	const relationships = [
		...sheets.map(
			(_, index) =>
				`<Relationship Id="rId${index + 1}" Type="${REL_NS}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`,
		),
		`<Relationship Id="rId${sheets.length + 1}" Type="${REL_NS}/styles" Target="styles.xml"/>`,
	];
	xml(
		"xl/_rels/workbook.xml.rels",
		`${XML_HEADER}<Relationships xmlns="${PKG_REL_NS}">${relationships.join("")}</Relationships>`,
	);
	xml("xl/styles.xml", stylesXml());
	for (const [index, sheet] of sheets.entries()) {
		xml(`xl/worksheets/sheet${index + 1}.xml`, worksheetXml(sheet));
	}
	return zip(entries);
}
