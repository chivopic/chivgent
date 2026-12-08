import { memo, useState, type JSX, type ReactNode } from "react";

export type MarkdownBlock =
  | { readonly kind: "code"; readonly language: string; readonly code: string }
  | { readonly kind: "heading"; readonly level: 1 | 2 | 3 | 4; readonly text: string }
  | { readonly kind: "blockquote"; readonly lines: readonly string[] }
  | { readonly kind: "list"; readonly ordered: boolean; readonly items: readonly string[] }
  | { readonly kind: "hr" }
  | { readonly kind: "paragraph"; readonly text: string };

const FAST_PLAIN_CHECK = /[`*#_~>\[\]\-]|^\d+\.\s/m;

/**
 * Lightweight, zero-dependency, XSS-safe Markdown block parser.
 * Never outputs raw HTML; all values render through React text nodes.
 */
export function parseMarkdownBlocks(source: string): readonly MarkdownBlock[] {
  if (source.length === 0) return [];
  if (!FAST_PLAIN_CHECK.test(source)) {
    return [{ kind: "paragraph", text: source }];
  }

  const lines = source.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Fenced code block (supports unclosed fences while streaming).
    const fenceMatch = /^```([A-Za-z0-9_.+-]*)\s*$/.exec(line);
    if (fenceMatch !== null) {
      const language = fenceMatch[1] ?? "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length && /^```\s*$/.test(lines[i]!)) i += 1;
      blocks.push({ kind: "code", language, code: codeLines.join("\n") });
      continue;
    }

    // Blank line separator
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch !== null) {
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4;
      blocks.push({ kind: "heading", level, text: headingMatch[2]! });
      i += 1;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "blockquote", lines: quoteLines });
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*+]\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: true, items });
      continue;
    }

    // Paragraph: collect contiguous normal lines
    const paraLines: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !/^```/.test(lines[i]!) &&
      !/^#{1,4}\s+/.test(lines[i]!) &&
      !/^>\s?/.test(lines[i]!) &&
      !/^\s*[-*+]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!) &&
      !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({ kind: "paragraph", text: paraLines.join("\n") });
  }

  return blocks;
}

const INLINE_PATTERN = /(`[^`\n]+`|\*\*[^*\n]+?\*\*|__[^_\n]+?__|~~[^~\n]+?~~|\*[^*\n]+?\*|\[([^\]]+)\]\(([^)\s]+)\))/g;

export function renderInline(text: string): ReactNode {
  if (!/[`*_~\[]/.test(text)) return text;
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  INLINE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = INLINE_PATTERN.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`")) {
      nodes.push(<code className="md-inline-code" key={key++}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith("**") || token.startsWith("__")) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("~~")) {
      nodes.push(<del key={key++}>{token.slice(2, -2)}</del>);
    } else if (token.startsWith("*")) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith("[")) {
      const label = match[2] ?? "";
      const href = match[3] ?? "";
      // Treat Markdown links as untrusted content: display cleanly without navigating.
      const safeUrl = /^https?:\/\//i.test(href) ? href : undefined;
      nodes.push(
        <span className="md-link" title={safeUrl ?? "非标准链接已屏蔽"} key={key++}>
          {label}
          {safeUrl !== undefined && <span className="md-link-url"> ({safeUrl})</span>}
        </span>,
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes.length === 1 ? nodes[0] : nodes;
}

function CodeBlock(props: { language: string; code: string }): JSX.Element {
  const [copied, setCopied] = useState(false);

  const handleCopy = (): void => {
    void navigator.clipboard?.writeText(props.code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }, () => {});
  };

  return (
    <div className="md-code-block">
      <div className="md-code-head">
        <span className="md-code-lang">{props.language || "code"}</span>
        <button type="button" className={`md-code-copy ${copied ? "copied" : ""}`} onClick={handleCopy}>
          {copied ? "✓ 已复制" : "复制"}
        </button>
      </div>
      <pre className="md-code-pre"><code>{props.code}</code></pre>
    </div>
  );
}

function MarkdownContentImpl(props: { text: string; streaming: boolean }): JSX.Element {
  const blocks = parseMarkdownBlocks(props.text);
  if (blocks.length === 0) {
    return <>{props.streaming && <span className="caret" />}</>;
  }
  // Fast single-plain-paragraph path preserves clean inline caret placement
  if (blocks.length === 1 && blocks[0]!.kind === "paragraph") {
    return (
      <>
        {renderInline(blocks[0]!.text)}
        {props.streaming && <span className="caret" />}
      </>
    );
  }
  return (
    <div className="md-body">
      {blocks.map((block, index) => {
        const isLast = index === blocks.length - 1;
        switch (block.kind) {
          case "code":
            return <CodeBlock key={index} language={block.language} code={block.code} />;
          case "heading": {
            const Tag = `h${block.level + 1}` as "h2" | "h3" | "h4" | "h5";
            return <Tag className={`md-h md-h${block.level}`} key={index}>{renderInline(block.text)}</Tag>;
          }
          case "blockquote":
            return (
              <blockquote className="md-quote" key={index}>
                {block.lines.map((line, idx) => <p key={idx}>{renderInline(line)}</p>)}
              </blockquote>
            );
          case "list": {
            const ListTag = block.ordered ? "ol" : "ul";
            return (
              <ListTag className="md-list" key={index}>
                {block.items.map((item, idx) => <li key={idx}>{renderInline(item)}</li>)}
              </ListTag>
            );
          }
          case "hr":
            return <hr className="md-hr" key={index} />;
          case "paragraph":
            return (
              <p className="md-p" key={index}>
                {renderInline(block.text)}
                {isLast && props.streaming && <span className="caret" />}
              </p>
            );
        }
      })}
      {props.streaming && blocks[blocks.length - 1]?.kind !== "paragraph" && <span className="caret" />}
    </div>
  );
}

export const MarkdownContent = memo(MarkdownContentImpl);
