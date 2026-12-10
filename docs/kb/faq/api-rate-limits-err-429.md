---
title: "API rate limits and ERR-429"
type: faq
summary: "Each API key may send 600 requests per minute; above that the API returns 429 with ERR-429 and a Retry-After header."
services: [public-api]
errorCodes: ["429", ERR-429]
tags: [rate-limit, api, api-key, authentication]
related: [gateway-503-504-timeouts]
owner: platform-team
updated: 2026-06-01
---

## What is the limit?
- 600 requests per minute per API key, bursts up to 100 per second.

## What happens above the limit?
- `429 Too Many Requests` with body code `ERR-429` and a `Retry-After` header in seconds.

## How should clients react?
- Wait for `Retry-After`, then retry with exponential backoff and jitter.
- Use one API key per integration so limits are not shared; keys are sent in the Authorization header.
