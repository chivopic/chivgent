import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { formatTerminalMarkdown, StreamingMarkdownFormatter } from "../src/tui/markdown.js";
import { displayWidth } from "../src/tui/text.js";

function plainLines(output: string): string[] {
  return output.split("\n").map(line => stripVTControlCharacters(line));
}

describe("terminal Markdown wrapping (#189)", () => {
  it("wraps long mixed Chinese and English paragraphs without truncating text", () => {
    const input = "这是一个叫 **chivgent** 的项目——一个跑在终端里的本地编码 agent（和 Claude Code / Codex 同类），你自己带模型 API key 或订阅，在当前目录里工作。";
    const output = formatTerminalMarkdown(input, 42, true);
    const lines = plainLines(output);

    expect(lines.length).toBeGreaterThan(2);
    expect(output).not.toContain("…");
    for (const line of lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(41);
    }

    const joined = lines.join("").replace(/\s+/g, "");
    expect(joined).toContain("这是一个叫chivgent的项目");
    expect(joined).toContain("你自己带模型APIkey或订阅，在当前目录里工作。");
  });

  it("wraps long list items and blockquotes with clean hanging indentation and no truncation", () => {
    const input = [
      "- 第一项包含很长的中文说明和 `src/tui/markdown.ts` 路径，超过终端宽度后应该自动换行而不是截断",
      "1. 有序列表同样应该在到达终端列宽时完整保留所有尾部字符 end-marker",
      "> 引用块里的长句子在窄终端中也应该保留每一行前缀并且不丢尾部 quote-tail",
    ].join("\n");

    const output = formatTerminalMarkdown(input, 36, false);
    const lines = plainLines(output);

    expect(output).not.toContain("…");
    for (const line of lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(35);
    }
    expect(output).toContain("而不是截断");
    expect(output).toContain("end-marker");
    expect(output).toContain("quote-tail");

    // Continuation lines of a bullet should be indented under the bullet text.
    const bulletStart = lines.findIndex(line => line.startsWith("• "));
    expect(bulletStart).toBeGreaterThanOrEqual(0);
    expect(lines[bulletStart + 1]?.startsWith("  ")).toBe(true);

    // Continuation lines of a blockquote should keep the quote bar.
    const quoteLines = lines.filter(line => line.startsWith("┃ "));
    expect(quoteLines.length).toBeGreaterThan(1);
  });

  it("wraps long fenced code lines instead of truncating them with ellipsis", () => {
    const longCode = `const message = "${"x".repeat(60)}_TAIL";`;
    const output = formatTerminalMarkdown(`\`\`\`ts\n${longCode}\n\`\`\``, 30, true);
    const lines = plainLines(output);

    expect(output).not.toContain("…");
    for (const line of lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(29);
    }
    expect(lines.map(line => line.replace(/^\s*│\s?/, "")).join("")).toContain(`${"x".repeat(60)}_TAIL`);
  });

  it("handles emoji and extreme narrow widths without infinite loops or overflows", () => {
    const input = "测试👩‍💻 emoji 和超长无空格标识 supercalifragilisticexpialidocious";
    const output = formatTerminalMarkdown(input, 12, true);
    const lines = plainLines(output);

    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(11);
    }
    expect(lines.join("")).toContain("👩‍💻");
    expect(lines.join("")).toContain("expialidocious");
  });
});

