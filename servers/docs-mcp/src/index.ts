// Docs-MCP entry point: load Markdown docs, build the search index, wire tools and resources.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { loadDocs } from "./docs/loader.js";
import { DocStore } from "./docs/store.js";
import { registerTools } from "./tools.js";
import { registerResources } from "./resources.js";

async function main() {
  const cfg = loadConfig();
  const store = new DocStore(loadDocs(cfg.docsDir), cfg.baseUrl);
  if (store.size === 0) throw new Error(`no valid documents found in ${cfg.docsDir}`);

  const server = new McpServer({ name: "docs-mcp", version: "0.1.0" });
  registerTools(server, store);
  registerResources(server, store);

  await server.connect(new StdioServerTransport());
  const { byType } = store.list();
  const counts = Object.entries(byType).map(([t, docs]) => `${docs.length} ${t}s`).join(", ");
  process.stderr.write(`[docs-mcp] Loaded ${store.size} docs (${counts}) from ${cfg.docsDir}\n`);
}

main().catch((err) => {
  process.stderr.write(`[docs-mcp] fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
