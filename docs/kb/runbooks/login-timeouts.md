---
title: "Login timeouts for a tenant"
type: runbook
summary: "Users of one tenant see timeouts on the sign-in page; check the identity provider for SSO tenants and the session store for others."
services: [auth]
errorCodes: ["504"]
tags: [login, auth, sso, session, incident, troubleshooting]
related: []
owner: identity-team
updated: 2026-09-30
---

## Symptoms
- Sign-in hangs and ends with a timeout for users of one tenant.

## Diagnosis
1. If the tenant uses SSO, check the identity provider (SAML) response times.
2. Otherwise check latency of the session store.
3. Look for `auth_callback_timeout` in the auth service logs.

## Mitigation
- SSO tenant: ask the tenant admin to check their identity provider; offer a temporary password login for admins.
- Session store slow: fail over to the replica.
