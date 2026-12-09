// Jira-MCP entry point: load config, pick the live or mock client, wire tools and resources.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { HttpJiraClient } from "./jira/http-client.js";
import { MockJiraClient } from "./jira/mock-client.js";
import { registerTools } from "./tools.js";
import { registerResources } from "./resources.js";

async function main() {
  const cfg = loadConfig(); // throws on half-configured env, so the server never starts in a confusing state
  const jira = cfg.mode === "live" ? new HttpJiraClient(cfg) : new MockJiraClient(cfg.projectKey);

  const server = new McpServer({ name: "jira-mcp", version: "0.1.0" });
  registerTools(server, jira, cfg.projectKey);
  registerResources(server, jira, cfg.projectKey);

  await server.connect(new StdioServerTransport());
  const where = cfg.mode === "live" ? cfg.baseUrl : "in-memory mock data";
  process.stderr.write(`[jira-mcp] running in ${cfg.mode} mode, project ${cfg.projectKey} (${where})\n`);
}

main().catch((err) => {
  process.stderr.write(`[jira-mcp] fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
