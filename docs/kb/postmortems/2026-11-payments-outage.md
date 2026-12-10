---
title: "Postmortem: payments outage on 2026-11-18"
type: postmortem
summary: "A deploy of payments-api with a connection pool regression caused 5% of payments to fail for 42 minutes; fixed by rollback."
services: [payments-api]
errorCodes: ["500"]
tags: [payments, deploy, rollback, incident]
related: [payments-api-5xx]
owner: payments-team
updated: 2026-11-22
---

## Impact
- 42 minutes, around 5% of `POST /payments` failed with `500`; 3 enterprise tenants affected.

## Timeline
- 14:02 deploy of `payments-api` v2.3
- 14:09 error rate alert
- 14:31 incident declared, rollback started
- 14:44 error rate back to baseline

## Root cause
- v2.3 reduced the database connection pool from 50 to 10.

## Action items
- Add a canary step to the payments deploy.
- Alert on connection pool saturation.
