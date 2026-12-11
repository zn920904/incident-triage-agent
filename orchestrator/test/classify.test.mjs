// Unit tests for the deterministic triage rules (no servers needed).
import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, customerSummary, impactFor, jiraQuery, topGroup } from "../lib/classify.mjs";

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
