// Builds Email-MCP's state once (directory, mailer, outbox, audit log) and returns how to register it on a server.
// Shared by the stdio entry (index.ts) and the HTTP entry (http.ts). Over HTTP every session uses this one Mailer,
// so drafts, duplicate checks and send limits hold across all connected clients.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { Directory } from "./directory.js";
import { Mailer, type AuditRecord } from "./mailer.js";
import { JsonlFile, Outbox } from "./outbox.js";
import { TEMPLATES } from "./templates.js";
import { registerTools } from "./tools.js";

export const NAME = "email-mcp";
export const VERSION = "0.1.0";

export async function setup() {
  const cfg = loadConfig();
  const directory = new Directory(cfg.tenantsFile, cfg.contactsFile);
  const mailer = new Mailer(directory, new Outbox(cfg.outboxFile), new JsonlFile<AuditRecord>(cfg.auditFile));
  const { tenants, contacts } = directory.size;
  return {
    register(server: McpServer) {
      registerTools(server, mailer);
    },
    health: () => ({ // both files the send path depends on can be read; counts only, no addresses
      directory: { ok: tenants > 0 && contacts > 0, detail: `${tenants} tenants, ${contacts} contacts` },
      outbox: (() => { try { return { ok: true, detail: `${mailer.outbox.since(new Date(Date.now() - 3_600_000)).length} sent in the last hour` }; } catch { return { ok: false, detail: "unreadable" }; } })(),
    }),
    banner: `${TEMPLATES.length} templates, ${contacts} contacts across ${tenants} tenants; mock outbox ${cfg.outboxFile}`,
  };
}
