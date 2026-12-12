// Runtime configuration. Paths default to the repo's data/ folder, found relative to the compiled file
// (servers/log-mcp/dist/config.js), because Claude Desktop does not start servers in the project folder.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export interface Config {
  logFile: string; // JSONL log records (generated, git-ignored)
  deployFile: string; // JSONL deploy history (generated next to the log file, git-ignored)
  tenantsFile: string; // known tenants (committed)
  auditFile: string; // one JSON line per log query (git-ignored)
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const pick = (key: string, fallback: string) => resolve(env[key]?.trim() || fallback);
  const logFile = pick("LOG_FILE", join(REPO, "data", "generated", "app-logs.jsonl"));
  return {
    logFile,
    deployFile: pick("DEPLOY_FILE", join(dirname(logFile), "deploys.jsonl")),
    tenantsFile: pick("TENANTS_FILE", join(REPO, "data", "tenants.json")),
    auditFile: pick("LOG_AUDIT_FILE", join(REPO, "data", "generated", "log-access-audit.jsonl")),
  };
}
