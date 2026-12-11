// Runtime for email-mcp: start-up config validation, the structured logger and the tool wrapper.
// The building blocks live in shared/observability.ts; this file only picks this server's settings.
import { createLogger, createToolRuntime, defaultLogFile, loadRuntimeConfig } from "./shared/observability.js";

const SERVER = "email-mcp";

// Validated once at import; a bad value prints one line and exits with code 1 (stdout stays empty)
export const config = (() => {
  try {
    return loadRuntimeConfig(SERVER, defaultLogFile(import.meta.url, SERVER), process.env, { EMAIL_DRAFTS_PER_MINUTE: 10 });
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  }
})();

export const logger = createLogger({ server: SERVER, file: config.logFile, level: config.logLevel });

export const runtime = createToolRuntime({
  logger,
  limitFor: (tool) => (tool === "draft_email" ? config.settings.EMAIL_DRAFTS_PER_MINUTE : config.toolCallsPerMinute),
  visibleArgs: ["templateId"], // values that are identifiers or enums, never free text
});
