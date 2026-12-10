---
title: "Webhook signature mismatch"
type: runbook
summary: "Customers reject our webhooks with 401 because the HMAC signature does not verify, usually after a secret rotation."
services: [webhooks]
errorCodes: ["401", ERR_SIGNATURE_MISMATCH]
tags: [webhook, hmac, secret, troubleshooting]
related: [webhook-502-bad-gateway]
owner: platform-team
updated: 2026-07-19
---

## Symptoms
- Customer endpoint answers `401` and their logs say the `X-TechFlow-Signature` header is invalid.

## Diagnosis
1. Check whether the tenant rotated the webhook secret in the last 24 hours.
2. Confirm the customer verifies the raw request body, not a re-serialized JSON body.

## Mitigation
- Re-share the current secret through the dashboard; both old and new secrets stay valid for 24 hours after rotation.
- Send the customer the verification example from the API docs.
