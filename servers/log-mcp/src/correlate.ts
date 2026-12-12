// correlate_metrics: lines up three signals for one service to say when a failure began, how large it is, and
// whether it looks like a platform regression or a client-side problem:
//   1. L7 metrics (hourly 5xx counts and p95 latency over 7 days): when the current bad period began, before/after
//   2. stack traces from the logs, grouped by fingerprint: is there a new exception, and whose code threw it
//   3. the deploy history: was the service whose code threw deployed shortly before the failure began
// The rules are pure functions (findOnset, verdict) so they can be tested without data files.
import type { DeployHistory, DeployRecord } from "./deploys.js";
import type { LogService, Window } from "./logs.js";
import type { MetricsService } from "./metrics/service.js";
import type { MetricPoint } from "./metrics/types.js";

const HOUR = 3_600_000;
export const LOOKBACK_STEPS = 168; // 7 days of hourly steps
export const GAP_STEPS = 12; // bad steps at most 12 hours apart belong to the same failure (sparse errors leave gaps)
export const SLOW_FACTOR = 3; // a step is slow when its p95 is at least 3x the typical p95 ...
export const SLOW_FLOOR_MS = 1_000; // ... and at least 1 s
export const ONGOING_STEPS = 3; // still going if the last bad step is within the last 3 hours
export const AFFECTED_MIN = 3; // a tenant counts as affected with at least 3 5xx since the failure began
export const CLIENT_4XX_SHARE = 5; // percent of requests rejected with 4xx in the last 24 h that counts as client errors
export const CLIENT_4XX_MIN = 5;
export const MIN_FAILURES = 3; // a 5xx period with fewer failures than this is background noise, not a failure
export const RATE_JUMP = 5; // a known exception counts as changed when its hourly rate since the start is 5x its rate before ...
export const RATE_JUMP_MIN = 3; // ... and it occurred at least 3 times since

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
const pct = (part: number, whole: number) => (whole ? Math.round((1000 * part) / whole) / 10 : 0);

export interface Onset { kind: "5xx" | "latency"; index: number; last: number; ongoing: boolean; badSteps: number }

/** The typical p95 of a series (median over steps with traffic) and the p95 at which a step counts as slow. */
export function slowThreshold(points: MetricPoint[]) {
  const typicalP95 = median(points.filter((p) => p.requests > 0).map((p) => p.p95LatencyMs!));
  return { typicalP95, slowAt: typicalP95 === null ? Infinity : Math.max(SLOW_FACTOR * typicalP95, SLOW_FLOOR_MS) };
}

/**
 * The current bad period in an hourly series, for 5xx (a step with any 5xx) or for latency (a step whose p95 is at
 * least 3x the typical p95 and at least 1 s). Kept apart, so a slow backlog and failing requests in the same service
 * are not merged into one failure. Starting from the latest bad step, earlier bad steps at most GAP_STEPS apart are
 * the same failure; the earliest of them is the onset. undefined when no step is bad.
 */
export function findOnset(points: MetricPoint[], kind: "5xx" | "latency"): Onset | undefined {
  const { slowAt } = slowThreshold(points);
  const isBad = kind === "5xx" ? (p: MetricPoint) => p.errors5xx > 0 : (p: MetricPoint) => (p.p95LatencyMs ?? 0) >= slowAt;
  const bad = points.map((p, i) => (isBad(p) ? i : -1)).filter((i) => i >= 0);
  if (!bad.length) return undefined;
  let k = bad.length - 1;
  while (k > 0 && bad[k] - bad[k - 1] <= GAP_STEPS) k--;
  const last = bad[bad.length - 1];
  return { kind, index: bad[k], last, ongoing: last >= points.length - ONGOING_STEPS, badSteps: bad.length - k };
}

