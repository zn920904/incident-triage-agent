---
title: "Postmortem: webhook delivery backlog on 2026-10-07"
type: postmortem
summary: "One tenant endpoint answering slowly filled all delivery workers; webhooks for every tenant were delayed up to 25 minutes."
services: [webhooks, delivery-queue]
errorCodes: ["502"]
tags: [webhook, queue, backlog, incident]
related: [webhook-delivery-delays]
owner: platform-team
updated: 2026-10-12
---

## Impact
- Up to 25 minutes delivery delay for all tenants for 1 hour 10 minutes.

## Root cause
- One tenant endpoint took 25 s per request and returned `502`; retries held every worker slot.

## Action items
- Isolated retry pool for slow endpoints (done).
- Alert on oldest message age above 5 minutes (done).
