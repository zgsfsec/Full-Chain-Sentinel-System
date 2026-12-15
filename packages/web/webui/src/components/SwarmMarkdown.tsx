import { memo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

type Node = { type: string; children?: unknown[] };

/**
 * Raw HTML in a post stays the text it is. A finding quotes payloads such as
 * `<script>alert(1)</script>`; it is shown and never rendered. Markdown drops
 * such nodes by default, which would hide the evidence.
 */
function literalHtml() {
	return (tree: Node) => {
		const walk = (node: Node): void => {
			if (node.type === "html") node.type = "text";
			for (const child of node.children ?? []) walk(child as Node);
		};
		walk(tree);
	};
}

const REMARK_PLUGINS = [remarkGfm, literalHtml];
const MARKDOWN_COMPONENTS: Components = {
	a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" />,
};

/** A post's body as formatted text. The same text is not parsed twice. */
export const SwarmMarkdown = memo(function SwarmMarkdown({ text }: { text: string }) {
	return (
		<div className="swarm-md">
			<Markdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
				{text}
			</Markdown>
		</div>
	);
});
