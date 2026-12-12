# Triage orchestrator

A scripted MCP host that runs the full incident triage workflow across the four servers. It plays the role Claude Desktop plays in a real session: it starts each server as a stdio child process, merges their tools, and chains the calls so that one server's output becomes the next server's input.

```
Log-MCP  get_error_summary (reporting tenant)
   │      get_error_summary (every other tenant, from logs://sources)
   ▼
classify ── single-tenant or platform, impact from the failure rate
   │
Docs-MCP search_docs (docsQuery from the summary) → get_doc
   │
Jira-MCP search_issues ── found → add_comment (new evidence)
   │                    └─ none  → get_sla_targets → create_bug (SLA priority)
   ▼
Email-MCP list_contacts → draft_email (incident-acknowledged) → discard_draft
```

The script never sends email. It prints the draft for review and discards it, because only a human may approve a send.

## Run

Jira writes take two calls, a preview and then the write with the preview's confirm token. This script runs against mock Jira only, so it confirms its own previews and says so in its output; a client used by a person must show the preview first.

The servers must be built and the log data generated first: `npm run setup` in the repo root does both.

```bash
cd orchestrator
npm install
npm run triage:single-tenant  # tenant-a webhooks 502: one tenant affected, new bug, outage
npm run triage:platform       # tenant-b payments 500: all tenants affected, comment on the existing INC-5
npm run triage:no-jira        # Jira-MCP left out: the other servers still work, no draft without a Jira key
node triage.mjs --log-source oci   # Log-MCP reads the OCI Logging mock (results show the LQL)
node triage.mjs --log-source elk   # Log-MCP reads Elasticsearch, with servers/log-mcp/.env (see the root README)
npm test                  # classification rules, --log-source, and full runs against Elasticsearch (in-memory stand-in) and the OCI mock
```

Over HTTP: start the four servers with `npm run start:http` (Jira: `start:http:mock`), each with its own key, then

```bash
LOG_MCP_API_KEY=… DOCS_MCP_API_KEY=… JIRA_MCP_API_KEY=… EMAIL_MCP_API_KEY=… npm run triage:http
```

The servers keep their state between runs, so a second run finds the bug the first one filed and comments on it instead. A wrong key for one server leaves that server out, as `--without` does.

Any tenant and service can be triaged: `node triage.mjs --tenant tenant-c --service reporting --since 4320`.

## Safety

- **Jira runs in mock mode.** No `JIRA_*` variables are passed to the child process and the `.env` file is not loaded, so a demo run never writes to Jira Cloud. The script stops if Jira reports any other mode.
- **Only Log-MCP gets log settings.** With `--log-source elk`, only `ES_URL`, `ES_INDEX`, `ES_USERNAME` and `ES_PASSWORD` are read from `servers/log-mcp/.env`, and only Log-MCP receives them; anything else in that file is ignored, and the password is never printed.
- **Scratch files.** Audit logs and the outbox go to a new temporary folder per run, not to `data/generated/`.
- **Paths do not depend on the working directory.** Each server starts in the temporary folder and finds its data from its own file location, as it must under Claude Desktop.
- **Duplicate tool names stop the run.** Hosts do not namespace tools, so two servers that expose the same tool name make routing ambiguous.

## Classification rules

`lib/classify.mjs` holds the rules, with unit tests in `test/`:

| Rule | Value |
|---|---|
| Signature | service + HTTP status + error code of the largest error group (errors before warnings) |
| Platform | the same signature in two or more tenants in the same window, each with at least 3 errors and a tenth of the reporting tenant's count, and not each against its own outside host |
| Single tenant | otherwise: likely client-side; the runbook decides. A few matching errors elsewhere are listed as `strayTenants`; tenants each failing against their own outside host as `separateCustomerEndpoints` |
| Impact | share of the service's records that fail: ≥ 50 % outage, ≥ 1 % degraded, otherwise minor; warnings with no failed request are at most degraded |
| Runbook | the best runbook or FAQ in the search results (`pickRunbook`); a postmortem only when nothing else matched |
| Priority | not decided here: `create_bug` derives it from tenant tier × impact (SLA policy) |

Claude makes these decisions itself in Claude Desktop. The script makes the expected outcome explicit, so a Desktop run can be compared against it. See [TRIAGE_PROMPT.md](TRIAGE_PROMPT.md) for the Desktop scenarios.

## What the Claude Desktop runs changed in the servers

- **Tool descriptions are written to be found.** Claude Desktop can load tools on demand: the model searches the tool list first and can only choose a tool that the search returned. The first sentence of each entry-point tool now uses the words a request is likely to contain (incident, runbook, existing bug or ticket, customer contacts).
- **The server does the date arithmetic.** `get_error_summary` returns `lastSeenMinutesAgo` for each group. In a Desktop run Claude read "errors from 00:49 to 17:13" as ongoing at 00:48 the next day; the age field and a line in the description stop a stale failure from being reported as current.
- **Fixed template text matches the evidence.** `client-action-required` now says "Our checks point to your configuration" instead of stating the cause as fact: logs show the endpoint returning 502, not what happens on the customer's side.
- **Customer summaries stay customer-facing.** The scripted host names what the customer uses ("Payment requests", "Webhook deliveries") instead of internal service names, and gives the observed window in the past tense.
- **Mock Jira says that it forgets.** `create_bug` in mock mode returns a `persistence` note, because mock issues are held in memory and disappear when the server restarts, while emails and other records may still cite the key.
