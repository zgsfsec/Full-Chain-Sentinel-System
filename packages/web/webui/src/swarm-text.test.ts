import { expect, test } from "vitest";
import { markdownPreview } from "./swarm-text.ts";

test("the formatting marks of Markdown are dropped and the words kept", () => {
	expect(markdownPreview("**目标**：登录面，`id=1` 与 __范围__")).toBe("目标：登录面，id=1 与 范围");
	expect(markdownPreview("# 标题\n## 小节\n> 引用")).toBe("标题\n小节\n引用");
	expect(markdownPreview("- 第一项\n* 第二项\n+ 第三项\n1. 第四项")).toBe("• 第一项\n• 第二项\n• 第三项\n1. 第四项");
	expect(markdownPreview("见 [证据](/work/a.txt) 与 ![图](/work/a.png)")).toBe("见 证据 与 图");
});

test("a code block and a table are flattened, not shown as their punctuation", () => {
	expect(markdownPreview("```bash\nls -la\n```")).toBe("ls -la");
	// The rule row goes; the others keep their cells, separated by a bar.
	expect(markdownPreview("| 项 | 值 |\n| --- | --- |\n| a | 1 |")).toBe("项 │ 值\na │ 1");
});

test("a long text is cut where a card ends, and marked as cut", () => {
	expect(markdownPreview("字".repeat(500), 10)).toBe(`${"字".repeat(10)}…`);
	expect(markdownPreview("  短  ")).toBe("短");
});
