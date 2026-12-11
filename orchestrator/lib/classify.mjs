// Deterministic triage rules used by the scripted host. Claude Desktop makes the same decisions
// from the same tool results; this module makes the expected outcome explicit and testable.

// Impact thresholds on the failing share of the service's requests for the reporting tenant
// (labels match the SLA policy: outage | degraded | minor).
export const OUTAGE_RATE = 50; // percent: most requests fail, the core function is unavailable
export const DEGRADED_RATE = 1; // percent: a visible share fails, a retry or workaround may work

// Two groups describe the same failure when service, HTTP status and error code all match
const sameSignature = (a, b) =>
  a.service === b.service && (a.status ?? null) === (b.status ?? null) && (a.errorCode ?? null) === (b.errorCode ?? null);

// Pick the failure to triage: the largest error group, preferring real errors over warnings
export function topGroup(summary) {
  const groups = summary?.groups ?? [];
  return groups.find((g) => g.level === "error") ?? groups[0] ?? null;
}

export function impactFor(failingRecords, totalRecords) {
  const rate = totalRecords ? Math.round((failingRecords / totalRecords) * 1000) / 10 : 0; // percent, one decimal
  const impact = rate >= OUTAGE_RATE ? "outage" : rate >= DEGRADED_RATE ? "degraded" : "minor";
  return { rate, impact };
}

// summaries: { [tenantId]: get_error_summary result for the same service and window }
export function classify(tenantId, summaries) {
  const own = summaries[tenantId];
  const group = topGroup(own);
  if (!group) return { scope: "none", tenantId, tier: own?.tier, reason: "No errors in this window for this tenant and service." };

  // Which tenants show the same signature? Two or more means a shared (platform) cause.
  const affectedTenants = Object.entries(summaries)
    .filter(([, s]) => (s?.groups ?? []).some((g) => sameSignature(g, group)))
    .map(([id]) => id)
    .sort();
  const scope = affectedTenants.length >= 2 ? "platform" : "single-tenant";
  const { rate, impact } = impactFor(group.count, own.totalRecords);

  return {
    scope,
    tenantId,
    tier: own.tier,
    signature: { service: group.service, status: group.status, errorCode: group.errorCode },
    affectedTenants,
    failingRecords: group.count,
    totalRecords: own.totalRecords,
    failureRate: rate,
    impact,
    firstSeen: group.firstSeen,
    lastSeen: group.lastSeen,
    docsQuery: group.docsQuery,
    reason:
      scope === "platform"
        ? `${affectedTenants.length} tenants show the same ${group.service} ${group.status ?? group.errorCode ?? group.level} errors: a shared (platform) cause is likely.`
        : `Only ${tenantId} shows these errors: likely client-side or tenant configuration. Confirm with the runbook before blaming the customer.`,
  };
}

// Jira text query for "is this already tracked?": a service keyword plus the status code.
// "payments-api" -> "payment", "webhooks" -> "webhook"; Jira and the mock both match substrings of words.
export function jiraQuery(signature) {
  const word = signature.service.split("-")[0].replace(/s$/, "");
  return [word, signature.status ?? signature.errorCode].filter(Boolean).join(" ");
}

// Internal service names stay internal: customers read what the service does for them
const CUSTOMER_NAMES = {
  webhooks: "Webhook deliveries",
  "delivery-queue": "Webhook deliveries",
  "payments-api": "Payment requests",
  auth: "Sign-ins",
  reporting: "Report exports",
  search: "Search requests",
  "public-api": "API requests",
};

// "2026-12-10T14:06:59.482Z" -> "Dec 10, 14:06 UTC"
const utc = (iso) => {
  const d = new Date(iso);
  return `${d.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}, ${iso.slice(11, 16)} UTC`;
};

// Customer-safe one-liner for the acknowledgement email: no request IDs, hosts, log text or internal
// service names. States the observed window in the past tense, so a failure that stopped hours ago
// is not described as ongoing.
export function customerSummary(c) {
  const what = CUSTOMER_NAMES[c.signature.service] ?? "Requests to our platform";
  const how = c.signature.status ? `with HTTP ${c.signature.status} errors` : "with errors";
  const scope = c.scope === "platform" ? "This affects several customers and is being treated as a platform issue." : "We are checking your configuration and our side.";
  return `${what} failed ${how} between ${utc(c.firstSeen)} and ${utc(c.lastSeen)}. ${scope}`;
}
