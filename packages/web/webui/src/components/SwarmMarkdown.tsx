import Markdown from "react-markdown";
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

/** A post's body as formatted text. */
export function SwarmMarkdown({ text }: { text: string }) {
	return (
		<div className="swarm-md">
			<Markdown
				remarkPlugins={[remarkGfm, literalHtml]}
				components={{ a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" /> }}
			>
				{text}
			</Markdown>
		</div>
	);
}
