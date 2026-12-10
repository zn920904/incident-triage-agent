// Email-MCP entry point: load config, tenants and contacts, wire tools, connect over stdio.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { Directory } from "./directory.js";
import { Mailer, type AuditRecord } from "./mailer.js";
import { JsonlFile, Outbox } from "./outbox.js";
import { TEMPLATES } from "./templates.js";
import { registerTools } from "./tools.js";

async function main() {
  const cfg = loadConfig();
  const directory = new Directory(cfg.tenantsFile, cfg.contactsFile);
  const mailer = new Mailer(directory, new Outbox(cfg.outboxFile), new JsonlFile<AuditRecord>(cfg.auditFile));

  const server = new McpServer({ name: "email-mcp", version: "0.1.0" });
  registerTools(server, mailer);

  await server.connect(new StdioServerTransport());
  const { tenants, contacts } = directory.size;
  process.stderr.write(`[email-mcp] ${TEMPLATES.length} templates, ${contacts} contacts across ${tenants} tenants; mock outbox ${cfg.outboxFile}\n`);
}

main().catch((err) => {
  process.stderr.write(`[email-mcp] fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
