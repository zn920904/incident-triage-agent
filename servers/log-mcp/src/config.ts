// Runtime configuration. Paths default to the repo's data/ folder, found relative to the compiled file
// (servers/log-mcp/dist/config.js), because Claude Desktop does not start servers in the project folder.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export type SourceConfig =
  | { kind: "jsonl" }
  | { kind: "oci" }
  | { kind: "elk"; url: string; index: string; username: string; password: string };

export interface Config {
  source: SourceConfig; // LOG_SOURCE: jsonl (default), elk or oci: the default source; the OCI mock is always added
  logFile: string; // JSONL log records (generated, git-ignored)
  deployFile: string; // JSONL deploy history (generated next to the log file, git-ignored)
  metricsFile: string; // JSONL L7 metrics in 5-minute buckets (generated next to the log file, git-ignored)
  tenantsFile: string; // known tenants (committed)
  auditFile: string; // one JSON line per log query (git-ignored)
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const pick = (key: string, fallback: string) => resolve(env[key]?.trim() || fallback);
  const logFile = pick("LOG_FILE", join(REPO, "data", "generated", "app-logs.jsonl"));
  return {
    source: sourceConfig(env),
    logFile,
    deployFile: pick("DEPLOY_FILE", join(dirname(logFile), "deploys.jsonl")),
    metricsFile: pick("METRICS_FILE", join(dirname(logFile), "metrics.jsonl")),
    tenantsFile: pick("TENANTS_FILE", join(REPO, "data", "tenants.json")),
    auditFile: pick("LOG_AUDIT_FILE", join(REPO, "data", "generated", "log-access-audit.jsonl")),
  };
}

// LOG_SOURCE=elk reads Elasticsearch with a read-only user. Credentials come from the environment
// (servers/log-mcp/.env, loaded with --env-file), never from the URL, so they cannot leak through the
// source description or a log line.
function sourceConfig(env: NodeJS.ProcessEnv): SourceConfig {
  const kind = env.LOG_SOURCE?.trim() || "jsonl";
  if (kind === "jsonl" || kind === "oci") return { kind };
  if (kind !== "elk") throw new Error(`LOG_SOURCE must be jsonl, elk or oci, not "${kind}"`);
  const raw = env.ES_URL?.trim() || "http://127.0.0.1:9200";
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`ES_URL is not a URL: "${raw}"`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("ES_URL must start with http:// or https://");
  if (url.username || url.password) throw new Error("ES_URL must not contain credentials: set ES_USERNAME and ES_PASSWORD instead");
  const index = env.ES_INDEX?.trim() || "app-logs";
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(index)) throw new Error(`ES_INDEX is not a plain index name: "${index}"`);
  const password = env.ES_PASSWORD ?? "";
  if (!password) throw new Error("LOG_SOURCE=elk needs ES_PASSWORD (see servers/log-mcp/.env.example)");
  return { kind, url: url.origin, index, username: env.ES_USERNAME?.trim() || "triage_reader", password };
}
