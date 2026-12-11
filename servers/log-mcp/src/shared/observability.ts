// GENERATED from shared/observability.ts by scripts/sync-shared.mjs. Do not edit here: edit shared/observability.ts and run "npm run sync-shared".
// Production plumbing shared by every server in this repo: structured logs, per-tool rate limits, TTL caches,
// start-up config validation, process-level error handlers and the identity of the caller.
// Source of truth: shared/observability.ts. scripts/sync-shared.mjs copies it into each server's src/shared/.
//
// Rules this module enforces:
// - logs are one JSON object per line on stderr (stdout is the stdio protocol channel) and in an optional file
// - tool arguments are logged by name; only ID-like values and an allow-list keep their value, never free text
// - tool results are never logged
// - an unexpected exception inside a tool becomes a designed `internal_error` result; the raw message goes to the log only
import { AsyncLocalStorage } from "node:async_hooks";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

// ── Logger ─────────────────────────────────────────────────────
export type LogLevel = "debug" | "info" | "warn" | "error";
export const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

export interface Logger {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
  close(): void;
}

export function createLogger(opts: { server: string; file?: string; level?: LogLevel; write?: (line: string) => void }): Logger {
  const min = LOG_LEVELS.indexOf(opts.level ?? "info");
  const toStderr = opts.write ?? ((line: string) => process.stderr.write(line));
  let stream: WriteStream | undefined;
  if (opts.file) {
    mkdirSync(dirname(opts.file), { recursive: true });
    stream = createWriteStream(opts.file, { flags: "a" });
  }
  const write = (level: LogLevel, message: string, context: Record<string, unknown> = {}) => {
    if (LOG_LEVELS.indexOf(level) < min) return;
    const { timestamp: _t, level: _l, message: _m, server: _s, ...rest } = context; // context cannot overwrite the fixed fields
    const line = JSON.stringify({ timestamp: new Date().toISOString(), level, message, server: opts.server, ...rest }) + "\n";
    toStderr(line);
    stream?.write(line);
  };
  return {
    debug: (m, c) => write("debug", m, c),
    info: (m, c) => write("info", m, c),
    warn: (m, c) => write("warn", m, c),
    error: (m, c) => write("error", m, c),
    close: () => stream?.end(),
  };
}

// Values kept in logs: IDs such as INC-7, DFT-1A2B3C4D, tenant-a, and numbers or booleans (limits, flags).
// Everything else (free text, addresses, bodies, objects) is replaced by "(hidden)" unless its name is allow-listed.
const ID_LIKE = /^(?:[A-Z][A-Z0-9]{1,9}-[A-Z0-9]{1,12}|tenant-[a-z0-9]+)$/;
export function argsForLog(args: unknown, alsoShow: readonly string[] = []): Record<string, unknown> {
  if (!args || typeof args !== "object") return {};
  return Object.fromEntries(Object.entries(args).map(([name, value]) => [
    name,
    value === undefined ? undefined
      : typeof value === "number" || typeof value === "boolean" ? value
      : typeof value === "string" && (ID_LIKE.test(value) || alsoShow.includes(name)) ? value
      : "(hidden)",
  ]));
}

// ── Caller identity ────────────────────────────────────────────
// Over HTTP the caller is the name attached to the API key that authenticated the request (MCP_API_KEYS);
// over stdio it is "stdio" (the local user who started the process). It is never taken from a tool argument.
const callerStore = new AsyncLocalStorage<string>();
export const currentCaller = (): string => callerStore.getStore() ?? "stdio";
export function callerFrom(extra: unknown): string {
  const clientId = (extra as { authInfo?: { clientId?: unknown } } | undefined)?.authInfo?.clientId;
  return typeof clientId === "string" && clientId ? clientId : "stdio";
}

// ── Rate limiter and cache ─────────────────────────────────────
// Fixed one-minute window per key; the clock can be injected for tests
export function createRateLimiter(limitPerMinute: number, now: () => number = Date.now) {
  const windows = new Map<string, { count: number; start: number }>();
  return {
    check(key: string): boolean {
      const t = now();
      const w = windows.get(key);
      if (!w || t - w.start >= 60_000) { windows.set(key, { count: 1, start: t }); return true; }
      if (w.count >= limitPerMinute) return false;
      w.count++;
      return true;
    },
    retryAfterSeconds(key: string): number {
      const w = windows.get(key);
      return w ? Math.max(1, Math.ceil((w.start + 60_000 - now()) / 1000)) : 0;
    },
  };
}

export class TTLCache<T> {
  private entries = new Map<string, { value: T; expiresAt: number }>();
  hits = 0;
  misses = 0;
  constructor(private readonly now: () => number = Date.now) {}
  get(key: string): T | undefined {
    const e = this.entries.get(key);
    if (!e || this.now() >= e.expiresAt) {
      if (e) this.entries.delete(key);
      this.misses++;
      return undefined;
    }
    this.hits++;
    return e.value;
  }
  set(key: string, value: T, ttlMs: number): void { this.entries.set(key, { value, expiresAt: this.now() + ttlMs }); }
  invalidate(key: string): void { this.entries.delete(key); }
  get size(): number { return this.entries.size; }
  stats() { return { entries: this.entries.size, hits: this.hits, misses: this.misses }; }
}

