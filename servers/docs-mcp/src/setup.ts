// Builds Docs-MCP's state once (Markdown docs and the search index) and returns how to register it on a server.
// Shared by the stdio entry (index.ts) and the HTTP entry (http.ts).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { loadDocs } from "./docs/loader.js";
import { DocStore } from "./docs/store.js";
import { registerTools } from "./tools.js";
import { registerResources } from "./resources.js";

export const NAME = "docs-mcp";
export const VERSION = "0.1.0";

export async function setup() {
  const cfg = loadConfig();
  const store = new DocStore(loadDocs(cfg.docsDir), cfg.baseUrl); // the index is built once, not per session
  if (store.size === 0) throw new Error(`no valid documents found in ${cfg.docsDir}`);
  const { byType } = store.list();
  const counts = Object.entries(byType).map(([t, docs]) => `${docs.length} ${t}s`).join(", ");
  return {
    register(server: McpServer) {
      registerTools(server, store);
      registerResources(server, store);
    },
    health: () => ({ docs: { ok: store.size > 0, detail: `${store.size} documents indexed` } }),
    banner: `Loaded ${store.size} docs (${counts}) from ${cfg.docsDir}`,
  };
}
