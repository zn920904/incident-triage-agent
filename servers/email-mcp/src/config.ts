// Runtime configuration. Paths default to the repo's data/ folder, found relative to the compiled file
// (servers/email-mcp/dist/config.js), because Claude Desktop does not start servers in the project folder.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export interface Config {
  tenantsFile: string; // known tenants and their support tier (committed)
  contactsFile: string; // allowed recipients per tenant (committed, synthetic)
  outboxFile: string; // mock delivery: one JSON line per sent email (git-ignored)
  auditFile: string; // one JSON line per draft, send or rejection, without raw addresses (git-ignored)
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const pick = (key: string, fallback: string) => resolve(env[key]?.trim() || fallback);
  return {
    tenantsFile: pick("TENANTS_FILE", join(REPO, "data", "tenants.json")),
    contactsFile: pick("CONTACTS_FILE", join(REPO, "data", "contacts.json")),
    outboxFile: pick("OUTBOX_FILE", join(REPO, "data", "generated", "sent-emails.jsonl")),
    auditFile: pick("EMAIL_AUDIT_FILE", join(REPO, "data", "generated", "email-audit.jsonl")),
  };
}
