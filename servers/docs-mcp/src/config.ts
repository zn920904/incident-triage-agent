// Runtime configuration from environment variables. No secrets: this server only reads local files.
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Config {
  docsDir: string; // absolute, symlinks resolved; every file read must stay inside it
  baseUrl?: string; // optional link prefix, e.g. https://github.com/<owner>/<repo>/blob/main/docs/kb
}

// Default: <repo>/docs/kb, found relative to the compiled file (servers/docs-mcp/dist/config.js)
const DEFAULT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "kb");

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dir = resolve(env.DOCS_DIR?.trim() || DEFAULT_DIR);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`DOCS_DIR does not exist or is not a directory: ${dir}`);
  }
  const baseUrl = env.DOCS_BASE_URL?.trim().replace(/\/+$/, "");
  if (baseUrl && !/^https:\/\/[^\s]+$/.test(baseUrl)) {
    throw new Error("DOCS_BASE_URL must be an https:// URL");
  }
  return { docsDir: realpathSync(dir), ...(baseUrl ? { baseUrl } : {}) };
}
