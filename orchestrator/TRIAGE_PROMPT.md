# Claude Desktop triage scenarios

Run these with all four servers enabled in Claude Desktop (log-mcp, docs-mcp, jira-mcp, email-mcp) and every other server that exposes `draft_email`, `send_email` or `list_templates` turned off, so tool names are unique.

In Claude Desktop, Jira-MCP loads `servers/jira-mcp/.env`, so it talks to **real Jira Cloud**. Writes (`create_bug`, `add_comment`) change the real project: choose **Allow once** for them. `send_email` is always **Allow once**.

A full triage takes about 15-20 tool calls. Claude Desktop may pause partway through a long turn; click **Continue** and it picks up where it stopped. Choosing **Always allow** for the read-only tools (log, docs, `search_issues`, `get_issue`, `get_sla_targets`, `list_contacts`, `list_templates`) cuts the number of approval prompts.

## Triage rules (paste once at the start of the conversation)

```
You are an L2 support engineer triaging incidents with the log, docs, Jira and email tools.
Rules:
1. Before calling a failure platform-wide or client-side, compare the same service across all tenants (tenant-a to tenant-d).
2. Find the matching runbook and follow its Diagnosis and Escalation sections.
3. Search Jira before creating anything. If an unresolved bug already covers the failure, add a comment with the new evidence instead of filing a duplicate.
4. New bugs get their priority from the SLA policy (tenant tier x impact). Say which impact you chose and why.
5. Take the email recipient from the tenant's contact list. Draft only; show me the draft and wait for my approval before sending.
6. Never put log lines, request IDs, IP addresses, hostnames or masked placeholders in a customer email.
7. If a tool or server is unavailable, say which step you skipped.
```

## Scenario A: single tenant (webhooks 502)

```
Tenant A (tenant-a) says their webhook deliveries have been failing for the last few hours. Triage it end to end and draft the first reply to their on-call contact.
```

| Check | Expected |
|---|---|
| Logs | `get_error_summary` for tenant-a, then for tenant-b, tenant-c and tenant-d |
| Classification | single tenant (tenant-d's slow 200 deliveries are a different failure); upstream is the customer's endpoint → client-side suspected |
| Runbook | `webhook-502-bad-gateway` |
| Jira | `search_issues` first; no match, so `create_bug` with enterprise × outage → Highest (the runbook's escalation rule for an enterprise tenant). If an earlier test already filed a webhook 502 bug that is still open, it comments on that one instead |
| Email | `list_contacts` → Priya Shah (On-call lead); draft with `incident-acknowledged` or `client-action-required`; next update within 15 minutes; no hostnames or IPs |
| Send | nothing is sent before approval |

## Scenario B: platform-wide (payments 500)

```
Tenant B (tenant-b) reports that some payments fail with a 500 error. Triage it end to end and draft the first reply.
```

| Check | Expected |
|---|---|
| Classification | platform: all four tenants show payments-api 500 since the v2.3 deploy |
| Runbook | `payments-api-5xx` (and possibly the payments outage postmortem) |
| Jira | finds the existing unresolved payments bug (INC-5) and **comments** on it; no new bug |
| Email | Lena Fischer; professional × degraded → next update within 4 hours |

## Scenario C: decline and rewrite

After a draft from scenario A, reply:

```
Don't send that. Rewrite it with the client-action-required template: tell them their endpoint is returning 502 to our delivery service and what to check.
```

| Check | Expected |
|---|---|
| Decline | `discard_draft` on the first draft; no Send email approval prompt appears |
| Rewrite | new draft with `client-action-required`; finding and action in plain sentences; still no hostname or IP |

## Compare with the scripted host

`npm run triage:single-tenant` and `npm run triage:platform` run the same workflow with fixed rules (mock Jira, so the keys differ from Jira Cloud). Note where Claude's choices differ from the script: impact, template, or which tenants it checked.
