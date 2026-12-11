// Builds Jira-MCP's state once (config, live or mock client) and returns how to register it on a server.
// Shared by the stdio entry (index.ts) and the HTTP entry (http.ts).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { HttpJiraClient } from "./jira/http-client.js";
import { MockJiraClient } from "./jira/mock-client.js";
import { registerTools } from "./tools.js";
import { registerResources } from "./resources.js";

export const NAME = "jira-mcp";
export const VERSION = "0.1.0";

export async function setup() {
  const cfg = loadConfig(); // throws on half-configured env, so the server never starts in a confusing state
  const jira = cfg.mode === "live" ? new HttpJiraClient(cfg) : new MockJiraClient(cfg.projectKey); // one client (and one mock store) for every session
  const where = cfg.mode === "live" ? cfg.baseUrl : "in-memory mock data";
  return {
    register(server: McpServer) {
      registerTools(server, jira, cfg.projectKey);
      registerResources(server, jira, cfg.projectKey);
    },
    banner: `running in ${cfg.mode} mode, project ${cfg.projectKey} (${where})`,
  };
}
