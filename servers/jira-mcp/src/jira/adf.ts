// Jira Cloud REST API v3 stores rich text (description, environment, comments) as
// Atlassian Document Format (ADF), a JSON tree. These helpers convert plain text <-> ADF.

type AdfNode = { type: string; text?: string; content?: AdfNode[]; attrs?: Record<string, unknown> };

// Plain text -> ADF: blank lines separate paragraphs, single newlines become hard breaks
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
        if (line) nodes.push({ type: "text", text: line });
        return nodes;
      }),
    })),
  } as AdfNode;
}

const BLOCK_TYPES = new Set(["paragraph", "heading", "listItem", "codeBlock", "blockquote", "rule", "tableRow"]);

// ADF -> plain text: keeps text, mentions and line structure; drops formatting
export function adfToText(node: unknown): string {
  if (!node || typeof node !== "object") return typeof node === "string" ? node : "";
  const n = node as AdfNode;
  if (n.type === "text") return n.text ?? "";
  if (n.type === "hardBreak") return "\n";
  if (n.type === "mention") return String(n.attrs?.text ?? "@user");
  const inner = (n.content ?? []).map(adfToText).join("");
  return BLOCK_TYPES.has(n.type) ? `${inner}\n` : inner;
}

export const adfToPlain = (node: unknown) => adfToText(node).replace(/\n{3,}/g, "\n\n").trim();
