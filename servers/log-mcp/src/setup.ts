// Builds Log-MCP's state once (config, log source, tenants) and returns how to register it on a server.
// Shared by the stdio entry (index.ts) and the HTTP entry (http.ts), so both serve the same tools.
import { existsSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { LogService, loadTenants } from "./logs.js";
import { JsonlLogSource } from "./sources/jsonl.js";
import { ElkLogSource } from "./sources/elk.js";
import type { LogSource } from "./sources/types.js";
import { registerTools } from "./tools.js";
import { DeployHistory } from "./deploys.js";
import { registerResources } from "./resources.js";

export const NAME = "log-mcp";
export const VERSION = "0.1.0";

export async function setup() {
  const cfg = loadConfig();
  let source: LogSource;
  if (cfg.source.kind === "elk") {
    source = new ElkLogSource(cfg.source);
  } else {
    if (!existsSync(cfg.logFile)) throw new Error(`log file not found: ${cfg.logFile}. Run "npm run generate" first.`);
    source = new JsonlLogSource(cfg.logFile);
  }
  const logs = new LogService(source, loadTenants(cfg.tenantsFile), cfg.auditFile);
  const deploys = DeployHistory.fromFile(cfg.deployFile);
  // Elasticsearch may still be starting: the server starts anyway and each tool call reports the problem
  const banner = await source.stats()
    .then((s) => `${s.records} log records for ${s.tenants.length} tenants (${s.oldest} .. ${s.newest}) from ${source.description}`)
    .catch((err) => `${source.description}: not available yet (${(err as Error).message})`);
  return {
    register(server: McpServer) {
      registerTools(server, logs, undefined, deploys);
      registerResources(server, logs);
    },
    health: async () => { // the source answers and still holds records; counts only, no log content
      try {
        const now = await source.stats();
        return { log_source: { ok: now.records > 0, detail: `${source.name}: ${now.records} records, ${now.tenants.length} tenants` } };
      } catch (err) {
        return { log_source: { ok: false, detail: `${source.name}: ${(err as Error).message}` } };
      }
    },
    banner,
  };
}
