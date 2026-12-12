# Log-MCP

MCP server that lets Claude search one tenant's application logs at a time, with PII masked before anything leaves the server. Part of the [Incident Triage Agent](../../README.md).

Reads synthetic logs from a local JSONL file (default) or from Elasticsearch (`LOG_SOURCE=elk`). Both implement the same `LogSource` interface, so the tools do not change with the backend. An OCI Logging mock is planned behind the same interface.

## Tools and resources

| Name | Kind | What it does |
|---|---|---|
| `search_logs` | tool | One tenant's logs, newest first. Filters: service, level / minimum level, HTTP status, error code, free text, time window. Returns masked records and redaction counts. |
| `get_error_summary` | tool | One tenant's errors in a window, grouped by service + status + error code: count, first/last seen, top routes, sample message, request IDs, and `docsQuery` for the runbook search. |
| `get_tenant_risk` | tool | Every tenant in one call, ranked by error rate: record and error counts, 5xx count, top error, minutes since the latest error, and `sharedFailures` (the same failure in two or more tenants). Counts only, no log text. `as_of` is the newest log in the source. |
| `list_deploys` | tool | Deploys in a window, newest first: service, version, previous version, status (`succeeded` or `rolled_back`), one-line summary, `minutesAgo`. Platform history, no tenant data. `service` must be one that has deploys (an enum built from the history). |
| `logs://sources` | resource | Configured source, known tenants, data time range, masking rules |
| `logs://tenants/{tenantId}/recent-errors` | resource template | Error summary for the last 24 hours; listable, with tenant completion |

All four tools are marked `readOnlyHint`. Every time window is capped at 7 days by the schema (`sinceMinutes` 1–10080).

## Design choices

- **Tenant isolation in the adapter.** `LogQuery.tenantId` is required by the type, and the adapter throws if it is missing or malformed, so no tool can read across tenants by mistake. Tenant IDs must match `^tenant-[a-z0-9]+$` and be listed in `data/tenants.json`; unknown tenants are rejected.
- **Elasticsearch, read-only and tenant-scoped twice.** The adapter builds every query itself with a `tenant_id` filter first, then checks each hit's tenant again and drops any that does not match. It connects as `triage_reader`, a user that can only read the log index. A query that matches more than 10,000 records is refused with a message to narrow the window, never cut short, since a cut would make every count wrong. When Elasticsearch is down or refuses the request, the tool returns a message that names the fix (start it, check the password, run the seed script) and never includes a credential; the server still starts, so it recovers once Elasticsearch is up.
- **PII masked with placeholders.** Emails, IPv4/IPv6 addresses, bearer tokens and JWTs, API keys (`sk_live_…`, `api_key=…`, `password: …`) and card numbers (Luhn-checked) become `[EMAIL]`, `[IP]`, `[TOKEN]`, `[API_KEY]`, `[CARD]` in every string field. Each response reports how many values of each kind were replaced.
- **Search runs on masked text.** Free-text queries match the masked message, so a query cannot be used to test whether a given email or IP appears in the logs.
- **Audit log.** Every query appends one line to `data/generated/log-access-audit.jsonl`: tool, tenant, filters, window, counts. Log contents are never written there.
- **Links to the other servers.** Error codes match docs-mcp's `errorCodes`, and each summary group carries a ready-made `docsQuery` (e.g. `webhooks 502`). `tenant_id` values match the Jira labels (`tenant-a`).
- **Explained empty results.** When a window has no data, the response says whether the data is older than the window (regenerate the logs) or the filters matched nothing.

## Sample data

`npm run generate` writes about 7,000 records covering the last 7 days for tenant-a..d: normal traffic plus the incidents behind INC-4..9 (webhook 502s and login 504s for tenant-a, payments 500 for all tenants, a stalled reindex for tenant-b, CSV export 504s and rate limits for tenant-c, a delivery backlog for tenant-d). Messages contain fake PII (`.example` emails, documentation IP ranges, test card numbers, fake keys) on purpose. It also writes `deploys.jsonl` next to the log file (`DEPLOY_FILE` overrides the path): six deploys, including payments-api v2.3 just before the payments 500s begin, and others with no errors after them, so a deploy near an incident is a lead rather than proof. The output is git-ignored; regenerate it when the data is older than the window you query.

## Setup

```bash
npm install
npm run build
npm run generate  # sample logs in ../../data/generated/
npm test          # 44 tests: masking, leak scan, tenant isolation, literal text search, summary, tenant risk, deploy history, audit, HTTP transport, stdout protocol check, stdio end-to-end, Elasticsearch adapter (against test-support/fake-es.mjs, no Docker)
npm run test:live # against the real Elasticsearch, after "npm run seed-elk" in the repo root (reads .env)
npm run inspect   # MCP Inspector
```

| Variable | Default | Purpose |
|---|---|---|
| `LOG_FILE` | `<repo>/data/generated/app-logs.jsonl` | JSONL log records |
| `TENANTS_FILE` | `<repo>/data/tenants.json` | Known tenants |
| `LOG_AUDIT_FILE` | `<repo>/data/generated/log-access-audit.jsonl` | Query audit log |
| `LOG_SOURCE` | `jsonl` | `jsonl` or `elk` |
| `ES_URL` | `http://127.0.0.1:9200` | Elasticsearch, without credentials in the URL (refused) |
| `ES_INDEX` | `app-logs` | Log index |
| `ES_USERNAME` | `triage_reader` | Read-only user created by `scripts/seed-elk.mjs` |
| `ES_PASSWORD` | (none) | Required with `LOG_SOURCE=elk`. Put it in `servers/log-mcp/.env` (see `.env.example`), never in a client config |

For Elasticsearch, start it and load the logs as described in the root README ("Elasticsearch (optional)"), then copy `.env.example` to `.env` here.

Claude Desktop (`claude_desktop_config.json`), with absolute paths. `npm run install-clients` in the repo root writes this entry for you (and for Claude Code, Cursor and VS Code); see the root README. By hand, use the full path of `node` (`which node`): a desktop app does not have your shell's `PATH`, so a bare `"node"` may not be found or may be a different version.

```json
{
  "mcpServers": {
    "log-mcp": {
      "command": "/ABS/PATH/TO/node",
      "args": ["--env-file-if-exists=/ABS/PATH/servers/log-mcp/.env", "/ABS/PATH/servers/log-mcp/dist/index.js"]
    }
  }
}
```

No secrets are needed.
