// Confirm before write. A Jira write runs only after a preview: either the person answers a question the
// client shows them (elicitation), or the second call carries a token issued with the preview.
// The token is <expiry ms>.<HMAC>. The HMAC covers the expiry, the tool name and the exact arguments, keyed
// with a secret this process generates at start-up and never stores, so a token:
//   - runs only the write it was issued for (change one character and it no longer matches),
//   - expires after 5 minutes (a preview is a snapshot; a token found in a transcript later runs nothing),
//   - is void after a restart and on any other process.
// It proves the write was previewed by this server, recently, exactly as it is now. It does not prove that
// a person read the preview: the token goes back to the model. Elicitation, when the client supports it,
// puts the person in the loop instead.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const TOKEN_TTL_MS = 5 * 60_000;
const SECRET = randomBytes(32); // per server process

/** Our own refusals (as opposed to Jira's): reported with the prefix "refused:". */
export class WriteRefused extends Error {}

/** The tool name plus its arguments with keys sorted and undefined values dropped, so the same write always
 *  signs the same way. The arguments are the ones after schema parsing (trimmed, defaults applied). */
export function canonical(tool: string, args: Record<string, unknown>): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => [k, sorted((v as Record<string, unknown>)[k])]))
    : v;
  return `${tool}\n${JSON.stringify(sorted(args))}`;
}

const mac = (exp: string, payload: string) => createHmac("sha256", SECRET).update(`${exp}\n${payload}`).digest("base64url").slice(0, 22);

export function sign(payload: string, now = Date.now()): string {
  const exp = String(now + TOKEN_TTL_MS);
  return `${exp}.${mac(exp, payload)}`;
}

export function verify(payload: string, token: string, now = Date.now()): void {
  const [exp, given] = token.split(".");
  const want = mac(exp ?? "", payload);
  // Length first: timingSafeEqual throws on buffers of different lengths
  if (!given || given.length !== want.length || !timingSafeEqual(Buffer.from(given), Buffer.from(want)))
    throw new WriteRefused("confirm token does not match this exact write: preview it again");
  // The MAC is checked before the expiry, so a forged expiry is reported as a mismatch, not as "expired"
  if (Number(exp) < now) throw new WriteRefused("confirm token expired (5 minutes): preview it again");
}
