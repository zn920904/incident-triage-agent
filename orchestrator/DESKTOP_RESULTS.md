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
| 3 | tenant-c: ERR-429, what is our limit? | `search_docs` / `get_doc` → `get_error_summary` → `list_templates` | Answered from the `api-rate-limits-err-429` FAQ (600 requests per minute per key, `Retry-After`, exponential backoff with jitter), confirmed by 8 ERR-429 records that had stopped. No Jira write. Skipped the tenant comparison and said why. Did not draft: every template needed a Jira key and none fitted a how-to answer (fixed below). |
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
3. **Contract mention handled softly.** In scenario 5 the agent recorded the contract statement and flagged escalation, but wrote "if Marcus raises contract questions, hand off" although he already had, instead of a separate handoff note. Fixed below.
4. **Queue noise.** `get_queue_health` counted the project's three sample tasks (no priority), so the oldest open issue was "Task 1". Fixed below.
5. **Draft details.** Greetings use the contact's full name ("Hi Priya Shah"), and one summary repeated the template's next-update sentence. Fixed below.

## Changes made after the first run

The four proposals from the first run were applied, then scenarios 3, 4 and 5 were run again in new chats.

| Change | Where | Rerun result |
|---|---|---|
| Contract, renewal, credit or refund mentions get a separate **Handoff for the engineer** section | Instructions (Recording) | Scenario 5: a separate section with who said it (name, role, tenant, tier), the quoted words, INC-7 and "no commitment made". |
| `get_queue_health` counts Bugs by default; `issueType` changes the type, `"all"` counts everything | jira-mcp | Scenario 4: `issueType: "Bug"`, 6 open bugs, no unprioritised sample tasks; the oldest open issue is INC-4 instead of "Task 1". |
| `question-answered` template without `jiraKey`; incident templates unchanged | email-mcp | Scenario 3: drafted to the tenant's admin as `Re: API rate limits`, sent after approval (MSG-08E10BBE); the outbox record has no `jiraKey` and no Jira issue was filed. Recipient allowlist, PII checks, expiry, duplicate warnings and rate limits apply to it (3 new tests). |
| Greeting uses the contact's first name; `summary` and `update` descriptions say not to repeat the next-update time | email-mcp | "Hi Tom," and "Hi Marcus,"; neither body repeated the next-update sentence. |

Tests after the changes: log-mcp 31, docs-mcp 22, jira-mcp 24, email-mcp 26, orchestrator 6.

**Observed during the rerun**

- **Changed tools need approval again.** After `get_queue_health` gained a parameter, Claude Desktop reset its "always allow" permission to "needs approval". A changed tool definition is treated as a new tool, which is the safe default.
- **Paused turn, no duplicate write.** Scenario 5 stopped at a usage limit right after `add_comment`. Continuing the same turn picked up at the drafting step; INC-7 received one comment, not two. The comment noted that the CTO's message repeated one already recorded on the issue.
- **One unconfirmed action in a draft.** The scenario 5 update said "we are verifying that now". The agent flagged that this is only true if someone checks the delivery queue, but the sentence should not have been in the draft. It is the same kind of problem as recording an action before it happens.
