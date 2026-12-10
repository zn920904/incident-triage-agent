// Log-MCP entry point: load config, open the log source, wire tools and resources.
import { existsSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { LogService, loadTenants } from "./logs.js";
import { JsonlLogSource } from "./sources/jsonl.js";
import { registerTools } from "./tools.js";
import { registerResources } from "./resources.js";

async function main() {
  const cfg = loadConfig();
  if (!existsSync(cfg.logFile)) throw new Error(`log file not found: ${cfg.logFile}. Run "npm run generate" first.`);
  const source = new JsonlLogSource(cfg.logFile);
  const logs = new LogService(source, loadTenants(cfg.tenantsFile), cfg.auditFile);

  const server = new McpServer({ name: "log-mcp", version: "0.1.0" });
  registerTools(server, logs);
  registerResources(server, logs);

  await server.connect(new StdioServerTransport());
  const s = await source.stats();
  process.stderr.write(`[log-mcp] ${s.records} log records for ${s.tenants.length} tenants (${s.oldest} .. ${s.newest}) from ${cfg.logFile}\n`);
}

main().catch((err) => {
  process.stderr.write(`[log-mcp] fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
