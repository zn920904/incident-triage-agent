# Log-MCP

MCP server that lets Claude search one tenant's application logs at a time, with PII masked before anything leaves the server. Part of the [Incident Triage Agent](../../README.md).

Reads synthetic logs from a local JSONL file (default), from Elasticsearch (`LOG_SOURCE=elk`) or from an OCI Logging mock (`LOG_SOURCE=oci`). All three implement the same `LogSource` interface, so the tools do not change with the backend. `LOG_SOURCE` sets the default; `search_logs`, `get_error_summary` and `get_tenant_risk` take an optional `source` to read another one.

## Tools and resources

| Name | Kind | What it does |
|---|---|---|
| `search_logs` | tool | One tenant's logs, newest first. Filters: service, level / minimum level, HTTP status, error code, free text, time window. Returns masked records, redaction counts, the `source` that answered and its `nativeQuery`. Optional `source`. |
| `get_error_summary` | tool | One tenant's errors in a window, grouped by service + status + error code: count, first/last seen, top routes, sample message, request IDs, and `docsQuery` for the runbook search. Optional `source`. |
| `get_tenant_risk` | tool | Every tenant in one call, ranked by error rate: record and error counts, 5xx count, top error, minutes since the latest error, and `sharedFailures` (the same failure in two or more tenants, each with at least 3 and a tenth of the largest count; fewer go in `alsoSeenIn`). `notShared` lists look-alikes that are not shared and why, such as tenants each failing against their own outside host. Counts only, no log text. `as_of` is the newest log in the source. Optional `source`. |
| `correlate_request` | tool | One request across services in one tenant: a timeline, oldest first, with each record's offset from the first, the path (e.g. `delivery-queue → webhooks`), the first failing hop and the outcome. A request ID from another tenant finds nothing, with the same answer as an unknown ID. Optional `source`. |
| `classify_failure` | tool | One tenant's error groups with a category (`upstream_unreachable`, `timeout`, `rate_limited`, `backlog`, `job_stalled`, `unknown`), the rule that matched, `likelySide` with its reason, when the failure began (over 7 days) and a `deployLead`. No log text. Optional `source`. |
| `list_deploys` | tool | Deploys in a window, newest first: service, version, previous version, status (`succeeded` or `rolled_back`), one-line summary, `minutesAgo`. Platform history, no tenant data. `service` must be one that has deploys (an enum built from the history). |
| `get_service_metrics` | tool | L7 metrics for one service over a window, as a series of steps: requests, 5xx and 4xx counts, 5xx rate and p95 latency (from a latency histogram, as Prometheus's `histogram_quantile` computes it), plus totals and the worst steps. All tenants together (counts only) or one tenant. Optional `step` and `source` (`metrics-file`, `oci-monitoring-mock`, and `prometheus` when configured); the mock returns its MQL and Prometheus its PromQL as `nativeQuery`. |
| `correlate_metrics` | tool | For one service over the last 7 days: when the current failure began (from hourly 5xx, or p95 latency when there are no 5xx), the 5xx rate and p95 before vs since, which tenants have at least 3 5xx, stack traces grouped by fingerprint with the service whose code threw and whether each is new since the failure began, the deploy lead, and a verdict: `likelySide` (`platform (deploy lead)`, `platform`, `customer`, `unknown`), a one-line finding and the reasons. Optional `tenantId` (adds that tenant's own exception messages), `to`, `logSource`, `metricSource`. |
| `logs://sources` | resource | Every configured log source (default first) with its query language, record count and time range, and every metric source; known tenants; masking rules |
| `logs://tenants/{tenantId}/recent-errors` | resource template | Error summary for the last 24 hours; listable, with tenant completion |

All six tools are marked `readOnlyHint`. Every time window is capped at 7 days by the schema (`sinceMinutes` 1–10080).

## Design choices

- **Tenant isolation in the adapter.** `LogQuery.tenantId` is required by the type, and the adapter throws if it is missing or malformed, so no tool can read across tenants by mistake. Tenant IDs must match `^tenant-[a-z0-9]+$` and be listed in `data/tenants.json`; unknown tenants are rejected.
- **Elasticsearch, read-only and tenant-scoped twice.** The adapter builds every query itself with a `tenant_id` filter first, then checks each hit's tenant again and drops any that does not match. It connects as `triage_reader`, a user that can only read the log index. A query that matches more than 10,000 records is refused with a message to narrow the window, never cut short, since a cut would make every count wrong. When Elasticsearch is down or refuses the request, the tool returns a message that names the fix (start it, check the password, run the seed script) and never includes a credential; the server still starts, so it recovers once Elasticsearch is up.
- **OCI Logging mock: the query string is what runs.** Each query is written as an LQL-style search (`search "triage/app-logs" | where data.tenant_id = 'tenant-a' and data.status = 502 | sort by datetime desc`), then parsed and run against the generated logs. Values are single-quoted with `'` doubled, so a value cannot close its quotes and add a condition; the parser also allows `or` only inside parentheses and only the six filter fields (no PII field). A query must name exactly one tenant with a plain top-level comparison, or it is refused. The time window is passed beside the query, as the OCI search API does. The string comes back as `nativeQuery` (masked like any other output) so an engineer can see exactly what ran.
- **A source per call.** `source` is an enum of the configured sources, so a call cannot name one that does not exist. Every answer and every audit line names the source that answered. `logs://sources` lists each source with its query language, record count and time range; a source that cannot answer (Elasticsearch stopped) is listed with its error instead of failing the resource.
- **Classification rules read fields before words.** `classify_failure` decides from HTTP status, error code, upstream host and latency first (`502`/`503` → upstream_unreachable, `504` → timeout, `429` → rate_limited, a success that took ≥ 60 s → backlog), and reads message words only when those say nothing (a `500` saying "timed out" → timeout). No match is `unknown`. An upstream host outside the platform, or the tenant's own rate limit, makes the likely side `customer`; a deploy of the same service in the 24 hours before the first error makes it `platform (deploy lead)`, never more. The rules are pure functions in `src/classify.ts`, tested with messages the generator never writes. The first error is looked up over 7 days, not just the window, so "the last 24 hours" still finds a deploy made two days ago when the errors began then.
- **Metrics: counts and a latency histogram, no text.** `metrics.jsonl` holds one row per 5 minutes, service and tenant: requests by status class and a latency histogram with fixed bounds (50 ms … 900 s, then +Inf). p95 is estimated from the merged histogram the way Prometheus's `histogram_quantile` does (linear inside the bucket that holds the rank), so a Prometheus backend can return the same numbers. Steps are multiples of 5 minutes, aligned to multiples of the step. Without `tenantId` a series covers all tenants together; that is counts only, like `get_tenant_risk`.
- **OCI Monitoring mock: the MQL is what runs.** Each query becomes four MQL-style strings (`HttpRequestCount[1h]{service = "payments-api", statusClass = "5xx"}.sum()`, and `HttpRequestLatency[1h]{…}.percentile(0.95)` for latency), and each string is parsed and run over the metrics file. The grammar is small: two metrics, three dimensions (`service`, `tenantId`, `statusClass`), `sum()` and `percentile(q)`, six intervals. Every dimension value must match `^[a-z0-9][a-z0-9-]*$`, checked when the string is built and again when it is parsed, so a value cannot close its quotes and add a dimension. Tests require the mock and the file to give identical series for every service, tenant scope and step.
- **Stack fingerprints.** A Java-style trace is grouped by its exception class and its top three frames in the platform's own code (`com.example.*`), without line numbers, so the same failure groups together across requests, tenants and rebuilds, and a different exception or code path gets its own group. The package of the top platform frame names the service whose code threw (`com.example.search.*` → search), so a failure in public-api that throws inside search's client points at search. A trace with library frames only decides nothing.
- **correlate_metrics: three signals, pure rules.** When the failure began comes from the metrics: the latest run of hours with any 5xx, where hours at most 12 apart belong together (latency is found separately and used only when there are no 5xx, so a slow backlog and failing requests in the same service are not merged). The first 5xx log record in that hour makes it precise. Then, in order: a stack first seen since then in the service's own code means the platform (`platform (deploy lead)` when the service was deployed in the 24 hours before); a new stack in another service's code points at that service; latency without 5xx is "slower without failing"; 5xx without a new stack, mostly against hosts outside the platform, is the customer's side; otherwise a deploy lead or `unknown`. A stack already seen before the failure began is reported as a known error, not as what changed. The rules are pure functions (`findOnset`, `verdict` in `src/correlate.ts`), tested apart from any data.
- **No tenant's text in a cross-tenant answer.** `correlate_metrics` reads each tenant's logs with its own tenant-scoped query and returns code (exception class, frames), counts and hosts. Exception messages, which can carry a tenant's data, are returned only for `tenantId`'s own records.
- **Prometheus: PromQL over backfilled samples.** With `PROMETHEUS_URL` set, `prometheus` is a metric source (`METRICS_SOURCE=prometheus` makes it the default). `scripts/seed-prometheus.mjs` writes each 5-minute bucket as one sample at its start + 1 s, as gauges of counts: `triage_http_requests{service, tenant, status_class}` and `triage_http_latency_ms{service, tenant, le}` (cumulative over `le`, every bound written). A step is `sum(sum_over_time(...[step]))` evaluated at the step's end, so counts are exact; p95 is `histogram_quantile(0.95, sum by (le) (sum_over_time(...)))`. A last step cut short by the window's end is an instant query at the end + 999 ms over just that part, so it holds the same buckets as the file. Label values must match `^[a-z0-9][a-z0-9-]*$` before a query is built. The URL must not carry credentials; only `GET /api/v1/query` and `/api/v1/query_range` are called. If Prometheus is down, the call says how to start and load it; the server and the other sources keep working.
- **PII masked with placeholders.** Emails, IPv4 and IPv6 addresses (full and compressed, such as `2001:db8::7334`), phone numbers (international `+…` and North American formats), bearer tokens, Basic credentials (`Authorization: Basic …`) and JWTs, API keys (`sk_live_…`, `api_key=…`, `password: …`) and card numbers (Luhn-checked) become `[EMAIL]`, `[IP]`, `[PHONE]`, `[TOKEN]`, `[API_KEY]`, `[CARD]` in every string field. Times, dates, version numbers and `std::` names are left alone. Each response reports how many values of each kind were replaced.
- **Search runs on masked text.** Free-text queries match the masked message, so a query cannot be used to test whether a given email or IP appears in the logs.
- **Audit log.** Every query appends one line to `data/generated/log-access-audit.jsonl`: tool, tenant, filters, window, counts. Log contents are never written there.
- **Links to the other servers.** Error codes match docs-mcp's `errorCodes`, and each summary group carries a ready-made `docsQuery` (e.g. `webhooks 502`). `tenant_id` values match the Jira labels (`tenant-a`).
- **Explained empty results.** When a window has no data, the response says whether the data is older than the window (regenerate the logs) or the filters matched nothing.

## Sample data

`npm run generate` writes about 7,100 records covering the last 7 days for tenant-a..d: normal traffic plus the incidents behind INC-4..9 (webhook 502s and login 504s for tenant-a, payments 500 for all tenants, a stalled reindex for tenant-b, CSV export 504s and rate limits for tenant-c, a delivery backlog for tenant-d). Each failing incident request also gets a debug line from the service that passed it on, with the same request ID and no HTTP status (`delivery-queue → webhooks`, `public-api → auth`, `public-api → payments-api`, `public-api → reporting`), so `correlate_request` can show a path; error counts and groups are unchanged. Messages contain fake PII (`.example` emails, documentation IP ranges, test card numbers, fake keys) on purpose. It also writes `deploys.jsonl` next to the log file (`DEPLOY_FILE` overrides the path): six deploys, including payments-api v2.3 just before the payments 500s begin, and others with no errors after them, so a deploy near an incident is a lead rather than proof. The payments 500s carry a Java-style stack trace (`ProviderTimeoutException` thrown in payments-api's provider client); the other failures are handled ones (upstream errors, timeouts, limits) and have none. It also writes `metrics.jsonl` (`METRICS_FILE` overrides the path): the same requests counted as an exporter would, per 5 minutes, service and tenant. Every record with an HTTP status is one request; debug hops and status-less warnings are not. After payments-api v2.3 the service's 5xx rate goes from 0 to about 10–20 % per 6-hour step and its p95 latency from under 0.5 s to 7–9 s; the tenant-d delivery backlog shows as a p95 of over 10 minutes with no 5xx. The output is git-ignored; regenerate it when the data is older than the window you query.

## Setup

```bash
npm install
npm run build
npm run generate  # sample logs, deploys and metrics in ../../data/generated/
npm test          # 93 tests: masking, leak scan, tenant isolation, literal text search, summary, tenant risk, deploy history, audit, HTTP transport, stdout protocol check, stdio end-to-end, Elasticsearch adapter (against test-support/fake-es.mjs, no Docker), OCI Logging mock and per-call sources, request correlation and failure classification, metrics (bucket counting, histogram quantile, steps, OCI Monitoring mock MQL and parity with the file, get_service_metrics), stack fingerprints and correlate_metrics (onset, every verdict branch, INC-5 and INC-7 end to end, file vs OCI mocks), the Prometheus source (PromQL, the same series as the file through test-support/fake-prometheus.mjs, a window ending inside a step, errors, settings)
npm run test:live # against the real Elasticsearch, after "npm run seed-elk" in the repo root (reads .env)
npm run inspect   # MCP Inspector
```

| Variable | Default | Purpose |
|---|---|---|
| `LOG_FILE` | `<repo>/data/generated/app-logs.jsonl` | JSONL log records |
| `TENANTS_FILE` | `<repo>/data/tenants.json` | Known tenants |
| `METRICS_FILE` | `metrics.jsonl` next to `LOG_FILE` | L7 metrics in 5-minute buckets, read by `get_service_metrics` (the file source and the OCI Monitoring mock) |
| `METRICS_SOURCE` | `file` | Default metric source: `file`, `oci` or `prometheus` |
| `PROMETHEUS_URL` | (none) | Adds the local Prometheus as a metric source, e.g. `http://127.0.0.1:9090`; no credentials in the URL (refused) |
| `LOG_AUDIT_FILE` | `<repo>/data/generated/log-access-audit.jsonl` | Query audit log |
| `LOG_SOURCE` | `jsonl` | Default source: `jsonl`, `elk` or `oci`. The OCI Logging mock is always added (it reads `LOG_FILE`) |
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