export interface StackGroup {
  fingerprint: string; exception: string; codeOwner: string; firstSeen: string; count: number;
  rateJumped?: boolean; // seen before the failure began, but much more often since
  countSinceFailureBegan?: number;
  tenants?: { tenantId: string; count: number }[];
}
export interface VerdictInput {
  service: string;
  onsetAt?: string; // when the failure began; absent when the metrics show no bad period
  stacks: StackGroup[];
  failuresAfter: number; // 5xx since the failure began
  upstreams: { host: string; outside: boolean; count: number }[];
  lead?: DeployRecord; // deploy of this service shortly before the failure began
  ownerLeads: Record<string, DeployRecord | undefined>; // deploys of other services whose code threw
  last24h: { requests: number; errors4xx: number };
  backgroundStacks: number; // 5xx with a stack when there is no bad period
  focus?: { tenantId: string; failuresSince: number; outsideSince: number; outsideHosts: string[] }; // the reporting tenant
  beganAsSlowdown?: { slowSince: string; failingSince: string }; // the failure began as a slowdown, 5xx came later
}
export type LikelySide = "platform (deploy lead)" | "platform" | "customer" | "unknown";
export interface Verdict { likelySide: LikelySide; finding: string; reasons: string[] }

const deployed = (d: DeployRecord) => `${d.service} ${d.version} was deployed at ${d.timestamp}`;

