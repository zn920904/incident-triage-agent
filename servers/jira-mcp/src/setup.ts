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
  let lastPing: { at: number; ok: boolean } | undefined;
  const where = cfg.mode === "live" ? cfg.baseUrl : "in-memory mock data";
  return {
    register(server: McpServer) {
      registerTools(server, jira, cfg.projectKey);
      registerResources(server, jira, cfg.projectKey);
    },
    // Live mode pings Jira; the result is reused for 30 s so frequent /health polls do not hammer Jira
    health: async () => {
      if (!lastPing || Date.now() - lastPing.at > 30_000) {
        try { await jira.ping(); lastPing = { at: Date.now(), ok: true }; } catch { lastPing = { at: Date.now(), ok: false }; }
      }
      return { jira: { ok: lastPing.ok, detail: `${cfg.mode} mode, ${lastPing.ok ? "reachable" : "unreachable"}` } };
    },
    banner: `running in ${cfg.mode} mode, project ${cfg.projectKey} (${where})`,
  };
}
