// GENERATED from shared/http-transport.ts by scripts/sync-shared.mjs. Do not edit here: edit shared/http-transport.ts and run "npm run sync-shared".
// Streamable HTTP transport shared by every server in this repo.
// Source of truth: shared/http-transport.ts. scripts/sync-shared.mjs copies it into each server's src/shared/,
// so each server still builds and installs on its own; a test in every server fails if its copy drifts.
//
// What it adds on top of the SDK transport:
// - binds to 127.0.0.1 by default and validates the Host header (DNS rebinding protection)
// - x-api-key auth with a timing-safe compare; refuses to start on a non-loopback host without a key
// - one McpServer per session, all sessions sharing the state the caller built once
// - a session cap and idle cleanup (SDK clients do not send DELETE on close())
// - rate limiting before auth, CORS off unless origins are listed, no X-Powered-By
// - a clear error and exit code 1 when the port is taken (Express 5 passes listen errors to the success callback)
// - named API keys (MCP_API_KEYS): the key's name becomes the caller identity that logs and audit records use
// - /health runs the server's own dependency checks and answers 503 when one fails
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import type { Express, NextFunction, Request, Response } from "express";
import cors from "cors";
import { rateLimit } from "express-rate-limit";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createLogger, type Logger } from "./observability.js";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export interface HttpOptions {
  host: string; // listen address; 127.0.0.1 unless HOST is set
  port: number;
  apiKey?: string; // single key, caller name "default"; unset (and no apiKeys) = local development, loopback only
  apiKeys?: { name: string; key: string }[]; // named keys: each agent or person gets its own, so logs say who called
  allowedOrigins?: string[]; // browser origins for CORS; unset = no CORS headers
  maxSessions?: number; // open sessions at once (each holds an McpServer in memory)
  rateLimitPerMinute?: number; // HTTP requests per IP per minute, counted before auth
  idleTimeoutMs?: number; // close a session after this long without a request
  sweepIntervalMs?: number; // how often idle sessions are checked
}

export interface ServerSpec {
  name: string; // e.g. "log-mcp"; the HTTP server reports `${name}-http`
  version: string;
  register: (server: McpServer) => void; // registers tools and resources on one session's server; state is captured by the caller
  health?: () => Promise<HealthChecks> | HealthChecks; // dependency checks for /health; details must hold no customer data
  logger?: Logger; // structured logger; defaults to JSON lines on stderr
}

export type HealthChecks = Record<string, { ok: boolean; detail?: string }>;

const KEY_NAME = /^[A-Za-z0-9._-]{1,40}$/;
// MCP_API_KEYS="alice=key1,triage-bot=key2". A malformed entry stops the server: a silently dropped key would lock someone out.
export function parseApiKeys(raw: string | undefined): { name: string; key: string }[] {
  if (!raw?.trim()) return [];
  return raw.split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const i = entry.indexOf("=");
    const name = entry.slice(0, i).trim();
    const key = entry.slice(i + 1).trim();
    if (i < 1 || !KEY_NAME.test(name) || key.length < 8) {
      throw new Error(`MCP_API_KEYS entries look like name=key, with a name of letters, digits, . _ - and a key of at least 8 characters (bad entry starts with "${entry.slice(0, Math.max(0, i)).slice(0, 20)}")`);
    }
    return { name, key };
  });
}

export function httpOptionsFromEnv(defaultPort: number, env: NodeJS.ProcessEnv = process.env): HttpOptions {
  const num = (key: string) => Number(env[key]) || undefined; // unset, empty or not a number -> default
  return {
    host: env.HOST?.trim() || "127.0.0.1",
    port: num("PORT") ?? defaultPort,
    apiKey: env.MCP_API_KEY?.trim() || undefined,
    apiKeys: parseApiKeys(env.MCP_API_KEYS),
    allowedOrigins: env.ALLOWED_ORIGIN?.split(",").map((s) => s.trim()).filter(Boolean),
    maxSessions: num("MAX_SESSIONS") ?? 100,
    rateLimitPerMinute: num("RATE_LIMIT_PER_MINUTE") ?? 200,
    idleTimeoutMs: (num("SESSION_IDLE_MINUTES") ?? 30) * 60_000,
  };
}

function sameKey(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b); // a plain !== leaks the matching prefix through timing
}

