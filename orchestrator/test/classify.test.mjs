// Unit tests for the deterministic triage rules (no servers needed).
import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, customerSummary, impactFor, jiraQuery, pickRunbook, topGroup } from "../lib/classify.mjs";

const group = (over = {}) => ({ service: "webhooks", status: 502, errorCode: "502", level: "error", count: 60, firstSeen: "2026-12-10T18:00:00Z", lastSeen: "2026-12-11T00:00:00Z", docsQuery: "webhooks 502", ...over });
const summary = (groups, totalRecords = 100, tier = "enterprise") => ({ tier, totalRecords, groups });

test("single tenant with the signature is single-tenant", () => {
  const c = classify("tenant-a", { "tenant-a": summary([group()], 95), "tenant-b": summary([]), "tenant-d": summary([group({ status: 200, errorCode: undefined, level: "warn" })]) });
  assert.equal(c.scope, "single-tenant");
  assert.deepEqual(c.affectedTenants, ["tenant-a"]); // tenant-d's slow 200s are a different signature
  assert.equal(c.impact, "outage"); // 60 of 95 = 63.2%
  assert.equal(c.failureRate, 63.2);
});

test("same signature in two or more tenants is platform", () => {
  const g = group({ service: "payments-api", status: 500, errorCode: "500", count: 7 });
  const c = classify("tenant-b", { "tenant-a": summary([g]), "tenant-b": summary([g], 44, "professional"), "tenant-c": summary([]) });
  assert.equal(c.scope, "platform");
  assert.deepEqual(c.affectedTenants, ["tenant-a", "tenant-b"]);
  assert.equal(c.tier, "professional"); // tier of the reporting tenant drives the SLA
  assert.equal(c.impact, "degraded");
});

test("no errors means nothing to triage", () => {
  const c = classify("tenant-c", { "tenant-c": summary([], 30, "starter") });
  assert.equal(c.scope, "none");
  assert.equal(c.tier, "starter");
});

test("errors are preferred over larger warning groups", () => {
  const g = topGroup(summary([group({ level: "warn", count: 99, status: 429 }), group({ count: 3 })]));
  assert.equal(g.status, 502);
});

test("impact thresholds", () => {
  assert.equal(impactFor(50, 100).impact, "outage");
  assert.equal(impactFor(1, 100).impact, "degraded");
  assert.equal(impactFor(0, 100).impact, "minor");
  assert.equal(impactFor(0, 0).rate, 0); // no division by zero
});

test("jira query and customer summary carry no log details", () => {
  assert.equal(jiraQuery({ service: "payments-api", status: 500 }), "payment 500");
  assert.equal(jiraQuery({ service: "webhooks", status: 502 }), "webhook 502");
  const c = classify("tenant-a", { "tenant-a": summary([group({ sampleRequestIds: ["req-1"] })], 95) });
  const text = customerSummary(c);
  assert.equal(text, "Webhook deliveries failed with HTTP 502 errors between Dec 10, 18:00 UTC and Dec 11, 00:00 UTC. We are checking your configuration and our side.");
  assert.doesNotMatch(text, /req-|@|\d+\.\d+\.\d+\.\d+/);
  // internal service names are replaced; unknown services get a generic phrase
  const p = classify("tenant-b", { "tenant-b": summary([group({ service: "payments-api", status: 500, errorCode: "500" })]), "tenant-a": summary([group({ service: "payments-api", status: 500, errorCode: "500" })]) });
  assert.match(customerSummary(p), /^Payment requests failed/);
  assert.doesNotMatch(customerSummary(p), /payments-api/);
  const u = classify("tenant-a", { "tenant-a": summary([group({ service: "billing-worker" })]) });
  assert.match(customerSummary(u), /^Requests to our platform failed/);
});

test("a few matching errors in another tenant do not make a failure platform-wide", () => {
  const up = (host) => [{ host, outside: true, count: 1 }];
  const c = classify("tenant-a", { "tenant-a": summary([group({ count: 70, upstreams: up("hooks.acme.example") })], 114), "tenant-b": summary([group({ count: 1, upstreams: up("hooks.b.example") })]) });
  assert.equal(c.scope, "single-tenant");
  assert.deepEqual(c.strayTenants, ["tenant-b"]);
  assert.match(c.reason, /tenant-b: too few to count/);
  // uneven but real: every tenant above the threshold (3, or a tenth of the reporting tenant's count)
  const g = (count) => group({ count, upstreams: [{ host: "edge-gateway", outside: false, count }] });
  const p = classify("tenant-a", { "tenant-a": summary([g(25)], 62), "tenant-b": summary([g(5)]), "tenant-c": summary([g(4)]), "tenant-d": summary([g(3)]) });
  assert.equal(p.scope, "platform");
  assert.deepEqual(p.affectedTenants, ["tenant-a", "tenant-b", "tenant-c", "tenant-d"]);
});

test("tenants that each fail against their own outside host are separate customer problems", () => {
  const up = (host) => [{ host, outside: true, count: 60 }];
  const c = classify("tenant-a", { "tenant-a": summary([group({ upstreams: up("hooks.acme.example") })], 93), "tenant-d": summary([group({ upstreams: up("hooks.tenant-d.example") })]) });
  assert.equal(c.scope, "single-tenant");
  assert.deepEqual(c.separateCustomerEndpoints, ["tenant-a", "tenant-d"]);
  assert.match(c.reason, /each against its own outside host/);
  // the same outside host (a shared provider) is still shared
  const s = classify("tenant-a", { "tenant-a": summary([group({ upstreams: up("api.provider.example") })], 93), "tenant-d": summary([group({ upstreams: up("api.provider.example") })]) });
  assert.equal(s.scope, "platform");
});

test("warnings with no failed request are at most degraded", () => {
  const late = group({ service: "webhooks", status: 200, errorCode: undefined, level: "warn", count: 60 });
  const c = classify("tenant-d", { "tenant-d": summary([late], 93) }); // 65%: would be an outage
  assert.equal(c.impact, "degraded");
  assert.match(c.impactNote, /warnings only/);
  const backlog = group({ service: "delivery-queue", status: undefined, errorCode: undefined, level: "warn", count: 10 });
  assert.equal(classify("tenant-d", { "tenant-d": summary([backlog], 10) }).impact, "degraded");
  const limited = group({ service: "public-api", status: 429, errorCode: "ERR-429", level: "warn", count: 60 });
  assert.equal(classify("tenant-c", { "tenant-c": summary([limited], 90) }).impact, "outage"); // rejected requests are failures
});

test("the runbook to follow skips postmortems unless nothing else matched", () => {
  const pm = { slug: "2026-10-webhook-backlog", type: "postmortem" };
  const rb = { slug: "webhook-delivery-delays", type: "runbook" };
  const faq = { slug: "api-rate-limits-err-429", type: "faq" };
  assert.equal(pickRunbook([pm, rb]).slug, "webhook-delivery-delays");
  assert.equal(pickRunbook([faq, rb]).slug, "api-rate-limits-err-429"); // a FAQ is something to follow too
  assert.equal(pickRunbook([pm]).slug, "2026-10-webhook-backlog");
  assert.equal(pickRunbook([]), null);
  assert.equal(pickRunbook(undefined), null);
});
