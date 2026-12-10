// MCP resources: docs://index (summary of every document) and docs://{slug} (one document as Markdown).
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { DocStore } from "./docs/store.js";

const notFound = (msg: string) => Object.assign(new Error(msg), { code: -32002 }); // MCP "resource not found"

export function registerResources(server: McpServer, store: DocStore): void {
  server.registerResource(
    "docs-index",
    "docs://index",
    { title: "Docs index", description: "Every runbook, postmortem and FAQ with its summary", mimeType: "application/json" },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(store.list(), null, 2) }],
    })
  );

  server.registerResource(
    "doc",
    new ResourceTemplate("docs://{slug}", {
      list: async () => ({
        // title is set per doc: the SDK merges template metadata (title "Document") into every listed item
        resources: store.all().map((d) => ({ uri: `docs://${d.slug}`, name: d.slug, title: d.title, description: d.summary, mimeType: "text/markdown" })),
      }),
      complete: { slug: (value) => store.all().map((d) => d.slug).filter((s) => s.startsWith(value)) },
    }),
    { title: "Document", description: "One document as Markdown, with a metadata header", mimeType: "text/markdown" },
    async (uri, { slug }) => {
      const id = String(Array.isArray(slug) ? slug[0] : slug);
      const doc = store.get(id);
      if (!doc) throw notFound(`Document not found: ${id}`);
      const meta = [
        `# ${doc.title}`,
        "",
        `- type: ${doc.type}`,
        `- services: ${doc.services.join(", ") || "-"}`,
        `- error codes: ${doc.errorCodes.join(", ") || "-"}`,
        `- updated: ${doc.updated ?? "-"}`,
        ...(store.url(doc) ? [`- link: ${store.url(doc)}`] : []),
        "",
      ].join("\n");
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: `${meta}\n${doc.content}\n` }] };
    }
  );
}
