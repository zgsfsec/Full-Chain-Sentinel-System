/**
 * The text of a board post in the places that only preview it: a canvas card,
 * a member's last post. It strips what Markdown uses to format and keeps the
 * words, so a card never shows `**` or a bare `- ` where the formatted view
 * shows bold or a bullet.
 */

/** `**目标**` → `目标`, `[证据](/work/a.txt)` → `证据`, `- 项` → `• 项`. */
export function markdownPreview(text: string, maxChars = 400): string {
	const plain = text
		.replace(/```[^\n]*\n?/g, "")
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/^>\s?/gm, "")
		.replace(/^\s*[-*+]\s+/gm, "• ")
		// The rule row of a table goes; its cells are kept, separated by a bar.
		.replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*\n?/gm, "")
		.replace(/[ \t]*\|[ \t]*/g, " │ ")
		.replace(/^ │ /gm, "")
		.replace(/ │[ \t]*$/gm, "")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/(\*\*|__|~~|`+)/g, "")
		.replace(/[ \t]+$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return plain.length > maxChars ? `${plain.slice(0, maxChars)}…` : plain;
}
