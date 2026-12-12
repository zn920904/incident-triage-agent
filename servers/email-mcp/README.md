# Email-MCP

MCP server that drafts customer emails (incident updates and answers to questions) from fixed templates and sends them only after a human approves the draft. Part of the [Incident Triage Agent](../../README.md).

Delivery is simulated: sent emails are appended to `data/generated/sent-emails.jsonl`. Nothing leaves the machine.

## Tools and resources

| Name | Kind | What it does |
|---|---|---|
| `list_contacts` | tool | Allowed recipients of one tenant (name, email, role) and its support tier |
| `list_templates` | tool | Templates, when to use each, typed variables, and the values the server derives |
| `draft_email` | tool | Validates the recipient and variables, renders the email, keeps it as a draft for 10 minutes. Sends nothing. |
| `send_email` | tool | Sends a draft when `confirmSend` is `true`. Each draft can be sent once. `false` sends nothing and points to `discard_draft`. |
| `discard_draft` | tool | Drops a draft the user declined. Nothing is sent; calling it twice is harmless. |
| `email://templates` | resource | Same template listing as `list_templates` |

`list_contacts` and `list_templates` are `readOnlyHint`. `send_email` is `destructiveHint` and `openWorldHint`, so MCP clients ask for confirmation before running it. `discard_draft` is non-destructive and idempotent: cancelling is its own tool, so a user who says "don't send" is never shown a "Send email" approval prompt.

## Templates

| ID | Use when | Typed variables | Derived by the server |
|---|---|---|---|
| `incident-acknowledged` | First reply after triage starts | `jiraKey`, `summary`, `impact` (outage / degraded / minor) | impact label; next-update promise from tier × impact |
| `incident-update` | Progress update | `jiraKey`, `status` (investigating / identified / monitoring), `update`, `nextUpdateHours` (integer 1–72) | status label; "1 hour" / "N hours" |
| `incident-resolved` | Fix confirmed | `jiraKey`, `resolvedDate` (YYYY-MM-DD, not in the future), `rootCause`, `prevention` | formatted date |
| `client-action-required` | Failure classified as client-side | `jiraKey`, `finding`, `action` | none |
| `question-answered` | A question that is not an incident (limits, how-to, configuration); no Jira issue needed | `topic`, `answer` | none |

Every template also gets `contactName`, the recipient's first name from the contact list.

## Design choices

- **Typed template variables.** Each variable is an issue key, bounded text, an enum, an integer with a range, or a full date. `"4 hours"` for `nextUpdateHours` or `"March 15"` for a date is rejected with a message that says what to send instead. Unknown variable names are rejected too, which catches typos. All problems in a draft are reported together.
- **SLA promise derived, not typed.** The acknowledgement's "next update within ..." comes from the tenant's tier and the impact, using the first-response targets of the Jira SLA policy (enterprise outage: 15 minutes). The model cannot promise a different time.
- **No PII in customer email.** Every text value runs through the same masking rules as Log-MCP (one source, `shared/pii.ts`). A value that contains an email address, IP, phone number, token, API key or card number is rejected, and so is a masked placeholder such as `[IP]` copied from log output (the message names the placeholder). Error messages never repeat a rejected PII value.
- **Recipient allowlist per tenant.** `data/contacts.json` lists who may receive email for each tenant, and `list_contacts` exposes it so the model looks up an address instead of guessing one. A tenant-a incident cannot be sent to a tenant-b contact. The greeting uses the contact's first name from the list; a supplied `contactName` is rejected, so names cannot be misspelled.
- **Draft, then confirm.** Drafts expire after 10 minutes and are single use. The draft response tells the model to show the draft and wait for explicit approval. Two layers guard each send: the model waits for the user's reply, and the client asks for approval of the destructive `send_email` call.
- **Rate limits from the outbox.** 3 emails per recipient and 10 per tenant per hour, counted from the outbox file, so the limits hold across restarts and processes. A rate-limited draft is kept until it expires.
- **Duplicate warning.** Drafting the same template for the same incident and recipient within 24 hours (for updates: the same status) returns a warning that names the earlier message.
- **Audit log.** Drafts, sends, discards and rejections are appended to `data/generated/email-audit.jsonl` with the tenant, template, Jira key and recipient domain. Recipient addresses and email bodies are not written there, and rejection reasons are masked.

## Setup

```bash
npm install
npm run build
npm test          # 27 tests: derived SLA text and contact name, typed variables, PII guard, recipient allowlist and lookup, single use and expiry, duplicates, rate limits, audit, HTTP transport, stdout protocol check, stdio end-to-end
npm run inspect   # MCP Inspector
```

| Variable | Default | Purpose |
|---|---|---|
| `TENANTS_FILE` | `<repo>/data/tenants.json` | Tenants and support tiers |
| `CONTACTS_FILE` | `<repo>/data/contacts.json` | Allowed recipients per tenant (synthetic) |
| `OUTBOX_FILE` | `<repo>/data/generated/sent-emails.jsonl` | Mock delivery |
| `EMAIL_AUDIT_FILE` | `<repo>/data/generated/email-audit.jsonl` | Audit log |

Claude Desktop (`claude_desktop_config.json`), with absolute paths. `npm run install-clients` in the repo root writes this entry for you (and for Claude Code, Cursor and VS Code); see the root README. By hand, use the full path of `node` (`which node`): a desktop app does not have your shell's `PATH`, so a bare `"node"` may not be found or may be a different version.

```json
{
  "mcpServers": {
    "email-mcp": {
      "command": "/ABS/PATH/TO/node",
      "args": ["/ABS/PATH/servers/email-mcp/dist/index.js"]
    }
  }
}
```

No secrets are needed.
