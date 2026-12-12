// GENERATED from shared/pii.ts by scripts/sync-shared.mjs. Do not edit here: edit shared/pii.ts and run "npm run sync-shared".
// PII masking, shared by Log-MCP and Email-MCP. Log-MCP passes every string it returns through maskText, so
// raw emails, IP addresses, phone numbers, tokens, API keys and card numbers never reach the model's context
// window; Email-MCP uses the same rules to block them from customer emails. Placeholders are used instead of
// partial masks: nothing of the original value is kept.

export const PLACEHOLDERS = {
  email: "[EMAIL]",
  ip: "[IP]",
  token: "[TOKEN]",
  apiKey: "[API_KEY]",
  card: "[CARD]",
  phone: "[PHONE]",
} as const;
export type PiiKind = keyof typeof PLACEHOLDERS;
export type Redactions = Partial<Record<PiiKind, number>>;

// Luhn check: only digit runs that are valid card numbers are masked, so request IDs and timestamps survive
function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

// Order matters: tokens and keys are masked before emails and IPs so their parts are not matched twice
const RULES: { kind: PiiKind; re: RegExp; replace?: (m: string, ...g: string[]) => string | null }[] = [
  { kind: "token", re: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/g, replace: () => `Bearer ${PLACEHOLDERS.token}` },
  // HTTP Basic credentials are base64 of "user:password": mask them like a token, after the header name only
  { kind: "token", re: /\b((?:Proxy-)?Authorization:\s*)Basic\s+[A-Za-z0-9+/]+={0,2}/gi, replace: (_m, header) => `${header}Basic ${PLACEHOLDERS.token}` },
  { kind: "token", re: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g }, // JWT
  { kind: "apiKey", re: /\b(?:sk|pk|tf)_(?:live|test)_[A-Za-z0-9]{8,}\b/g }, // prefixed keys
  // key=value secrets; skips values an earlier rule already replaced with a placeholder
  { kind: "apiKey", re: /\b(api[_-]?key|x-api-key|secret|password)(\s*[=:]\s*)(["']?)(?!\[[A-Z_]+\])[^\s"'&,;)\]}]+\3/gi, replace: (_m, k, sep, q) => `${k}${sep}${q}${PLACEHOLDERS.apiKey}${q}` },
  { kind: "email", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { kind: "ip", re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g },
  { kind: "ip", re: /\b(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\b/gi }, // full-form IPv6
  // compressed IPv6 ("2001:db8::7334", "fe80::1ff:fe23:4567:890a", "::1"); at least two hex groups, so C++ "std::" survives
  { kind: "ip", re: /(?<![0-9a-z:])(?:(?:[0-9a-f]{1,4}:){1,7}|:):(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?(?![0-9a-z:])/gi,
    replace: (m) => ((m.match(/[0-9a-f]{1,4}/gi) ?? []).length >= 2 || m === "::1" ? PLACEHOLDERS.ip : null) },
  { kind: "card", re: /\b(?:\d[ -]?){12,18}\d\b/g, replace: (m) => (luhn(m.replace(/\D/g, "")) ? PLACEHOLDERS.card : null) },
  // phone numbers: international (+44 20 7946 0958), (415) 555-0199, 415-555-0199; after cards so card digits are not split
  { kind: "phone", re: /\+\d[\d ()-]{7,}\d|\(\d{3}\) ?\d{3}-\d{4}|\b\d{3}[ .-]\d{3}[ .-]\d{4}\b/g },
];

export function maskText(text: string, counts: Redactions = {}): string {
  let out = text;
  for (const { kind, re, replace } of RULES) {
    out = out.replace(re, (m: string, ...rest: unknown[]) => {
      const groups = rest.slice(0, -2) as string[]; // drop offset and input string
      const r = replace ? replace(m, ...groups) : PLACEHOLDERS[kind];
      if (r === null) return m; // the rule decided this match is not PII (e.g. failed Luhn)
      counts[kind] = (counts[kind] ?? 0) + 1;
      return r;
    });
  }
  return out;
}

// Masks every string value in a flat or nested object; numbers and booleans pass through
export function maskDeep<T>(value: T, counts: Redactions = {}): T {
  if (typeof value === "string") return maskText(value, counts) as T;
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, counts)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, counts)])) as T;
  }
  return value;
}

export function addRedactions(total: Redactions, more: Redactions): Redactions {
  for (const [k, n] of Object.entries(more) as [PiiKind, number][]) total[k] = (total[k] ?? 0) + n;
  return total;
}