describe("terminal Markdown inline & block formatting (#190)", () => {
  it("renders inline bold, italic, strikethrough, inline code, and links with color and clean plain fallback", () => {
    const input = "在**当前目录**里用 *斜体*、~~旧写法~~、`cli.ts` 和 [文档](https://example.com/docs)";

    const colored = formatTerminalMarkdown(input, 120, true);
    expect(colored).toContain("\u001b[1m当前目录\u001b[0m");
    expect(colored).toContain("\u001b[3m斜体\u001b[0m");
    expect(colored).toContain("\u001b[9m旧写法\u001b[0m");
    expect(colored).toContain("\u001b[36mcli.ts\u001b[0m");
    expect(colored).toContain("\u001b[4;36m文档\u001b[0m");
    expect(colored).toContain("https://example.com/docs");
    expect(stripVTControlCharacters(colored)).toBe(
      "在当前目录里用 斜体、旧写法、cli.ts 和 文档 (https://example.com/docs)",
    );

    const plain = formatTerminalMarkdown(input, 120, false);
    expect(plain).not.toContain("\u001b[");
    expect(plain).toBe(stripVTControlCharacters(colored));
  });

  it("renders nested bold + inline code and preserves snake_case, math, and escaped markers", () => {
    const input = [
      "**`src/` - 核心实现**",
      "工具名 read_file 和 search_text 与公式 2 * 3 * 4 不应被误判，\\*字面星号\\* 保留。",
    ].join("\n");

    const colored = formatTerminalMarkdown(input, 120, true);
    expect(colored).toContain("\u001b[1;36msrc/\u001b[0m");
    expect(colored).toContain("\u001b[1m - 核心实现\u001b[0m");
    expect(stripVTControlCharacters(colored)).toContain("src/ - 核心实现");
    expect(stripVTControlCharacters(colored)).toContain("工具名 read_file 和 search_text 与公式 2 * 3 * 4 不应被误判，*字面星号* 保留。");
    expect(colored).not.toContain("\u001b[3m");
  });

  it("renders headings, horizontal rules, ordered lists, and task lists", () => {
    const input = [
      "## 目录结构",
      "---",
      "1. 第一步",
      "2. 第二步",
      "- [ ] 待完成",
      "- [x] 已完成",
    ].join("\n");

    const plain = formatTerminalMarkdown(input, 40, false);
    expect(plain).toContain("目录结构");
    expect(plain).not.toContain("##");
    expect(plain).toContain("────────");
    expect(plain).toContain("1. 第一步");
    expect(plain).toContain("2. 第二步");
    expect(plain).toContain("☐ 待完成");
    expect(plain).toContain("☑ 已完成");
  });

  it("renders Markdown tables with aligned columns, inline styles, and wrapped cells", () => {
    const input = [
      "| 模块 | 作用 |",
      "|---|---|",
      "| `cli.ts` / `cli-options.ts` | 入口、参数解析、运行时装配 |",
      "| `tools/` | 工具集：`read_file`、`search_text`、`list_files`、`write_file`、`edit_file`、`apply_patch`、`bash`、`question` |",
    ].join("\n");

    const colored = formatTerminalMarkdown(input, 72, true);
    const lines = plainLines(colored);

    expect(colored).not.toContain("|---|");
    expect(colored).not.toContain("…");
    expect(lines[0]).toMatch(/^┌─+┬─+┐$/);
    expect(lines.at(-1)).toMatch(/^└─+┴─+┘$/);
    expect(lines.some(line => /^├─+┼─+┤$/.test(line))).toBe(true);
    for (const line of lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(71);
    }

    const joined = lines.join("\n");
    expect(joined).toContain("模块");
    expect(joined).toContain("cli.ts / cli-options.ts");
    expect(joined).toContain("question");
    expect(colored).toContain("\u001b[36mread_file\u001b[0m");
  });

  it("never mutates markdown-like syntax inside fenced code blocks", () => {
    const input = [
      "```ts",
      "const md = '**not bold** and `not inline` | a | b |';",
      "```",
    ].join("\n");

    const plain = formatTerminalMarkdown(input, 80, false);
    expect(plain).toContain("**not bold** and `not inline` | a | b |");
  });

  it("flushes buffered tables cleanly in streaming mode and handles non-table pipe lines", () => {
    const formatter = new StreamingMarkdownFormatter(() => 60, false);

    // A pipe line followed by plain text is NOT a table and must not be dropped.
    expect(formatter.pushLine("| not a table")).toEqual([]);
    const flushedNonTable = formatter.pushLine("normal paragraph");
    expect(flushedNonTable).toEqual(["| not a table", "normal paragraph"]);

    // A real table buffers until a following non-table line or explicit flush().
    expect(formatter.pushLine("| Key | Value |")).toEqual([]);
    expect(formatter.pushLine("| --- | ---: |")).toEqual([]);
    expect(formatter.pushLine("| a | 42 |")).toEqual([]);
    const tableLines = formatter.flush();
    expect(tableLines.length).toBeGreaterThanOrEqual(5);
    expect(tableLines.join("\n")).toContain("42");
    expect(tableLines.join("\n")).not.toContain("| --- |");
  });
});