// ── Config ─────────────────────────────────────────────────────
export interface RuntimeConfig {
  logLevel: LogLevel;
  logFile?: string; // undefined = stderr only
  toolCallsPerMinute: number; // default per-tool limit
}

// Reads LOG_LEVEL, MCP_LOG_FILE ("off" disables the file) and TOOL_RATE_LIMIT_PER_MINUTE, reporting every problem at once.
// `extra` lets a server validate its own positive-integer settings in the same pass.
export function loadRuntimeConfig(server: string, defaultLogFile: string, env: NodeJS.ProcessEnv = process.env, extra: Record<string, number> = {}) {
  const problems: string[] = [];
  const level = (env.LOG_LEVEL ?? "info").trim().toLowerCase();
  if (!LOG_LEVELS.includes(level as LogLevel)) problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")} (got "${env.LOG_LEVEL}")`);
  const positiveInt = (name: string, fallback: number) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) { problems.push(`${name} must be a positive integer (got "${raw}")`); return fallback; }
    return n;
  };
  const rawFile = env.MCP_LOG_FILE?.trim();
  const config: RuntimeConfig & { settings: Record<string, number> } = {
    logLevel: level as LogLevel,
    logFile: rawFile === "off" ? undefined : rawFile || defaultLogFile,
    toolCallsPerMinute: positiveInt("TOOL_RATE_LIMIT_PER_MINUTE", 30),
    settings: Object.fromEntries(Object.entries(extra).map(([name, fallback]) => [name, positiveInt(name, fallback)])),
  };
  if (problems.length) throw new Error(`[${server}] invalid configuration: ${problems.join("; ")}`);
  return config;
}

// Default log file: <repo>/data/generated/logs/<server>.log (git-ignored). Pass import.meta.url of a file in
// servers/<name>/dist/, so the path does not depend on the directory the host starts the server in.
export const defaultLogFile = (moduleUrl: string, server: string) =>
  join(dirname(fileURLToPath(moduleUrl)), "..", "..", "..", "data", "generated", "logs", `${server}.log`);

// ── Tool wrapper ───────────────────────────────────────────────
export function errorResult(error: string, message: string, extra: Record<string, unknown> = {}): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error, message, ...extra }) }] };
}

export interface ToolRuntime {
  logger: Logger;
  logged<A>(tool: string, handler: (args: A) => Promise<CallToolResult> | CallToolResult): (args: A, extra?: unknown) => Promise<CallToolResult>;
}

// Wraps one tool callback: per-tool rate limit, start/success/failure logs with duration and caller,
// and a designed internal_error for anything the handler did not expect. The caller is available to
// audit writers inside the handler through currentCaller().
export function createToolRuntime(opts: {
  logger: Logger;
  limitFor: (tool: string) => number;
  visibleArgs?: readonly string[];
  now?: () => number;
}): ToolRuntime {
  const limiters = new Map<string, ReturnType<typeof createRateLimiter>>();
  const limiterFor = (tool: string) => {
    let l = limiters.get(tool);
    if (!l) { l = createRateLimiter(opts.limitFor(tool), opts.now); limiters.set(tool, l); }
    return l;
  };
  const { logger } = opts;
  return {
    logger,
    logged: (tool, handler) => async (args, extra) => {
      const caller = callerFrom(extra);
      const limiter = limiterFor(tool);
      if (!limiter.check(`${caller}:${tool}`)) { // counted per caller, so one busy agent cannot block the others
        const retry = limiter.retryAfterSeconds(`${caller}:${tool}`);
        logger.warn("tool_call_rate_limited", { tool, caller });
        return errorResult("rate_limited", `Too many calls to ${tool} (limit ${opts.limitFor(tool)} per minute). Try again in ${retry} seconds.`, { tool, retry_after_seconds: retry });
      }
      logger.info("tool_call_start", { tool, caller, args: argsForLog(args, opts.visibleArgs) });
      const start = performance.now();
      try {
        const result = await callerStore.run(caller, () => handler(args));
        const duration_ms = Math.round(performance.now() - start);
        if (result.isError) logger.warn("tool_call_failed", { tool, caller, duration_ms });
        else logger.info("tool_call_success", { tool, caller, duration_ms });
        return result;
      } catch (err) {
        logger.error("tool_call_error", { tool, caller, error: err instanceof Error ? err.message : String(err), duration_ms: Math.round(performance.now() - start) });
        return errorResult("internal_error", `${tool} hit an unexpected error. Try again; if it keeps failing, report it.`, { tool });
      }
    },
  };
}

// ── Process guards ─────────────────────────────────────────────
// An exception outside a tool handler (start-up, timers, a forgotten await) is logged before the process stops,
// instead of leaving only a stack trace on a terminal nobody watches.
export function installProcessGuards(logger: Logger): void {
  process.on("uncaughtException", (err) => {
    logger.error("uncaught_exception", { error: err.message, stack: err.stack });
    logger.close();
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 100).unref(); // let the log line flush
  });
  process.on("unhandledRejection", (reason) => {
    logger.error("unhandled_rejection", { reason: reason instanceof Error ? reason.message : String(reason) });
  });
}
