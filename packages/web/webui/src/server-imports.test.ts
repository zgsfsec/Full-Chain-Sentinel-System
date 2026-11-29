/**
 * The console's own code runs in the browser, so the server modules it loads
 * there have to run in a browser too. This follows every value import from
 * `webui/src` into `src` and on through the modules those import, and fails on
 * anything only Node has. An HTML report template's check once reached for
 * `Buffer` that way, and the template editor could neither preview nor save.
 */

import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const webui = resolve(dirname(fileURLToPath(import.meta.url)));
const source = resolve(webui, "..", "..", "src");

function sourceFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
		return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
	});
}

/** The modules a file loads when it runs: its imports that are not `import type`, by specifier. */
function valueImports(text: string): string[] {
	const specifiers: string[] = [];
	// Each import statement ends at its own `;`, so one can never run into the next.
	for (const match of text.matchAll(/import\s+(type\s+)?([^;]*?)\s+from\s+"([^"]+)";/g))
		if (!match[1]) specifiers.push(match[3]);
	return specifiers;
}

// `Buffer`, `require(` and a property of `process` reached without a space: an
// English sentence may end in "process." and still be plain text.
const NODE_ONLY = [/\bBuffer\b/, /\brequire\(/, /\bprocess\.\w/];

test("every server module the console loads at run time is free of what only Node has", () => {
	const problems: string[] = [];
	const seen = new Set<string>();
	const queue = sourceFiles(webui)
		.flatMap((file) => valueImports(readFileSync(file, "utf8")).map((specifier) => ({ file, specifier })))
		.filter(({ file, specifier }) => specifier.startsWith("../../src/"))
		.map(({ file, specifier }) => ({ importedFrom: file, path: resolve(dirname(file), specifier) }));
	for (let next = queue.shift(); next; next = queue.shift()) {
		if (seen.has(next.path)) continue;
		seen.add(next.path);
		const name = next.path.slice(source.length + 1);
		const text = readFileSync(next.path, "utf8");
		for (const specifier of valueImports(text)) {
			if (specifier.startsWith("node:") || builtinModules.includes(specifier))
				problems.push(`src/${name} imports ${specifier} (reached from ${next.importedFrom.slice(webui.length + 1)})`);
			if (specifier.startsWith(".")) queue.push({ importedFrom: next.path, path: resolve(dirname(next.path), specifier) });
		}
		for (const pattern of NODE_ONLY)
			if (pattern.test(text)) problems.push(`src/${name} uses ${pattern.source} (reached from ${next.importedFrom.slice(webui.length + 1)})`);
	}
	expect(problems).toEqual([]);
	// The check is only worth something if it followed the imports that matter.
	expect([...seen].map((path) => path.slice(source.length + 1))).toEqual(expect.arrayContaining(["report-html-template.ts"]));
});
