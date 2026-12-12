// Stack traces: parse a Java-style trace, fingerprint it, and say which service's code it points at.
// A fingerprint is the exception class plus the top application frames (class and method, no line numbers), so
// the same failure groups together across requests, tenants and small code changes, while a different exception
// or a different code path gets its own group. Pure functions, no I/O.
import { createHash } from "node:crypto";

export const APP_PACKAGE = "com.example."; // frames in this package are the platform's own code
const TOP_FRAMES = 3;

// The first package segment after APP_PACKAGE names the service that owns the code
const OWNERS: Record<string, string> = {
  payments: "payments-api",
  webhooks: "webhooks",
  auth: "auth",
  search: "search",
  reporting: "reporting",
  publicapi: "public-api",
  gateway: "edge-gateway",
  delivery: "delivery-queue",
};

export interface Frame { className: string; method: string; location: string }
export interface ParsedStack { exception: string; message: string; frames: Frame[] }

const FRAME = /^\s*at\s+([\w$.]+)\.([\w$<>]+)\(([^)]*)\)\s*$/;

export function parseStack(text: string): ParsedStack | undefined {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  const head = /^\s*([\w$.]+(?:Exception|Error|Throwable)[\w$]*)(?::\s?(.*))?$/.exec(lines[0] ?? "");
  if (!head) return undefined;
  const frames: Frame[] = [];
  for (const line of lines.slice(1)) {
    const m = FRAME.exec(line);
    if (m) frames.push({ className: m[1], method: m[2], location: m[3] });
  }
  if (!frames.length) return undefined;
  return { exception: head[1], message: head[2] ?? "", frames };
}

const isApp = (f: Frame) => f.className.startsWith(APP_PACKAGE);

/** The frames that identify the failure: the top application frames, or the top frames when none are ours. */
export function keyFrames(s: ParsedStack): Frame[] {
  const app = s.frames.filter(isApp);
  return (app.length ? app : s.frames).slice(0, TOP_FRAMES);
}

/** Exception class + key frames without line numbers, hashed: equal for the same failure, different otherwise. */
export function fingerprint(s: ParsedStack): string {
  const key = [s.exception, ...keyFrames(s).map((f) => `${f.className}.${f.method}`)].join("|");
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

/** The service whose code threw, from the top application frame; undefined when no frame is ours (a library). */
export function owner(s: ParsedStack): string | undefined {
  const top = s.frames.find(isApp);
  if (!top) return undefined;
  const segment = top.className.slice(APP_PACKAGE.length).split(".")[0];
  return OWNERS[segment] ?? segment;
}
