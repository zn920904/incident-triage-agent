---
title: "Webhook deliveries delayed"
type: runbook
summary: "Webhooks arrive minutes late but are not lost; usually a backlog in the delivery queue or retry backoff on a slow endpoint."
services: [webhooks, delivery-queue]
errorCodes: []
tags: [webhook, latency, queue, backlog, incident]
related: [2026-10-webhook-backlog, webhook-502-bad-gateway]
owner: platform-team
updated: 2026-11-02
---

## Symptoms
- Customers report webhooks arriving 5 to 15 minutes after the event.
- `delivery_queue_depth` is above 10,000 or the oldest message is older than 5 minutes.

## Diagnosis
1. Check queue depth and consumer lag on the delivery dashboard.
2. Check whether one slow tenant endpoint holds worker slots (long response times, many retries).
3. Compare consumer count with the autoscaling target.

## Mitigation
- Scale delivery workers.
- Move the slow tenant to the isolated retry pool so it does not block others.

## Escalation
- Delays above 15 minutes for an enterprise tenant: impact `degraded`, open a Bug and page on-call.