export function verdict(v: VerdictInput): Verdict {
  if (!v.onsetAt) {
    if (v.last24h.errors4xx >= CLIENT_4XX_MIN && pct(v.last24h.errors4xx, v.last24h.requests) >= CLIENT_4XX_SHARE) {
      return { likelySide: "customer", finding: `Client errors: ${v.last24h.errors4xx} requests rejected with 4xx in the last 24 h (${pct(v.last24h.errors4xx, v.last24h.requests)} %), and no 5xx.`, reasons: ["4xx means the platform answered and refused the request (limits, credentials, bad input), not that it failed."] };
    }
    if (v.backgroundStacks) {
      return { likelySide: "unknown", finding: `No bad period in the metrics: ${v.backgroundStacks} failures with stack traces are background errors, not an incident by these numbers.`, reasons: ["No hour in the last 7 days stands out from the rest."] };
    }
    return { likelySide: "unknown", finding: `No failure in ${v.service}'s metrics in the last 7 days.`, reasons: [] };
  }
  const began = Date.parse(v.onsetAt);
  const isNew = (s: StackGroup) => Date.parse(s.firstSeen) >= began - HOUR; // first seen in the onset hour or later
  // what changed: a stack first seen since the failure began, or a known one whose rate jumped
  const fresh = v.stacks.filter((s) => isNew(s) || s.rateJumped);
  const known = v.stacks.filter((s) => !isNew(s) && !s.rateJumped);
  const reasons: string[] = [];
  if (v.beganAsSlowdown) reasons.push(`It began as a slowdown at ${v.beganAsSlowdown.slowSince}, in the same tenants that fail; 5xx followed from ${v.beganAsSlowdown.failingSince}. A deploy between the two is not a lead.`);
  if (known.length) reasons.push(`${known.map((s) => s.exception).join(", ")} was already seen before the failure began (since ${known[0].firstSeen}): a known error, not what changed.`);
  for (const s of fresh.filter((x) => x.rateJumped)) reasons.push(`${s.exception} was seen before (since ${s.firstSeen}), but ${s.countSinceFailureBegan} times since the failure began: its rate jumped, so it counts as what changed.`);
  // the reporting tenant's own failures go to its own endpoint, and none of the changed stacks is in its records:
  // its problem is on its side, whatever the platform has elsewhere
  const f = v.focus;
  if (f && f.failuresSince > 0 && f.outsideSince * 2 >= f.failuresSince && !fresh.some((s) => s.tenants?.some((t) => t.tenantId === f.tenantId))) {
    reasons.unshift(`${f.tenantId}'s failures went to ${f.outsideHosts.join(", ")}, outside the platform, with no stack trace: the platform handled them.`);
    if (fresh.length) {
      const s = fresh[0];
      const others = (s.tenants ?? []).map((t) => t.tenantId).join(", ");
      reasons.push(`Separate finding: ${s.exception} in ${s.codeOwner}'s code affects ${others || "other tenants"}, not ${f.tenantId}${v.lead ? `; ${deployed(v.lead)}, a lead for that one` : ""}.`);
    }
    return { likelySide: "customer", finding: `Client side for ${f.tenantId}: ${v.service} fails against its own endpoint outside the platform.`, reasons };
  }
  const own = fresh.filter((s) => s.codeOwner === v.service);
  const other = fresh.filter((s) => s.codeOwner !== v.service && s.codeOwner !== "library code only");
  if (own.length) {
    const s = own[0];
    reasons.unshift(s.rateJumped ? `${s.exception} (fingerprint ${s.fingerprint}) jumped to ${s.countSinceFailureBegan} times since the failure began, in ${v.service}'s own code.` : `${s.exception} (${s.count} times, fingerprint ${s.fingerprint}) first appeared at ${s.firstSeen}, in ${v.service}'s own code.`);
    if (v.lead) reasons.push(`${deployed(v.lead)}, before the failure began: a lead, not proof.`);
    return { likelySide: v.lead ? "platform (deploy lead)" : "platform", finding: v.lead ? `Platform regression in ${v.service}: a new exception in its code since ${v.lead.version}.` : `Platform fault in ${v.service}: a new exception in its code, with no deploy of ${v.service} shortly before.`, reasons };
  }
  if (other.length) {
    const s = other[0];
    const lead = v.ownerLeads[s.codeOwner];
    reasons.unshift(`${s.exception} (${s.count} times, fingerprint ${s.fingerprint}) first appeared at ${s.firstSeen}, in ${s.codeOwner}'s code, not ${v.service}'s.`);
    if (lead) reasons.push(`${deployed(lead)}, before the failure began: a lead, not proof.`);
    return { likelySide: "platform", finding: `The failure in ${v.service} comes from ${s.codeOwner}: look there first.`, reasons };
  }
  if (v.failuresAfter === 0) {
    return { likelySide: "unknown", finding: `Slower without failing: latency rose but there were no 5xx (a backlog, or a slow dependency).`, reasons };
  }
  const outside = v.upstreams.filter((u) => u.outside);
  const outsideCount = outside.reduce((n, u) => n + u.count, 0);
  if (outsideCount * 2 >= v.failuresAfter) {
    reasons.unshift(`The failures went to ${outside.map((u) => u.host).join(", ")}, outside the platform, and none has a stack trace: the platform handled them.`);
    return { likelySide: "customer", finding: `Client side: ${v.service} fails against an endpoint outside the platform.`, reasons };
  }
  reasons.unshift("The 5xx have no new stack trace: the code handled the failure, so the stack cannot say where it is.");
  if (v.lead) {
    reasons.push(`${deployed(v.lead)}, before the failure began: a lead, not proof.`);
    return { likelySide: "platform (deploy lead)", finding: `5xx in ${v.service} since a deploy, without a stack trace to confirm it.`, reasons };
  }
  return { likelySide: "unknown", finding: `5xx in ${v.service} with no stack trace and no deploy lead: read classify_failure and search_logs.`, reasons };
}

