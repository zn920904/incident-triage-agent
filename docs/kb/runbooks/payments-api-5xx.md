---
title: "Payments API returns 500 intermittently"
type: runbook
summary: "A small share of POST /payments requests fail with 500; check the latest deploy and the payment provider status first."
services: [payments-api]
errorCodes: ["500"]
tags: [payments, deploy, rollback, incident]
related: [2026-11-payments-outage, gateway-503-504-timeouts]
owner: payments-team
updated: 2026-11-25
---

## Symptoms
- Around 5% of `POST /payments` return `500 Internal Server Error`.

## Diagnosis
1. Compare the error start time with the latest `payments-api` deploy.
2. Check the payment provider status page and our provider latency metric.
3. Search the logs for `IdempotencyKeyConflict` and `ProviderTimeout`.

## Mitigation
- Errors began right after a deploy: roll back `payments-api`.
- Provider is degraded: enable the provider failover flag.

## Escalation
- Any payment failure for enterprise tenants: impact `outage`.
