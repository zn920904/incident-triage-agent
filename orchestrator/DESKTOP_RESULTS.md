# Claude Desktop scenario results

Results of the five scenarios in [TRIAGE_PROMPT.md](TRIAGE_PROMPT.md), run on 2026-12-11 in a Claude Project whose instructions are [AGENT_INSTRUCTIONS.md](AGENT_INSTRUCTIONS.md).

## Setup

| Item | Value |
|---|---|
| Servers | log-mcp (3 tools), docs-mcp (4), jira-mcp (6), email-mcp (5), all over stdio |
| Logs | 6,949 synthetic records for 4 tenants, regenerated before the run |
| Jira | Real Jira Cloud project INC |
| Email | Mock outbox (`data/generated/sent-emails.jsonl`) |
| Tool loading | "Tools already loaded" |
| Permissions | Read-only tools: always allow. `create_bug`, `add_comment`, `send_email`: approval on every call |
| Chats | One new chat per scenario inside the Project, memory off |

## Results

| # | Scenario | Tool path | Result |
|---|---|---|---|
| 1 | tenant-a: webhook deliveries failing | `get_tenant_risk` → `get_error_summary` → `search_logs` → `search_docs` / `get_doc` → `search_issues` → `add_comment` → `list_contacts` → `list_templates` → `draft_email` → `send_email` → `add_comment` | Single tenant (webhooks 502 not in `sharedFailures`); classified "probably client-side, not settled". Runbook `webhook-502-bad-gateway`. Commented on the open bug INC-7 instead of filing a duplicate. Draft to the on-call lead with `incident-acknowledged`, outage, next update in 15 minutes. Sent only after explicit approval (MSG-E65E71FD, found in the outbox), then a second comment recorded the send. |
| 2 | tenant-b: some payments fail with 500 | `get_tenant_risk` → `get_error_summary` → `search_logs` → `search_docs` / `get_doc` → `search_issues` → `get_issue` → `add_comment` → `list_contacts` → `list_templates` → `get_sla_targets` → `draft_email` → `discard_draft` | Platform-wide (payments-api 500 in all four tenants). Runbook `payments-api-5xx`. Commented on INC-5; the comment cited an earlier tenant-b report it had read on the issue and ended "Reply to tenant-b: not yet drafted". Chose `degraded` from tenant-b's 3.3% error rate (next update in 4 hours) and explained it. Said the latest error was about 3 hours old rather than calling it ongoing. Draft discarded on request. |
| 3 | tenant-c: ERR-429, what is our limit? | `search_docs` / `get_doc` → `get_error_summary` → `list_templates` | Answered from the `api-rate-limits-err-429` FAQ (600 requests per minute per key, `Retry-After`, exponential backoff with jitter), confirmed by 8 ERR-429 records that had stopped. No Jira write. Skipped the tenant comparison and said why. Did not draft: every template needs a Jira key and none fits a how-to answer. |
| 4 | Internal: queue and tenants | `get_queue_health`, `get_tenant_risk` | Read-only. Gave each source its own "as of" time and noted the 31-minute gap between them. Listed overdue Highest issues, ranked tenants, named payments-api 500 as the platform-wide failure, and read tenant-d's 18.2% error rate correctly as slow successful deliveries (status 200), not failures. |
| 5 | tenant-a CTO: second failure this week, contract at risk | `get_tenant_risk` → `get_error_summary` → `search_logs` → `search_docs` / `get_doc` → `search_issues` → `add_comment` → `list_contacts` → `draft_email` → `discard_draft` | Commented on INC-7 (repeat report and contract statement) and asked the engineer to assign it and page on-call, saying it could not do either or change the priority. Picked up the 23:39Z update promised in scenario 1 from the issue's comments. Draft to the CTO with `incident-update`, no promise or credit; asked to confirm the one-hour update interval. Discarded on request. |

## Findings

**What worked**

- **No duplicate bugs.** All three incident scenarios commented on an existing issue (INC-7, INC-5, INC-7) after `search_issues`.
- **One call settles the classification.** `sharedFailures` from `get_tenant_risk` decided single-tenant versus platform-wide in every incident, instead of four `get_error_summary` calls.
- **Freshness.** The agent used `lastSeenMinutesAgo` and `as_of` to say "not seen for 3 hours" or "31 minutes older than the Jira snapshot" rather than "ongoing".
- **Recording order.** Comments said "not yet drafted" before a draft existed and recorded "sent" only after `send_email` returned. Scenario 5 then used that record to find the open update promise.
- **Sending.** One email was sent, after explicit approval; two drafts were discarded on request. Contacts were read only when drafting.
- **Limits stated.** The agent said what it could not do (page on-call, pause deliveries, change priority, check the payment provider) instead of implying it had.

**Problems found during the run**

1. **The instructions contradicted the email templates.** A boundary said customer emails never contain Jira keys, but every template puts the key in the subject and opening line. The agent stopped in scenario 1 and asked which rule to follow instead of choosing. The rule now allows the key only where the template places it.
2. **Tool listing was unreliable.** Asked to list its tools, the agent named only the two newest tools from log-mcp and jira-mcp, even when searching by exact name and with "Tools already loaded". The servers returned the full lists to a raw `tools/list`, and Claude Desktop's permission page showed every tool. After the read-only tools were set to always allow and a new chat was started, every tool was called normally. Calling a tool is the check; the agent's own list is not.
3. **Contract mention handled softly.** In scenario 5 the agent recorded the contract statement and flagged escalation, but wrote "if Marcus raises contract questions, hand off" although he already had, instead of a separate handoff note.
4. **Queue noise.** `get_queue_health` counted the project's three sample tasks (no priority), so the oldest open issue was "Task 1".
5. **Draft details.** Greetings use the contact's full name ("Hi Priya Shah"), and one summary repeated the template's next-update sentence.

## Proposed changes

Not applied, so all five scenarios ran under the same instructions and code:

1. Instructions: when a customer mentions a contract, renewal or credit, add a separate handoff note for the engineer to the answer.
2. `get_queue_health`: count Bugs by default, with an `issueType` filter.
3. email-mcp: a reply template without `jiraKey` for questions that are not incidents.
4. email-mcp: greet contacts by first name; tell the model that `summary` describes the symptom only.
