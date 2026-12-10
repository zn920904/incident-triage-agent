---
title: "Webhook deliveries failing with 502 Bad Gateway"
type: runbook
summary: "Customer webhook endpoints receive 502 errors from the delivery edge; usually a tenant endpoint or proxy problem, sometimes a platform regression after a deploy."
services: [webhooks, edge-gateway]
errorCodes: ["502"]
tags: [webhook, delivery, incident, troubleshooting]
related: [webhook-signature-mismatch, gateway-503-504-timeouts, 2026-10-webhook-backlog]
owner: platform-team
updated: 2026-11-20
---

## Symptoms
- Delivery log shows `502 Bad Gateway` for one or more tenants.
- Retries are scheduled (5 attempts, exponential backoff) and keep failing.

## Diagnosis
1. Check whether the failures are limited to one tenant: filter the delivery log by `tenant_id`.
2. If only one tenant is affected, inspect the upstream: the customer endpoint or their reverse proxy returns 502 to our edge.
3. If several tenants fail at the same time, compare the start time with the latest `edge-gateway` deploy.
4. Look for `upstream connect error` or `connection reset` in the edge logs.

## Mitigation
- Single tenant: ask the customer to check their proxy and TLS termination; pause deliveries for that endpoint to stop retry storms.
- Multiple tenants after a deploy: roll back `edge-gateway` to the previous version.
- After recovery, replay failed deliveries from the dead-letter queue.

## Escalation
- Multiple tenants or an enterprise tenant affected: open a Bug with impact `outage` and page the platform on-call.
