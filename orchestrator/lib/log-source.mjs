// Environment for Log-MCP when the demo should read another log source.
//   jsonl (default): the generated file, nothing to add
//   oci:  the OCI Logging mock over the same file, no credentials
//   elk:  Elasticsearch, with the read-only user's settings from servers/log-mcp/.env
// Only Log-MCP gets these variables; the other servers keep the default environment, so Jira stays in mock mode.
// The file's values are never printed.
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export const LOG_SOURCES = ["jsonl", "elk", "oci"];

export function logMcpEnv(source, base, envFile) {
  if (!LOG_SOURCES.includes(source)) throw new Error(`--log-source must be one of ${LOG_SOURCES.join(", ")}, not "${source}"`);
  if (source === "jsonl") return base;
  if (source === "oci") return { ...base, LOG_SOURCE: "oci" };
  if (!existsSync(envFile)) {
    throw new Error(`--log-source elk needs ${envFile} with the read-only user's password. Set up Elasticsearch first: see "Elasticsearch (optional)" in the README (cp servers/log-mcp/.env.example servers/log-mcp/.env, docker compose up -d, npm run seed-elk).`);
  }
  const vars = parseEnv(readFileSync(envFile, "utf8"));
  // only the settings Log-MCP reads for Elasticsearch; anything else in the file is left out
  const keep = Object.fromEntries(Object.entries(vars).filter(([k]) => ["ES_URL", "ES_INDEX", "ES_USERNAME", "ES_PASSWORD"].includes(k)));
  if (!keep.ES_PASSWORD) throw new Error(`${envFile} has no ES_PASSWORD: set the read-only user's password there (see servers/log-mcp/.env.example).`);
  return { ...base, ...keep, LOG_SOURCE: "elk" };
}
