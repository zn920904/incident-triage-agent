---
title: "Expired or soon-to-expire certificates"
type: runbook
summary: "How to detect and fix expired TLS certificates on customer endpoints and on our own edge."
services: [webhooks, edge-gateway]
errorCodes: [ERR_CERT_EXPIRED]
tags: [tls, certificate, expiry]
related: [tls-handshake-failures]
owner: security-team
updated: 2026-08-30
---

## Symptoms
- `ERR_CERT_EXPIRED` in the delivery log, or browser warnings on our own domains.

## Diagnosis
1. `openssl s_client -connect <host>:443 | openssl x509 -noout -dates` shows `notAfter`.
2. For our own domains, check the certificate monitor; it alerts 21 days before expiry.

## Mitigation
- Customer endpoint: send the customer the expiry date and ask them to renew.
- Our edge: renew through the certificate manager and redeploy `edge-gateway`.
