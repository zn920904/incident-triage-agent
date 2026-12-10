// Jira Cloud REST API v3 stores rich text (description, environment, comments) as
// Atlassian Document Format (ADF), a JSON tree. These helpers convert plain text <-> ADF.

type AdfMark = { type: string; attrs?: Record<string, unknown> };
type AdfNode = { type: string; text?: string; content?: AdfNode[]; attrs?: Record<string, unknown>; marks?: AdfMark[] };

// http(s) URLs up to whitespace; trailing punctuation is left outside the link ("see https://x.io." -> "https://x.io")
const URL = /https?:\/\/[^\s<>"]+/g;
const TRAILING = /[.,;:!?)\]}'"]+$/;

// One line of text -> text nodes, with URLs carrying a link mark so Jira renders them clickable
// (the REST API does not auto-link URLs the way the web editor does)
function lineToNodes(line: string): AdfNode[] {
  const nodes: AdfNode[] = [];
  let last = 0;
  for (const m of line.matchAll(URL)) {
    const href = m[0].replace(TRAILING, "");
    const start = m.index ?? 0;
    if (start > last) nodes.push({ type: "text", text: line.slice(last, start) });
    nodes.push({ type: "text", text: href, marks: [{ type: "link", attrs: { href } }] });
    last = start + href.length;
  }
  if (last < line.length) nodes.push({ type: "text", text: line.slice(last) });
  return nodes;
}

// Plain text -> ADF: blank lines separate paragraphs, single newlines become hard breaks, URLs become links
export function textToAdf(text: string): AdfNode {
  const paragraphs = text.replace(/\r\n/g, "\n").trim().split(/\n{2,}/);
  return {
    type: "doc",
    version: 1,
    content: paragraphs.map((para) => ({
      type: "paragraph",
      content: para.split("\n").flatMap((line, i): AdfNode[] => {
        const nodes: AdfNode[] = [];
        if (i > 0) nodes.push({ type: "hardBreak" });
        if (line) nodes.push(...lineToNodes(line));
        return nodes;
      }),
    })),
  } as AdfNode;
}

// Blocks that end a paragraph: followed by a blank line, mirroring textToAdf
const PARAGRAPH_BLOCKS = new Set(["paragraph", "heading", "codeBlock", "blockquote", "rule", "bulletList", "orderedList", "table"]);
// Blocks that end a single line: list items and table rows stay on consecutive lines
const LINE_BLOCKS = new Set(["listItem", "tableRow"]);

// ADF -> plain text: keeps text, mentions and line structure; drops formatting (including link marks).
// Paragraphs are separated by a blank line so text -> ADF -> text round-trips.
export function adfToText(node: unknown): string {
  if (!node || typeof node !== "object") return typeof node === "string" ? node : "";
  const n = node as AdfNode;
  if (n.type === "text") return n.text ?? "";
  if (n.type === "hardBreak") return "\n";
  if (n.type === "mention") return String(n.attrs?.text ?? "@user");
  const inner = (n.content ?? []).map(adfToText).join("");
  if (LINE_BLOCKS.has(n.type)) return `${inner.replace(/\n+$/, "")}\n`;
  if (PARAGRAPH_BLOCKS.has(n.type)) return `${inner}\n\n`;
  return inner;
}

export const adfToPlain = (node: unknown) => adfToText(node).replace(/\n{3,}/g, "\n\n").trim();