// Builds the Express app without listening, so tests can mount it on a random port
export function createHttpApp(spec: ServerSpec, opts: HttpOptions) {
  const keys = [...(opts.apiKeys ?? []), ...(opts.apiKey ? [{ name: "default", key: opts.apiKey }] : [])];
  if (!keys.length && !LOOPBACK.has(opts.host)) {
    throw new Error(`MCP_API_KEY or MCP_API_KEYS is required when HOST is ${opts.host}. Set a key, or bind to 127.0.0.1 for local development.`);
  }
  if (new Set(keys.map((k) => k.name)).size !== keys.length) throw new Error("API key names must be unique");
  const logger = spec.logger ?? createLogger({ server: spec.name });
  const startedAt = Date.now();

  const app: Express = createMcpExpressApp({ host: opts.host }); // Host header validation on loopback + JSON body parser
  app.disable("x-powered-by");
  app.use(cors({
    origin: opts.allowedOrigins?.length ? opts.allowedOrigins : false,
    allowedHeaders: ["Content-Type", "mcp-session-id", "x-api-key", "mcp-protocol-version"],
    exposedHeaders: ["mcp-session-id"], // browser clients must be able to read the session id
  }));

  // Resolves the key to a caller name and hands it to the SDK as authInfo.clientId, where tool handlers read it.
  // The key itself is never logged or passed on.
  function requireApiKey(req: Request, res: Response, next: NextFunction) {
    if (!keys.length) {
      (req as Request & { auth?: unknown }).auth = { token: "", clientId: "local", scopes: [] };
      return next();
    }
    const provided = req.headers["x-api-key"];
    const match = typeof provided === "string" ? keys.find((k) => sameKey(provided, k.key)) : undefined;
    if (!match) {
      logger.warn("auth_rejected", { method: req.method, path: req.path, ip: req.ip });
      res.status(401).json({ error: "Unauthorized: invalid API key" }); // same answer for a missing and a wrong key
      return;
    }
    (req as Request & { auth?: unknown }).auth = { token: "", clientId: match.name, scopes: [] };
    next();
  }

  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const lastSeen = new Map<string, number>();
  const maxSessions = opts.maxSessions ?? 100;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 30 * 60_000;
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [id, t] of sessions) if (now - (lastSeen.get(id) ?? 0) > idleTimeoutMs) void t.close(); // onclose removes it
  }, opts.sweepIntervalMs ?? 60_000);
  sweeper.unref(); // never keeps the process alive

  app.use("/mcp", rateLimit({ windowMs: 60_000, limit: opts.rateLimitPerMinute ?? 200, standardHeaders: "draft-8", legacyHeaders: false }));

  // POST = client messages, GET = server-to-client stream, DELETE = end the session
  app.all("/mcp", requireApiKey, async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    let transport = sessionId ? sessions.get(sessionId) : undefined;

    if (!transport) {
      if (sessionId || req.method !== "POST" || !isInitializeRequest(req.body)) { // only an initialize opens a session
        res.status(400).json({ jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: no valid session ID" }, id: null });
        return;
      }
      if (sessions.size >= maxSessions) {
        res.status(503).json({ jsonrpc: "2.0", error: { code: -32000, message: "Too many open sessions, try again later" }, id: null });
        return;
      }
      const server = new McpServer({ name: `${spec.name}-http`, version: spec.version });
      spec.register(server);
      const created: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => { sessions.set(id, created); lastSeen.set(id, Date.now()); },
      });
      created.onclose = () => { // set before connect(), which chains onto an existing handler
        if (created.sessionId) { sessions.delete(created.sessionId); lastSeen.delete(created.sessionId); }
      };
      await server.connect(created);
      transport = created;
    }

    if (sessionId) lastSeen.set(sessionId, Date.now());
    await transport.handleRequest(req, res, req.body);
  });

  // Health check: no key needed. Runs the server's dependency checks; any failure answers 503 so a load balancer stops
  // sending traffic. A check that throws is reported as "check failed" without the error text.
  app.get("/health", async (_req, res) => {
    let checks: HealthChecks = {};
    try {
      checks = (await spec.health?.()) ?? {};
    } catch (err) {
      logger.error("health_check_error", { error: err instanceof Error ? err.message : String(err) });
      checks = { health: { ok: false, detail: "check failed" } };
    }
    const healthy = Object.values(checks).every((c) => c.ok);
    res.status(healthy ? 200 : 503).json({
      status: healthy ? "healthy" : "degraded",
      server: spec.name,
      uptime_seconds: Math.round((Date.now() - startedAt) / 1000),
      sessions: sessions.size,
      auth: keys.length ? `api-key (${keys.length} key${keys.length === 1 ? "" : "s"})` : "none (local dev)",
      checks,
      timestamp: new Date().toISOString(),
    });
  });

  async function closeAll() {
    clearInterval(sweeper);
    for (const t of [...sessions.values()]) await t.close();
  }

  return { app, sessions, closeAll };
}

// Entry-point helper: listen, report clearly, exit 1 on startup errors, close sessions on Ctrl+C
export function startHttpServer(spec: ServerSpec, opts: HttpOptions, banner = ""): Server {
  const tag = `[${spec.name}-http]`;
  const logger = spec.logger ?? createLogger({ server: spec.name });
  let started: ReturnType<typeof createHttpApp>;
  try {
    started = createHttpApp({ ...spec, logger }, opts);
  } catch (err) {
    process.stderr.write(`${tag} ${(err as Error).message}\n`); // one plain line before exiting: easier to read than JSON here
    process.exit(1);
  }

  const httpServer = started.app.listen(opts.port, opts.host, (err?: Error) => {
    if (err) { // Express 5 calls this same callback with the listen error
      const inUse = (err as NodeJS.ErrnoException).code === "EADDRINUSE";
      process.stderr.write(`${tag} ${inUse ? `Port ${opts.port} is already in use (is another copy still running or shutting down?)` : err.message}\n`);
      process.exit(1);
    }
    const keyCount = (opts.apiKeys?.length ?? 0) + (opts.apiKey ? 1 : 0);
    logger.info("server_started", {
      transport: "http", url: `http://${opts.host}:${opts.port}/mcp`,
      auth: keyCount ? `x-api-key required (${keyCount} key${keyCount === 1 ? "" : "s"})` : "none (local development only)", // names and keys are never logged
      ...(banner ? { detail: banner } : {}),
    });
  });

  const shutdown = async () => {
    await started.closeAll();
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref(); // open SSE streams may keep close() waiting
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return httpServer;
}