export async function correlateMetrics(
  deps: { logs: LogService; metrics: MetricsService; deploys: DeployHistory },
  p: { service: string; tenantId?: string; to?: Date; logSource?: string; metricSource?: string },
) {
  const to = p.to ?? new Date();
  const window: Window = { from: new Date(to.getTime() - LOOKBACK_STEPS * HOUR), to };
  const whole = await deps.metrics.series({ service: p.service, window, step: "1h", source: p.metricSource, tenantId: undefined });
  if (p.tenantId) await deps.metrics.series({ service: p.service, tenantId: p.tenantId, window, step: "1h", source: p.metricSource }); // checks the tenant
  const points = whole.points;
  const perTenant = new Map<string, MetricPoint[]>();
  for (const t of deps.logs.tenants) perTenant.set(t.id, (await deps.metrics.series({ service: p.service, tenantId: t.id, window, step: "1h", source: p.metricSource })).points);
  const { slowAt } = slowThreshold(points);
  // failing requests decide when the failure began; a 5xx period with fewer than MIN_FAILURES failures is noise
  let errorOnset = findOnset(points, "5xx");
  if (errorOnset && points.slice(errorOnset.index).reduce((n, x) => n + x.errors5xx, 0) < MIN_FAILURES) errorOnset = undefined;
  const slowOnset = findOnset(points, "latency");
  // a slowdown that ran into the 5xx period, in the same tenants, is the same failure's first stage
  let slowFirst = false;
  if (errorOnset && slowOnset && slowOnset.index < errorOnset.index && slowOnset.last >= errorOnset.index - GAP_STEPS) {
    const slowTenants = [...perTenant].filter(([, xs]) => xs.slice(slowOnset.index, errorOnset!.index).some((x) => (x.p95LatencyMs ?? 0) >= slowAt)).map(([id]) => id);
    const failingTenants = [...perTenant].filter(([, xs]) => xs.slice(errorOnset!.index).some((x) => x.errors5xx > 0)).map(([id]) => id);
    slowFirst = slowTenants.some((id) => failingTenants.includes(id));
  }
  const onset = slowFirst ? { ...errorOnset!, index: slowOnset!.index, badSteps: errorOnset!.last - slowOnset!.index + 1 } : errorOnset ?? slowOnset;
  const onsetStep = onset ? new Date(points[onset.index].t) : undefined;
  const failures = await deps.logs.serviceFailures(p.service, window, { focusTenant: p.tenantId, firstAfter: onsetStep, slowAtMs: Number.isFinite(slowAt) ? slowAt : undefined, sourceName: p.logSource });
  // the precise start: the first 5xx in the onset hour, or the first slow request when it began as a slowdown
  const inHour = (t?: string) => (t && onsetStep && Date.parse(t) < onsetStep.getTime() + HOUR ? t : undefined);
  const slowStart = slowFirst || onset?.kind === "latency" ? inHour(failures.firstSlowAfter) : undefined;
  const firstFailure = slowFirst || onset?.kind === "latency" ? slowStart : inHour(failures.firstFailureAfter);
  const onsetAt = onsetStep ? (firstFailure ?? onsetStep.toISOString()) : undefined;
  // a known exception whose rate jumped since the start counts as changed
  const stacks = failures.stacks.map((st) => {
    if (!onsetAt || Date.parse(st.firstSeen) >= Date.parse(onsetAt) - HOUR) return st;
    const since = st.countSinceFailureBegan ?? 0;
    const hoursSince = Math.max((to.getTime() - Date.parse(onsetAt)) / HOUR, 1);
    const hoursBefore = Math.max((Date.parse(onsetAt) - window.from.getTime()) / HOUR, 1);
    const jumped = since >= RATE_JUMP_MIN && since / hoursSince >= RATE_JUMP * ((st.count - since) / hoursBefore);
    return jumped ? { ...st, rateJumped: true } : st;
  });

  const sum = (xs: MetricPoint[]) => {
    const requests = xs.reduce((n, x) => n + x.requests, 0);
    const errors5xx = xs.reduce((n, x) => n + x.errors5xx, 0);
    return { requests, errors5xx, errorRate5xx: pct(errors5xx, requests), medianStepP95LatencyMs: median(xs.filter((x) => x.requests > 0).map((x) => x.p95LatencyMs!)) };
  };
  const before = onset ? points.slice(Math.max(0, onset.index - 24), onset.index) : [];
  const after = onset ? points.slice(onset.index) : [];

  const affectedTenants = [];
  if (onset) {
    for (const [tenantId, xs] of perTenant) {
      const s = sum(xs.slice(onset.index));
      if (s.errors5xx >= AFFECTED_MIN) affectedTenants.push({ tenantId, errors5xx: s.errors5xx, errorRate5xx: s.errorRate5xx });
    }
  }
  const lead = onsetAt ? deps.deploys.leadFor(p.service, new Date(onsetAt)) : undefined;
  const owners = [...new Set(stacks.map((s) => s.codeOwner).filter((o) => o !== p.service && o !== "library code only"))];
  const ownerLeads = Object.fromEntries(owners.map((o) => [o, onsetAt ? deps.deploys.leadFor(o, new Date(onsetAt)) : undefined]));
  const otherDeploys = onsetAt
    ? deps.deploys.list({ from: new Date(Date.parse(onsetAt) - 24 * HOUR), to: new Date(onsetAt) }).deploys.filter((d) => d.service !== p.service)
    : [];
  const last24 = points.slice(-24);
  const v = verdict({
    service: p.service,
    onsetAt,
    stacks,
    failuresAfter: after.reduce((n, x) => n + x.errors5xx, 0),
    upstreams: failures.upstreams,
    lead,
    ownerLeads,
    last24h: { requests: last24.reduce((n, x) => n + x.requests, 0), errors4xx: last24.reduce((n, x) => n + x.errors4xx, 0) },
    backgroundStacks: onset ? 0 : failures.withStack,
    ...(failures.focus ? { focus: failures.focus } : {}),
    ...(slowFirst && onsetAt ? { beganAsSlowdown: { slowSince: onsetAt, failingSince: inHour(failures.firstFailureAfter) ?? points[errorOnset!.index].t } } : {}),
  });
  if (onset) {
    const b = sum(before);
    const a = sum(after);
    v.reasons.push(`Metrics (${whole.source}, all tenants): 5xx rate ${b.errorRate5xx} % → ${a.errorRate5xx} %, median hourly p95 ${b.medianStepP95LatencyMs ?? "n/a"} ms → ${a.medianStepP95LatencyMs ?? "n/a"} ms, from the 24 h before the failure began to since.`);
    if (affectedTenants.length >= 2) v.reasons.push(`${affectedTenants.length} tenants have at least ${AFFECTED_MIN} 5xx since then: not one customer's problem.`);
  }
  return {
    service: p.service,
    tenant: p.tenantId ?? "all tenants",
    sources: { metrics: whole.source, logs: failures.source },
    lookback: { from: window.from.toISOString(), to: window.to.toISOString(), step: "1h" },
    ...(onset && onsetAt
      ? {
        failure: {
          kind: onset.kind,
          beganAt: onsetAt,
          ...(slowFirst ? { beganAsSlowdown: true, failingSince: points[errorOnset!.index].t } : {}),
          ...(firstFailure ? {} : { beganNote: "from the metrics only (the hour)" }),
          ongoing: onset.ongoing,
          lastBadHour: points[onset.last].t,
          badHours: onset.badSteps,
          before: { from: before[0]?.t, ...sum(before) },
          since: sum(after),
          ...(!slowFirst && errorOnset && slowOnset && slowOnset.index !== errorOnset.index ? { latencyRoseAt: points[slowOnset.index].t, latencyNote: "latency rose at a different time from the 5xx: possibly a separate problem in the same service" } : {}),
        },
        affectedTenants,
      }
      : {}),
    stacks: stacks.map((s) => ({ ...s, ...(onsetAt ? { newSinceFailureBegan: Date.parse(s.firstSeen) >= Date.parse(onsetAt) - HOUR } : {}) })),
    ...(failures.upstreams.length ? { upstreams: failures.upstreams.slice(0, 5) } : {}),
    ...(lead ? { deployLead: { service: lead.service, version: lead.version, previousVersion: lead.previousVersion, deployedAt: lead.timestamp, minutesBeforeFailure: Math.round((Date.parse(onsetAt!) - Date.parse(lead.timestamp)) / 60_000), summary: lead.summary } } : {}),
    ...(otherDeploys.length ? { otherDeploysIn24hBefore: otherDeploys.map((d) => ({ service: d.service, version: d.version, at: d.at, status: d.status })) } : {}),
    verdict: v,
    note: "A deploy before the failure is a lead, not proof. Stack groups show code (exception class and frames) and counts; exception messages are shown only for the focus tenant.",
  };
}
