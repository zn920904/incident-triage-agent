// Runtime for docs-mcp: start-up config validation, the structured logger and the tool wrapper.
// The building blocks live in shared/observability.ts; this file only picks this server's settings.
import { createLogger, createToolRuntime, defaultLogFile, loadRuntimeConfig } from "./shared/observability.js";

const SERVER = "docs-mcp";

// Validated once at import; a bad value prints one line and exits with code 1 (stdout stays empty)
export const config = (() => {
  try {
    return loadRuntimeConfig(SERVER, defaultLogFile(import.meta.url, SERVER), process.env, { DOCS_SEARCH_CACHE_TTL_MS: 5 * 60_000 });
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  }
})();

export const logger = createLogger({ server: SERVER, file: config.logFile, level: config.logLevel });

export const runtime = createToolRuntime({
  logger,
  limitFor: (tool) => config.toolCallsPerMinute,
  visibleArgs: ["slug", "type", "service", "errorCode"], // values that are identifiers or enums, never free text
});
