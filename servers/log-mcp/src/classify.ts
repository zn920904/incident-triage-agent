// Failure classification rules. Pure functions over an error group's structured fields, so they can be tested
// with groups the sample generator never produces.
// Order of evidence: HTTP status and error code first, then the upstream host and latency, and message words
// only when those say nothing. No rule matched means "unknown": the tool does not guess.

export const CATEGORIES = ["upstream_unreachable", "timeout", "rate_limited", "backlog", "job_stalled", "unknown"] as const;
export type Category = (typeof CATEGORIES)[number];

// Hosts that belong to the platform. Any other upstream host is outside it (a customer endpoint, a provider).
const PLATFORM_SERVICES = new Set(["auth", "delivery-queue", "edge-gateway", "payments-api", "public-api", "reporting", "search", "webhooks"]);
export const isPlatformHost = (host: string) => {
  const h = host.toLowerCase().replace(/:\d+$/, "");
  return PLATFORM_SERVICES.has(h) || h.endsWith(".internal") || h.endsWith(".svc.cluster.local");
};

export interface GroupFacts {
  service: string;
  status?: number;
  errorCode?: string;
  level: string;
  upstreams: string[]; // distinct upstream hosts seen in the group
  maxLatencyMs?: number;
  messages: string[]; // raw sample messages, read for keywords only, never returned
}

export interface Classification {
  category: Category;
  evidence: string[]; // which rule matched, in words an engineer can check
}

const SLOW_MS = 60_000;

export function classifyGroup(g: GroupFacts): Classification {
  const code = (g.errorCode ?? "").toUpperCase();
  // 1. structured fields
  if (g.status === 429 || /(^|\D)429(\D|$)/.test(code)) return { category: "rate_limited", evidence: [g.status === 429 ? "HTTP 429" : `error code ${g.errorCode}`] };
  if (g.status === 502 || g.status === 503) return { category: "upstream_unreachable", evidence: [`HTTP ${g.status}`] };
  if (g.status === 504) return { category: "timeout", evidence: ["HTTP 504"] };
  // TLS failures happen before any HTTP status: the upstream cannot be reached securely
  if (/TLS|SSL|CERT/.test(code)) return { category: "upstream_unreachable", evidence: [`error code ${g.errorCode} (TLS)`] };
  if ((g.status === undefined || g.status < 400) && (g.maxLatencyMs ?? 0) >= SLOW_MS) {
    return { category: "backlog", evidence: [`succeeded or no status, but took up to ${Math.round((g.maxLatencyMs ?? 0) / 1000)} s`] };
  }
  // 2. message words, only when the fields above said nothing
  const text = g.messages.join("\n");
  if (/time[d ]?\s?out|timeout/i.test(text) || /exceeded the \d+\s?s request limit/i.test(text)) return { category: "timeout", evidence: ["the message mentions a timeout"] };
  if (/upstream connect error|connection (refused|reset)|ECONNREFUSED|ECONNRESET/i.test(text)) return { category: "upstream_unreachable", evidence: ["the message mentions a refused or reset connection"] };
  if (/handshake (failed|failure)|certificate (verify failed|has expired|expired)|x509:/i.test(text)) return { category: "upstream_unreachable", evidence: ["the message mentions a failed TLS handshake or certificate"] };
  if (/queue[_ ]depth|backlog|oldest_message_age/i.test(text)) return { category: "backlog", evidence: ["the message reports a queue depth or backlog"] };
  if (/\b(job|reindex|migration)\b.*\b(stopped|failed|aborted|stalled)\b/i.test(text)) return { category: "job_stalled", evidence: ["the message reports a stopped job"] };
  return { category: "unknown", evidence: ["no rule matched: read examples with search_logs"] };
}

export interface Side {
  likelySide: "customer" | "platform (deploy lead)" | "unknown";
  sideReason: string;
}

// Where the problem more likely sits. An outside upstream host or the tenant's own request rate points to the
// customer; a deploy of the same service shortly before the errors began is a lead to the platform, never proof.
export function sideFor(g: GroupFacts, c: Classification, deployLead?: { version: string }): Side {
  const outside = g.upstreams.filter((h) => !isPlatformHost(h));
  if (c.category === "rate_limited") return { likelySide: "customer", sideReason: "the tenant's own request rate hit the limit" };
  if (outside.length) return { likelySide: "customer", sideReason: `the failing upstream ${outside.join(", ")} is outside the platform` };
  if (deployLead) return { likelySide: "platform (deploy lead)", sideReason: `${g.service} ${deployLead.version} was deployed shortly before the errors began; a lead, not proof` };
  return { likelySide: "unknown", sideReason: "no outside upstream and no recent deploy of this service" };
}

// Is a failure shared by several tenants (a platform problem)? One or two matching errors in another tenant are
// noise, and tenants that each fail against their own outside host have separate customer problems that happen to
// look alike. The orchestrator applies the same rule (orchestrator/lib/classify.mjs); change both together.
export const SHARED_MIN = 3; // a tenant needs at least this many matching failures to count
export const SHARED_SHARE = 0.1; // ... and at least this share of the reference tenant's count

export interface TenantFailures { tenantId: string; count: number; upstreams: string[] }

export function sharedScope(perTenant: TenantFailures[], referenceCount: number) {
  const threshold = Math.max(SHARED_MIN, SHARED_SHARE * referenceCount);
  const counted = perTenant.filter((t) => t.count >= threshold);
  const stray = perTenant.filter((t) => t.count > 0 && t.count < threshold).map((t) => ({ tenantId: t.tenantId, count: t.count }));
  // each counted tenant fails only against outside hosts, and no host is shared between two tenants
  const hosts = counted.flatMap((t) => [...new Set(t.upstreams)]);
  const independent = counted.length >= 2 && counted.every((t) => t.upstreams.length > 0 && t.upstreams.every((h) => !isPlatformHost(h)))
    && new Set(hosts).size === hosts.length;
  return { threshold, tenants: counted.map((t) => t.tenantId).sort(), stray, independent, shared: counted.length >= 2 && !independent };
}
