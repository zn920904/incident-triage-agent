---
title: "TLS handshake failures on outbound webhooks"
type: runbook
summary: "Webhook deliveries fail before any HTTP status is returned because the TLS handshake with the customer endpoint fails."
services: [webhooks]
errorCodes: [ERR_TLS_HANDSHAKE, ERR_SSL_PROTOCOL]
tags: [tls, ssl, certificate, webhook, troubleshooting]
related: [certificate-expiry, webhook-502-bad-gateway]
owner: platform-team
updated: 2026-09-14
---

## Symptoms
- Delivery log shows `ERR_TLS_HANDSHAKE` or `ERR_SSL_PROTOCOL` with no HTTP status code.

## Diagnosis
1. Run `openssl s_client -connect <host>:443 -servername <host>` against the customer endpoint.
2. Check the protocol: we require TLS 1.2 or newer.
3. Check the certificate chain: a missing intermediate certificate is the most common cause.

## Mitigation
- Ask the customer to serve the full chain and enable TLS 1.2+.
- If the certificate has expired, follow the certificate expiry runbook.

## Escalation
- This is almost always a client-side error; escalate only if many tenants fail at once.
