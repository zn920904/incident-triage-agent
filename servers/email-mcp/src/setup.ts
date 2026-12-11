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
    banner: `${TEMPLATES.length} templates, ${contacts} contacts across ${tenants} tenants; mock outbox ${cfg.outboxFile}`,
  };
}
