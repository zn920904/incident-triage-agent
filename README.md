# Incident Triage Agent

[![CI](https://github.com/zn920904/incident-triage-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/zn920904/incident-triage-agent/actions/workflows/ci.yml)

An AI-powered B2B technical support and incident triage agent built on the **Model Context Protocol (MCP)**. Claude uses four MCP servers to investigate API and webhook failures, such as webhook `502 Bad Gateway`, gateway timeouts and payment-provider timeouts. The agent:

- searches logs in Elasticsearch or an OCI Logging mock, and follows one request across services
- decides whether a failure is more likely **customer-side** or a **platform regression**, and shows the evidence
- finds the matching runbook
- files or updates an SLA-prioritized Jira bug, only after a person approves the preview
- drafts a customer reply that is only sent after a person approves it

All tenants, logs and contacts are synthetic; Jira is a real Jira Cloud project (or an in-memory mock for the demo).

![52-second demo: single-tenant and platform-wide triage, then tests and the benchmark](https://github.com/user-attachments/assets/a3a3334c-ce57-4c29-b6ba-170df2b4f595)

*52-second demo: a single-tenant webhook outage triaged as likely customer-side, a platform-wide payments incident that comments on the existing bug, then the test suite and the 40-incident benchmark. Bugs and replies are previewed first; nothing is sent.*

---

## Why

L1/L2 support engineers spend most of an incident switching between log search, the bug tracker, internal runbooks and email. This project puts those systems behind MCP so one conversation can carry an incident from "customer says webhooks are failing" to "bug filed, customer reply drafted".

---

## Quick start

Node 22+ and npm. No Docker, no Jira account: the demo runs Jira in mock mode and reads the generated log file.

```bash
npm run setup   # install and build the four servers and the orchestrator, generate 7 days of sample logs
npm run demo    # triage tenant-a's webhook 502s: logs → runbook → Jira bug (mock) → customer draft
```

`npm run demo` starts the four servers over stdio, as Claude Desktop would, and prints every tool call. It ends like this:

```
Classification: {"scope":"single-tenant","tier":"enterprise","signature":{"service":"webhooks","status":502,...},"impact":"outage",...}
  Only tenant-a shows these errors: likely client-side or tenant configuration. Confirm with the runbook before blaming the customer.
[5] docs-mcp / search_docs  {"query":"webhooks 502","limit":3}
...
[9] jira-mcp / create_bug  ...  -> This bug has NOT been created. Preview: ... priority: Highest (sla-policy (enterprise × outage)) ...
[10] jira-mcp / create_bug  ... -> { "mode": "mock", "created": { "key": "INC-7", ... "priority": "Highest" ... } }
--- Draft for human review ---
To: Priya Shah <oncall@tenant-a.example>
Subject: [INC-7] We are investigating your reported issue
...
Done in 13 tool calls. Jira key: INC-7. Nothing was sent.
```

| Command | What it does |
|---|---|
| `npm run demo:platform` | A platform-wide incident: payments-api 500 in every tenant; comments on the existing payments bug instead of filing a new one |
| `npm run demo:oci` | The same triage reading the OCI Logging mock; each log result shows the LQL that ran |
| `npm run demo:elk` | The same triage reading Elasticsearch; needs Docker and the one-time setup in [Elasticsearch (optional)](#elasticsearch-optional) |
| `npm run test:all` | Every test suite: 228 tests, about 25 s |
| `npm run eval` | The benchmark: 40 incidents (30 main, 9 holdout, 1 regression), scored against expected answers ([results](eval/RESULTS.md)); add `-- --check` to fail on any regression, as CI does |
| `npm run install-clients` | Add the four servers to Claude Desktop, Claude Code, Cursor and VS Code (dry run first; see [Installing into MCP clients](#installing-into-mcp-clients)) |

Elasticsearch, real Jira Cloud and the Claude Desktop agent are optional: see [Setup](#setup).

---

## Architecture

```mermaid
flowchart TB
    Eng["Support engineer"] --> Host["MCP Host: Claude Desktop / custom client"]
    Host <-->|"MCP: stdio or Streamable HTTP"| Log["Log-MCP"]
    Host <-->|MCP| Jira["Jira-MCP"]
    Host <-->|MCP| Docs["Docs-MCP"]
    Host <-->|MCP| Email["Email-MCP"]

    Log --> MRouter{"Metric sources"}
    MRouter --> Prom[("Prometheus<br/>local Docker, PromQL")]
    MRouter --> OCIM[("OCI Monitoring (MQL)<br/>mock adapter")]
    MRouter --> MFile[("metrics file<br/>local default")]
    Log --> Router{"Source router"}
    Router --> ELK[("Elasticsearch<br/>local Docker")]
    Router --> OCI[("OCI Logging (LQL)<br/>mock adapter")]
    Router --> File[("JSONL file<br/>local default")]
    Jira --> JiraCloud[("Jira Cloud<br/>free plan, REST API")]
    Docs --> Runbooks[("Runbooks<br/>Markdown")]
    Email --> Outbox[("Mock outbox<br/>sent-emails.jsonl")]
```

### Triage workflow

1. **Scope**: identify the tenant, the service and the symptom.
2. **Compare tenants**: `get_tenant_risk` ranks every tenant and lists failures shared by two or more of them, ignoring a few stray errors and tenants that each fail against their own endpoint (Log-MCP).
3. **Read the errors**: `get_error_summary` groups the tenant's errors; `correlate_request` follows one request across services to its first failing hop.
4. **Classify**: `correlate_metrics` lines up when the failure began (metrics), new stack traces and deploys for the service; `classify_failure` gives each failure a category, the rule that matched, the more likely side (customer, or platform with a deploy lead) and when it really began. A failure shared by other tenants points to the platform.
5. **Runbook**: search the runbooks with the error signature and read the best runbook or FAQ; a postmortem is background only (Docs-MCP).
6. **Jira**: comment on an open issue that covers the failure, or file a bug whose priority comes from the SLA policy; each write is previewed first and made only after approval (Jira-MCP).
7. **Reply**: draft the customer email from a template; it is sent only after a person approves it (Email-MCP).

The [triage orchestrator](orchestrator/README.md) is a scripted host that runs the core of this workflow against all four servers with fixed rules (`npm run demo`, `npm run demo:platform`); it classifies with its own rules in `lib/classify.mjs` and does not call `correlate_request`, `classify_failure` or `correlate_metrics`. In Claude Desktop, a Claude Project runs the same workflow with [AGENT_INSTRUCTIONS.md](orchestrator/AGENT_INSTRUCTIONS.md) as its instructions; [TRIAGE_PROMPT.md](orchestrator/TRIAGE_PROMPT.md) has eight scenarios to run against it.

---

## MCP servers

**25 tools, 7 resources**, all built.

| Server | Tools | Resources |
|---|---|---|
| **Log-MCP** (logs: JSONL, Elasticsearch, OCI Logging mock; metrics: file, OCI Monitoring mock ✅) | `search_logs`, `get_error_summary`, `get_tenant_risk`, `list_deploys`, `correlate_request`, `classify_failure`, `get_service_metrics`, `correlate_metrics` ✅ | `logs://tenants/{tenantId}/recent-errors`, `logs://sources` |
| **Jira-MCP** ✅ | `search_issues`, `get_issue`, `get_sla_targets`, `get_queue_health`, `create_bug`, `add_comment` | `jira://issues/{key}`, `jira://sla-policy` |
| **Docs-MCP** ✅ | `search_docs`, `get_doc`, `list_docs`, `suggest_related_docs`, `read_learnings`, `write_learnings` | `docs://index`, `docs://{slug}` |
| **Email-MCP** ✅ | `list_contacts`, `list_templates`, `draft_email`, `send_email`, `discard_draft` | `email://templates` |

### Key design points

- **Dual-source log routing**: one query interface with two backends, Elasticsearch and OCI Logging (a mock that runs LQL-style queries), plus the JSONL file for local work. `LOG_SOURCE` sets the default; any call can name another with `source`. Each answer says which source answered and shows the query in that backend's own language (`nativeQuery`: LQL or Elasticsearch query DSL).
- **L7 metrics**: `get_service_metrics` gives request rate, 5xx and 4xx counts and p95 latency per service (all tenants or one), from a metrics file, a local Prometheus (PromQL) or an OCI Monitoring mock that runs MQL-style queries. p95 comes from a latency histogram, computed as Prometheus's `histogram_quantile` does (tests require Prometheus and the file to give identical series), so a failure's start and size can be read next to the logs and the deploy history.
- **Metrics × stack traces × deploys**: `correlate_metrics` finds when a service's failure began from its hourly 5xx (or p95 latency), groups stack traces by fingerprint (exception + top frames of the platform's code, no line numbers) and names the service whose code threw, then checks the deploy history. A new exception in the service's own code after its deploy is a platform regression; failures against an outside host with no stack are the customer's side. Each verdict lists its reasons, and a deploy is always called a lead, not proof.
- **Tenant isolation**: every log query must include a `tenant_id`, and adapters enforce the filter, so one tenant's logs never leak into another's results.
- **PII masking**: emails, IPv4/IPv6 addresses, phone numbers, bearer and Basic credentials, API keys and card numbers are replaced with placeholders before log text reaches the model. Email-MCP uses the same rules (one source, `shared/pii.ts`) to block them from customer emails.
- **Explainable classification**: `classify_failure` names a failure category and the rule that matched, reading HTTP status, error code, upstream host and latency before any message words, and says `unknown` rather than guess. When a failure began is looked up over the full 7 days, so a short window cannot hide a deploy made before it; a deploy shortly before the first error is reported as a lead, not proof.
- **SLA-based triage**: bug priority comes from tenant tier × impact (see `jira://sla-policy`).
- **Reviewed learnings**: an assistant can leave a short note per service for the next triage, but notes are cleaned (no links, mentions, secrets or personal data), stored unreviewed, and shown to a model only after a named person reviews them with a CLI. A note can carry text an attacker put in a log line, so the model cannot approve its own notes.
- **Confirm-before-write Jira**: `create_bug` and `add_comment` first return a preview and write nothing; the write needs the person's yes through the client (MCP elicitation) or a confirm token bound by HMAC to the exact arguments, valid 5 minutes, per server process.
- **Runbook search with BM25F**: field-weighted ranking with IDF over runbooks, postmortems and FAQs; error codes such as `ERR-429` are indexed as whole tokens.
- **Human-in-the-loop email**: draft → confirm → send, template-only, with typed variables, a per-tenant recipient allowlist, a PII guard on every value, and rate limiting to prevent unintended replies or escalations.
- **Production hardening**: Streamable HTTP transport, named API keys, Zod input validation, per-tool rate limits, response caching, structured logs without PII, dependency health checks and tests (see [Operations](#operations)).

---

## Data

| Source | Real or simulated | Notes |
|---|---|---|
| Application logs | **Synthetic JSONL** (`data/generated/`, `npm run generate`) | ~7,100 records over 7 days for 4 tenants, mirroring INC-4..9, with fake PII to exercise masking. The payments 500s carry Java-style stack traces. Each failing incident request also has an upstream hop with the same request ID, so it can be followed across services |
| Elasticsearch | **Real** (local Docker, `docker-compose.yml`) | The same synthetic logs, loaded by `npm run seed-elk`; `LOG_SOURCE=elk` switches Log-MCP to it behind the same `LogSource` interface |
| L7 metrics | **Synthetic** (`data/generated/metrics.jsonl`) | The same requests counted per 5 minutes, service and tenant: status classes and a latency histogram. Read directly, through the OCI Monitoring mock (MQL-style queries), or from a **real** local Prometheus (Docker) loaded by `npm run seed-prometheus` |
| OCI Logging | **Mock adapter** | Same interface. Each query is written as an LQL-style search string, then parsed and run over the generated logs; the string is returned as `nativeQuery` |
| Jira | **Real** (Jira Cloud free plan) | Bugs are created through the REST API |
| Runbooks, postmortems, FAQs | Written for this project (`docs/kb/`) | 15 docs: 502, 503/504, TLS handshake, cert expiry, webhook signature and delays, payments 500, search reindex, login, CSV export, rate limiting, SLA |
| Customer contacts | Synthetic (`data/contacts.json`) | Allowed email recipients per tenant |
| Email | **Simulated** | Written to `data/generated/sent-emails.jsonl`; nothing is sent |

All logs and tenants are synthetic. No real customer data is used. The simulated platform runs six services (webhooks, payments-api, auth, reporting, search, delivery-queue); the agent reads their logs and never processes payments.

---

## Evaluation

| What | Result | How to reproduce |
|---|---|---|
| Automated tests | **228 passing** across 6 suites: log-mcp 96, docs-mcp 34, jira-mcp 38, email-mcp 27, orchestrator 14, repo scripts 19. Unit, integration and stdio end-to-end tests, a stdout protocol check per server, and query-parity tests that compare every log and metric backend with the file it reads | `npm run test:all` |
| Live Elasticsearch | 5 checks: same records and summaries as the file for every tenant, the reader's limits, PII fields not searchable | `npm run test:live` in `servers/log-mcp` (needs Docker) |
| Live Prometheus | 4 checks: same services and time range as the file; the same series for every service, tenant scope and step (and a window that ends inside a step); the same `correlate_metrics` verdicts; no admin, remote-write or lifecycle API | `npm run test:live:prometheus` in `servers/log-mcp` (needs Docker) |
| Scripted triage | Single-tenant (webhooks 502): single-tenant, outage, runbook `webhook-502-bad-gateway`, Highest bug, draft to the on-call lead, 13 tool calls. Platform-wide (payments 500): all 4 tenants, degraded, comment on the existing bug, 12 tool calls. About 1 s each. The same verdict from the file, the OCI Logging mock and Elasticsearch | `npm run demo`, `npm run demo:platform`, `npm run demo:oci`, `npm run demo:elk` |
| Claude Desktop | 8 scenarios with real Jira Cloud: two incidents, a question that is not an incident, an internal overview, a repeat complaint, learnings, request tracing with classification, and platform-or-customer from metrics, stack traces and deploys | [DESKTOP_RESULTS.md](orchestrator/DESKTOP_RESULTS.md) |
| Security | Each safeguard was removed once to show which test fails without it | [SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md) |
| CI | Every push and pull request: install from lock files, shared-file check, all 228 tests, and the benchmark with a regression gate; no secrets or Docker needed | [.github/workflows/ci.yml](.github/workflows/ci.yml) |

### Benchmark

`npm run eval` runs 20 synthetic triage incidents ([eval/incidents/](eval/incidents/)) plus 5 holdout incidents (and the `correlate_metrics` incidents below), each with its own generated logs and deploy history, through the deterministic pipeline: the orchestrator's scope and impact rules, `classify_failure`, the runbook search, the SLA table and masking. The expected answers were written before the first run; 12 of the 20 incidents are traps aimed at the rules' weak spots (deploy timing, noise from other tenants, messages no rule knows, unusual personal data). About 15 s for all 40, no Docker or Jira account.

The first run's misses led to five rule changes (noise thresholds and separate customer endpoints for scope, TLS and certificate failures, warnings capped at degraded impact, postmortems skipped as runbooks, three more PII formats). Before any change, 5 **holdout** incidents ([eval/holdout/](eval/holdout/)) were written and committed; they were never used to choose a change, so they show whether the fixes hold beyond the incidents that prompted them.

| Metric | Main set (20): before → after | Holdout (5): before → after |
|---|---|---|
| Scope (single tenant vs platform) | 18 → 20 | 4 → 5 |
| Failure category | 19 → 20 | 4 → 5 |
| Likely side (customer vs platform) | 12 right, 0 wrong, 8 abstained (unchanged) | 3 right, 0 wrong, 2 abstained |
| Deploy lead | 20/20, precision and recall 4/4 (unchanged) | 5/5 |
| Runbook (best match) | 18 → 19 | 5/5 |
| Jira priority | 19 → 20 | 4 → 5 |
| PII leaks (raw values) | 3 → 0 | 4 → 0 |
| JSONL vs OCI mock | 20/20 identical | 5/5 |

"Before" is [eval/baseline.json](eval/baseline.json), saved from the first run. The remaining miss is a known limit: the runbook search always returns its best match, so a disk warning with no fitting runbook gets the closest one. Every result and every change is in [eval/RESULTS.md](eval/RESULTS.md).

#### correlate_metrics

Fourteen more incidents score `correlate_metrics` ([eval/incidents/](eval/incidents/) `m01`–`m10`, holdout `h06`–`h09`): its verdict (`platform (deploy lead)`, `platform`, `customer` or `unknown`, exact match), the service whose code threw the new exception, the tenants with at least 3 5xx, and whether the failure's start falls in the stated range. The holdout incidents were committed first; then the main set was written with traps aimed at the rules' known weak spots, and run once before any rule changed.

| Metric | Main set (10): before → after | Holdout (4): before → after |
|---|---|---|
| Verdict | 8 → 10 | 4 → 4 |
| Owner of the stack the verdict rests on | 9 → 10 | 4 → 4 |
| Affected tenants | 10 → 10 | 4 → 4 |
| When the failure began | 8 → 10 | 4 → 4 |

The five misses of the first run were four traps, each fixed by one rule change:

| Trap | Why the first rules missed it | Change |
|---|---|---|
| A slowdown, then a deploy, then 500s (`m05`) | the failure was dated from the first 5xx, so the later deploy looked like a lead | a slowdown that runs into the 5xx period, in the same tenants, is the failure's first stage: it dates the failure, and the first slow request makes it precise |
| A known exception jumps after a deploy (`m06`) | only new fingerprints counted | a known exception whose hourly rate since the start is at least 5× its rate before, and at least 3 times, counts as what changed |
| One tenant's own-endpoint failure beside a new platform exception in the others (`m07`) | the verdict did not depend on which tenant asked | when the reporting tenant's failures go mostly to its own outside host and none of the changed stacks is in its records, its verdict is the customer's side; the platform exception is listed as a separate finding |
| A stray error about once a day (`m09`) | a single 5xx made a failure period | a 5xx period with fewer than 3 failures is noise |

The holdout stayed 4/4 after the changes. The "same tenants" condition was added because without it the change for `m05` merged tenant-d's delivery backlog into tenant-a's 502s in the sample data (a unit test catches that). Removing any of the four changes fails the regression gate.

**Regression gate.** CI runs `npm run eval -- --check`, which fails if any score drops below its floor in [eval/gate.json](eval/gate.json) (each floor is the current score). Removing each fix in turn showed one gap: no incident needed the noise threshold on its own, because the stray errors in the noise traps also went to outside hosts. A regression incident ([eval/regression/](eval/regression/)) now covers it: two stray errors through the same internal host as the real failure. Limits: the incidents are synthetic and were written by the author of the rules; the benchmark measures the rules, not Claude's judgement.

---

## Project structure

```
incident-triage-agent/
├── servers/
│   ├── log-mcp/
│   │   └── src/
│   │       ├── index.ts, http.ts  # stdio and Streamable HTTP entry points
│   │       ├── tools.ts, resources.ts
│   │       ├── logs.ts          # tenant checks, summaries, correlation, classification, audit
│   │       ├── classify.ts      # failure classification rules
│   │       └── sources/         # jsonl.ts, elk.ts, oci-lql-mock.ts
│   ├── jira-mcp/
│   ├── docs-mcp/
│   └── email-mcp/
├── orchestrator/                # scripted MCP host: full triage workflow across the four servers
│   ├── triage.mjs
│   ├── lib/classify.mjs         # single-tenant vs platform, impact from failure rate, runbook choice
│   ├── AGENT_INSTRUCTIONS.md    # Claude Project instructions for the Desktop agent
│   ├── TRIAGE_PROMPT.md         # eight Claude Desktop scenarios
│   └── DESKTOP_RESULTS.md       # results of those scenarios
├── docs/
│   ├── kb/                      # runbooks/, postmortems/, faq/ (Markdown + YAML frontmatter)
│   └── SECURITY_REVIEW.md       # each safeguard, and the test that fails without it
├── data/
│   ├── tenants.json
│   ├── contacts.json            # allowed email recipients per tenant (synthetic)
│   ├── generated/               # synthetic logs + audit log (git-ignored)
│   └── learnings/               # per-service notes, reviewed before a model sees them (git-ignored)
├── shared/                      # http-transport.ts, observability.ts, pii.ts (masking rules, Log-MCP and Email-MCP): one source, copied into the servers by scripts/sync-shared.mjs
├── scripts/                     # setup, test-all, install.mjs (MCP client installer), seed-elk.mjs, sync-shared, their tests, lab-home.sh
├── eval/                        # benchmark: incidents/, holdout/, regression/ (cases + expected answers), baseline.json, gate.json, build-case.mjs, run.mjs, RESULTS.md
├── .github/workflows/ci.yml     # CI: tests and the benchmark's regression gate on every push
├── prometheus/prometheus.yml    # Prometheus config: no scrape targets, data is backfilled
├── docker-compose.yml           # Elasticsearch and Prometheus, both bound to 127.0.0.1
├── .env.example                 # ELASTIC_PASSWORD for Docker Compose and the seed script only
└── README.md
```

---

## Tech stack

TypeScript · Node.js · `@modelcontextprotocol/sdk` · Zod · Express · Elasticsearch · Prometheus (PromQL) · Jira Cloud REST API · Docker Compose · Claude

---

## Roadmap

| Stage | Status |
|---|---|
| Jira-MCP: search, create, comment, SLA priority | ✅ |
| Docs-MCP: BM25F runbook search | ✅ |
| Log-MCP: PII masking, tenant isolation | ✅ |
| Log-MCP: Elasticsearch source (read-only user, strict mapping) | ✅ |
| Log-MCP: OCI Logging mock, source chosen per call | ✅ |
| Log-MCP: request correlation, failure classification | ✅ |
| Log-MCP: L7 metrics (file, OCI Monitoring mock, Prometheus) | ✅ |
| Log-MCP: correlating metrics, stack-trace fingerprints and deploys | ✅ |
| Email-MCP: typed templates, human approval, send limits | ✅ |
| Triage workflow across all servers | ✅ |
| Streamable HTTP + API-key auth | ✅ |
| Structured logging, caching, caller identity, health checks | ✅ |
| Desktop agent: Project instructions, queue and tenant overviews | ✅ |
| Desktop scenario results | ✅ |
| Benchmark + results | ✅ baseline, fixes, holdout |
| CI with a benchmark regression gate | ✅ |

---

## Setup

`npm run setup` (see [Quick start](#quick-start)) builds everything for local use. Each server has its own README with its tools, settings and tests: [Log-MCP](servers/log-mcp/README.md), [Jira-MCP](servers/jira-mcp/README.md), [Docs-MCP](servers/docs-mcp/README.md), [Email-MCP](servers/email-mcp/README.md). Secrets go in `.env`, which is never committed. Use `.env.example` as a template.

### Elasticsearch (optional)

Log-MCP reads the generated JSONL file by default. To read the same logs from a local Elasticsearch:

```bash
cp .env.example .env                                  # set ELASTIC_PASSWORD (the superuser; Compose and the seed script only)
cp servers/log-mcp/.env.example servers/log-mcp/.env  # set ES_PASSWORD (the read-only user log-mcp connects as)
docker compose up -d                                  # Elasticsearch 8 on 127.0.0.1:9200, security on
docker compose ps                                     # wait for "healthy"
npm run seed-elk                                      # load data/generated/app-logs.jsonl and create the read-only user
(cd servers/log-mcp && npm run test:live)             # compare Elasticsearch with the file, and check the user's limits
npm run demo:elk                                      # the demo triage, reading the logs from Elasticsearch
```

`npm run demo:elk` gives only Log-MCP the four Elasticsearch settings from `servers/log-mcp/.env` (Jira stays in mock mode) and prints `"source": "elasticsearch"` in every log result. If Elasticsearch is stopped it says so and stops. After `npm run generate` or `npm run setup`, run `npm run seed-elk` again so Elasticsearch holds the same logs as the file.

- **Two passwords, two files.** The superuser password stays in the root `.env`; Log-MCP's `.env` holds only the reader's. The seed script refuses the same password for both, or `elastic` as Log-MCP's user.
- **Read-only user.** `triage_reader` has `read` on the log index and nothing else: it cannot write, delete, read cluster settings or manage users. The seed script checks this after creating it, and `test:live` checks it again.
- **Strict mapping.** A field the mapping does not list is rejected, and one rejected document stops the load. PII fields (`userEmail`, `clientIp`) have no index and no doc values: they are returned for masking but cannot be searched, even by a query sent straight to Elasticsearch.
- **Same results as the file.** The tests run the adapter's queries against an in-memory stand-in and compare every result with the JSONL adapter's; `test:live` repeats that against the real cluster.

### Prometheus (optional)

`get_service_metrics` and `correlate_metrics` read the generated metrics file by default. To read the same metrics from a local Prometheus:

```bash
docker compose up -d prometheus                       # Prometheus 3 on 127.0.0.1:9090; nothing is scraped
npm run seed-prometheus                               # backfill data/generated/metrics.jsonl with promtool, then check the count
echo "PROMETHEUS_URL=http://127.0.0.1:9090" >> servers/log-mcp/.env   # adds "prometheus" as a metric source
(cd servers/log-mcp && npm run test:live:prometheus)  # compare Prometheus with the file, and check it is read-only
```

After `npm run generate` or `npm run setup`, run `npm run seed-prometheus` again: it replaces the data, since the metrics are generated relative to now. `METRICS_SOURCE=prometheus` makes Prometheus the default metric source.

- **Backfilled, not scraped.** Each 5-minute bucket becomes one sample at the bucket start + 1 s: requests by status class, and a cumulative latency histogram with every bound written, zeros included. A step's value is `sum_over_time` over the step, evaluated at its end, so counts are exact (`increase()` would extrapolate); a step cut short by the window's end is queried separately over just the part inside the window.
- **Read-only for clients.** No admin API, no remote-write receiver and no lifecycle API; the seed script and `test:live:prometheus` check all three. Prometheus has no authentication, so the port is bound to 127.0.0.1 only.
- **Same series as the file.** The tests run the adapter against an in-memory stand-in that reads the seed script's output; `test:live:prometheus` repeats it against the real Prometheus, including `correlate_metrics` verdicts.

### Installing into MCP clients

`npm run install-clients` (in the repo root, after building the servers) adds the four servers to Claude Desktop, Claude Code (`.mcp.json`), Cursor (`~/.cursor/mcp.json`) and VS Code (`.vscode/mcp.json`, key `servers`).

```bash
H=/tmp/h P=/tmp/p bash scripts/lab-home.sh                               # a throwaway home and project to practise on
node scripts/install.mjs --home /tmp/h --project /tmp/p                  # dry run: what would change, per client
node scripts/install.mjs --home /tmp/h --project /tmp/p --write --check  # write, then start every entry as written
node scripts/install.mjs --client claude-desktop                         # your real config: read the dry run first
```

- **Dry run by default.** `--write` changes files; `--client` limits the run to one client; `--uninstall` removes the four entries.
- **Only its own entries.** Every other server and top-level setting is kept. An entry that differs is an `update`: the command and arguments are replaced, the entry's own `env` (settings you added, such as `DOCS_BASE_URL`) is kept, and the dry run prints the old and the new entry. Installing twice says `same`.
- **Never over a file it cannot parse.** A file that is not valid JSON, not an object, or has the wrong type under the key is refused with the parser's message, nothing is written, and the exit code is 1.
- **Backup, then an atomic write.** The old file is copied to `<file>.bak-<time>` (an older backup is never replaced), and the new one is written to a temporary file and renamed into place.
- **Absolute paths, no secrets.** `command` is the Node that ran the installer and `args` the server's absolute path: a desktop app does not have your shell's `PATH`. Log-MCP's and Jira-MCP's entries hold only the path to their own `.env`, never a password or token.
- **`--check`** reads each file back and starts every entry exactly as written, with a client's minimal environment, then lists its tools. It cannot prove the client reads that file, or that a bare `node` would be found by a desktop app (the check inherits your `PATH`); that is why the entries use absolute paths.

File locations and keys change between client versions; check each client's documentation before `--write`. `.mcp.json` and `.vscode/mcp.json` hold machine-specific paths, so they are git-ignored here.

### Running over HTTP

Every server has two entry points with the same tools: `dist/index.js` (stdio, for Claude Desktop) and `dist/http.js` (Streamable HTTP, for a shared deployment). Each HTTP server builds its state once, so all connected clients see the same Jira mock, the same email drafts and send limits.

| Server | Start | Default port |
|---|---|---|
| Log-MCP | `MCP_API_KEY=… npm run start:http` | 3201 |
| Docs-MCP | `MCP_API_KEY=… npm run start:http` | 3202 |
| Jira-MCP | `MCP_API_KEY=… npm run start:http` (loads `.env`, live) or `start:http:mock` | 3203 |
| Email-MCP | `MCP_API_KEY=… npm run start:http` | 3204 |

The transport lives in [`shared/http-transport.ts`](shared/http-transport.ts) and is copied into each server (`npm run sync-shared` in the repo root; each server's tests fail if its copy differs). It binds to 127.0.0.1 and checks the Host header, requires `x-api-key` (compared in constant time) and refuses to start on a public host without one, caps sessions and closes idle ones, rate-limits before auth, and exits with code 1 when the port is taken. Optional settings: `HOST`, `PORT`, `ALLOWED_ORIGIN`, `MAX_SESSIONS`, `RATE_LIMIT_PER_MINUTE`, `SESSION_IDLE_MINUTES`. For anything beyond localhost, put a TLS-terminating reverse proxy in front.

### Operations

The production plumbing lives in [`shared/observability.ts`](shared/observability.ts), synced into every server like the transport.

**Structured logs.** Every server writes one JSON object per line to stderr and to `data/generated/logs/<server>.log` (git-ignored; `MCP_LOG_FILE` changes the path, `off` disables the file, `LOG_LEVEL` sets the level). Each tool call logs a start line and a success, failure or error line with the duration and the caller. Arguments are logged by name, but only identifiers keep their value (`tenant-a`, `INC-7`, `DFT-1A2B3C4D`, numbers, enum filters); free text such as search queries, email addresses, comment and email bodies is logged as `(hidden)`. Tool results are never logged. Over stdio, stdout carries nothing but MCP messages: each server has a test that starts it the way a client does, with a minimal environment, and fails on any stdout line that is not JSON-RPC.

**Caller identity.** Over HTTP, give each agent or person its own key with `MCP_API_KEYS="triage-bot=…,alice=…"` (or a single `MCP_API_KEY`, logged as `default`). The key's name becomes the caller in the server log and in the Log-MCP and Email-MCP audit files. Over stdio the caller is `stdio`. The caller is never taken from a tool argument, because a client can put any value there.

**Rate limits and caches.**

| Server | Per-tool limit (calls per minute, per caller) | Cache |
|---|---|---|
| Log-MCP | 30 | none: windows are relative to now, so results change minute to minute |
| Docs-MCP | 30 | `search_docs`, 5 min (`DOCS_SEARCH_CACHE_TTL_MS`); documents only change on restart |
| Jira-MCP | 30 reads, 10 writes (`JIRA_WRITES_PER_MINUTE`) for `create_bug` and `add_comment` | `get_issue`, 30 s (`JIRA_ISSUE_CACHE_TTL_MS`); `add_comment` drops the entry |
| Email-MCP | 30, `draft_email` 10 (`EMAIL_DRAFTS_PER_MINUTE`) | none; sends keep their own per-recipient and per-tenant hourly limits |

`TOOL_RATE_LIMIT_PER_MINUTE` changes the default. A limited call returns `{"error":"rate_limited"}` with the seconds to wait. Cached results carry `cached: true`.

**Health.** `GET /health` (no key needed) runs each server's dependency checks and answers 503 with `"status":"degraded"` when one fails: Log-MCP reads its log source, Docs-MCP counts indexed documents, Jira-MCP pings Jira (`GET /myself` in live mode, at most every 30 s), Email-MCP reads the contact directory and the outbox. Responses hold counts only, never customer data, key names or keys.

**Failures.** Every setting is validated at start-up; a bad value prints one line and exits with code 1. An unexpected exception inside a tool returns `{"error":"internal_error"}` to the model while the original message goes to the log. Exceptions outside a tool (start-up, timers, unhandled promise rejections) are logged before the process exits.

**Untrusted input.** Tool arguments come from a model that may have read hostile text, so each server treats them as values, never as code or paths. Jira filters are quoted into JQL and pinned to one project; log text search is a literal substring match on masked text (`%`, `_` and quotes match only themselves); Docs-MCP takes slugs, not paths, and checks the resolved path of every file it loads. Each rule has a test that fails when the rule is removed; see [docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md).

**Coverage.** `npm run coverage` in any server uses Node's built-in coverage, which also measures the stdio server processes the tests start. `tools.js`: Log-MCP 100%, Email-MCP 100%, Jira-MCP 98.5%, Docs-MCP 93.9% (lines).
