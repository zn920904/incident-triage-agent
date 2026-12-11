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
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import type { Express, NextFunction, Request, Response } from "express";
import cors from "cors";
import { rateLimit } from "express-rate-limit";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export interface HttpOptions {
  host: string; // listen address; 127.0.0.1 unless HOST is set
  port: number;
  apiKey?: string; // unset = local development, allowed on loopback only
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
}

export function httpOptionsFromEnv(defaultPort: number, env: NodeJS.ProcessEnv = process.env): HttpOptions {
  const num = (key: string) => Number(env[key]) || undefined; // unset, empty or not a number -> default
  return {
    host: env.HOST?.trim() || "127.0.0.1",
    port: num("PORT") ?? defaultPort,
    apiKey: env.MCP_API_KEY?.trim() || undefined,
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
  if (!opts.apiKey && !LOOPBACK.has(opts.host)) {
    throw new Error(`MCP_API_KEY is required when HOST is ${opts.host}. Set a key, or bind to 127.0.0.1 for local development.`);
  }
  const tag = `[${spec.name}-http]`;

  const app: Express = createMcpExpressApp({ host: opts.host }); // Host header validation on loopback + JSON body parser
  app.disable("x-powered-by");
  app.use(cors({
    origin: opts.allowedOrigins?.length ? opts.allowedOrigins : false,
    allowedHeaders: ["Content-Type", "mcp-session-id", "x-api-key", "mcp-protocol-version"],
    exposedHeaders: ["mcp-session-id"], // browser clients must be able to read the session id
  }));

  function requireApiKey(req: Request, res: Response, next: NextFunction) {
    if (!opts.apiKey) return next();
    const provided = req.headers["x-api-key"];
    if (typeof provided !== "string" || !sameKey(provided, opts.apiKey)) {
      process.stderr.write(`${tag} 401 ${req.method} ${req.path} from ${req.ip}\n`); // never log the key
      res.status(401).json({ error: "Unauthorized: invalid API key" }); // same answer for a missing and a wrong key
      return;
    }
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

  // Health check: no key needed, no data returned
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", server: spec.name, sessions: sessions.size, auth: opts.apiKey ? "api-key" : "none (local dev)" });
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
  let started: ReturnType<typeof createHttpApp>;
  try {
    started = createHttpApp(spec, opts);
  } catch (err) {
    process.stderr.write(`${tag} ${(err as Error).message}\n`);
    process.exit(1);
  }

  const httpServer = started.app.listen(opts.port, opts.host, (err?: Error) => {
    if (err) { // Express 5 calls this same callback with the listen error
      const inUse = (err as NodeJS.ErrnoException).code === "EADDRINUSE";
      process.stderr.write(`${tag} ${inUse ? `Port ${opts.port} is already in use (is another copy still running or shutting down?)` : err.message}\n`);
      process.exit(1);
    }
    process.stderr.write(`${tag} listening on http://${opts.host}:${opts.port}/mcp; auth: ${opts.apiKey ? "x-api-key required" : "none (local development only)"}\n`);
    if (banner) process.stderr.write(`${tag} ${banner}\n`);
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
