---
title: "API gateway 503 and 504 timeouts"
type: runbook
summary: "Requests fail with 503 Service Unavailable or 504 Gateway Timeout when an upstream service is overloaded or slow."
services: [edge-gateway, public-api]
errorCodes: ["503", "504"]
tags: [timeout, latency, incident, troubleshooting]
related: [webhook-502-bad-gateway, api-rate-limits-err-429]
owner: platform-team
updated: 2026-10-02
---

## Symptoms
- Spikes of `503` (no healthy upstream) or `504` (upstream did not answer within 30 s).
- p99 latency on the affected route rises before the errors start.

## Diagnosis
1. Check upstream health checks on the gateway dashboard.
2. Compare request volume with the last 7 days: a traffic burst points to capacity, flat traffic points to a slow dependency.
3. Look for slow database queries or exhausted connection pools in the upstream service.

## Mitigation
- Scale the upstream service horizontally.
- If one tenant drives the burst, apply a temporary rate limit for that tenant.
- Increase the gateway timeout only as a last resort.

## Escalation
- Sustained 5xx above 2% for 10 minutes: page the service owner.
