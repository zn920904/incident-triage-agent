# Incident Triage Agent

An AI-powered B2B technical support and incident triage agent built on the **Model Context Protocol (MCP)**. Claude uses four MCP servers to investigate API and webhook failures, such as `502 Bad Gateway` and TLS/SSL handshake errors. The agent:

- searches logs across two backends
- decides whether the failure is a **client-side error** or a **platform regression**
- finds the matching runbook
- files an SLA-prioritized Jira bug
- drafts a customer reply that is only sent after a human approves it

> **Status:** in progress, built alongside the MCP Bootcamp ([mcp-tutorial](https://github.com/zn920904/mcp-tutorial)). The structure below is the target design and is updated as each part lands.

---

## Why

L1/L2 support engineers spend most of an incident switching between log search, the bug tracker, internal runbooks and email. This project puts those systems behind MCP so one conversation can carry an incident from "customer says webhooks are failing" to "bug filed, customer reply drafted".

---

## Architecture

```mermaid
flowchart TB
    Eng["Support engineer"] --> Host["MCP Host: Claude Desktop / custom client"]
    Host <-->|"MCP (stdio → Streamable HTTP)"| Log["Log-MCP"]
    Host <-->|MCP| Jira["Jira-MCP"]
    Host <-->|MCP| Docs["Docs-MCP"]
    Host <-->|MCP| Email["Email-MCP"]

    Log --> Router{"Source router"}
    Router --> ELK[("Elasticsearch<br/>local Docker")]
    Router --> OCI[("OCI Logging (LQL)<br/>mock adapter")]
    Jira --> JiraCloud[("Jira Cloud<br/>free plan, REST API")]
    Docs --> Runbooks[("Runbooks<br/>Markdown")]
    Email --> Outbox[("Mock outbox<br/>sent-emails.jsonl")]
```

### Triage workflow

1. **Scope**: identify the tenant and the failing endpoint.
2. **Search logs**: pull recent errors from the configured log source (Log-MCP).
3. **Correlate**: join L7 metrics (status code, latency, upstream) with stack traces for the same request.
4. **Classify**: client error (bad cert, wrong URL, expired token) or platform regression (spike across tenants, upstream 5xx).
5. **Runbook**: match the error signature to a runbook (Docs-MCP).
6. **Escalate**: for platform regressions, create a Jira bug whose priority comes from the SLA policy (Jira-MCP).
7. **Reply**: draft the customer email, a human approves it, then it is sent (Email-MCP).

The [triage orchestrator](orchestrator/README.md) runs these steps as a script against all four servers (`npm run triage:single-tenant`, `npm run triage:platform`), and [TRIAGE_PROMPT.md](orchestrator/TRIAGE_PROMPT.md) has the matching Claude Desktop scenarios.

---

## MCP servers

Target: **18 tools, 7 resources.**

| Server | Tools | Resources |
|---|---|---|
| **Log-MCP** (phase 1 ✅) | `search_logs`, `get_error_summary` ✅; `correlate_request`, `classify_failure` (with ELK) | `logs://tenants/{tenantId}/recent-errors`, `logs://sources` |
| **Jira-MCP** ✅ | `search_issues`, `get_issue`, `get_sla_targets`, `create_bug`, `add_comment` | `jira://issues/{key}`, `jira://sla-policy` |
| **Docs-MCP** ✅ | `search_docs`, `get_doc`, `list_docs`, `suggest_related_docs` | `docs://index`, `docs://{slug}` |
| **Email-MCP** ✅ | `list_contacts`, `list_templates`, `draft_email`, `send_email`, `discard_draft` | `email://templates` |

### Key design points

- **Dual-source log routing**: one query interface with two adapters (Elasticsearch and OCI Logging LQL). The source is chosen per query or by `LOG_SOURCE`.
- **Tenant isolation**: every log query must include a `tenant_id`, and adapters enforce the filter, so one tenant's logs never leak into another's results.
- **PII masking**: emails, IPs, bearer tokens and API keys are scrubbed from log lines before they reach the model.
- **SLA-based triage**: bug priority comes from tenant tier × impact (see `jira://sla-policy`).
- **Runbook search with BM25F**: field-weighted ranking with IDF over runbooks, postmortems and FAQs; error codes such as `ERR-429` are indexed as whole tokens.
- **Human-in-the-loop email**: draft → confirm → send, template-only, with typed variables, a per-tenant recipient allowlist, a PII guard on every value, and rate limiting to prevent unintended replies or escalations.
- **Production hardening**: Streamable HTTP transport, API-key auth, Zod input validation, response caching, structured logging and unit tests.

---

## Data

| Source | Real or simulated | Notes |
|---|---|---|
| Application logs (phase 1) | **Synthetic JSONL** (`data/generated/`, `npm run generate`) | ~7,000 records over 7 days for 4 tenants, mirroring INC-4..9, with fake PII to exercise masking |
| Elasticsearch | **Real** (local Docker, planned) | Same synthetic logs, behind the same `LogSource` interface |
| OCI Logging | **Mock adapter** | Implements the same interface; parses LQL-style queries over local data |
| Jira | **Real** (Jira Cloud free plan) | Bugs are created through the REST API |
| Runbooks, postmortems, FAQs | Written for this project (`docs/kb/`) | 15 docs: 502, 503/504, TLS handshake, cert expiry, webhook signature and delays, payments 500, search reindex, login, CSV export, rate limiting, SLA |
| Customer contacts | Synthetic (`data/contacts.json`) | Allowed email recipients per tenant |
| Email | **Simulated** | Written to `data/generated/sent-emails.jsonl`; nothing is sent |

All logs and tenants are synthetic. No real customer data is used. The simulated platform runs six services (webhooks, payments-api, auth, reporting, search, delivery-queue); the agent reads their logs and never processes payments.

---

## Evaluation

A benchmark of simulated incidents (`eval/incidents/`). Each scenario has an expected classification and runbook. Measured:

- classification accuracy (client vs. platform)
- runbook match accuracy
- time-to-triage per incident
- PII leakage (masked fields must never appear in tool output)

Results will be reported here once the benchmark runs.

---

## Project structure (target)

```
incident-triage-agent/
├── servers/
│   ├── log-mcp/
│   │   └── src/
│   │       ├── index.ts
│   │       ├── tools/
│   │       ├── resources/
│   │       ├── adapters/        # elk.ts, oci-lql-mock.ts
│   │       └── pii.ts           # masking rules
│   ├── jira-mcp/
│   ├── docs-mcp/
│   └── email-mcp/
├── orchestrator/                # scripted MCP host: full triage workflow across the four servers
│   ├── triage.mjs
│   ├── lib/classify.mjs         # single-tenant vs platform, impact from failure rate
│   └── TRIAGE_PROMPT.md         # Claude Desktop scenarios
├── docs/
│   └── kb/                      # runbooks/, postmortems/, faq/ (Markdown + YAML frontmatter)
├── data/
│   ├── tenants.json
│   ├── contacts.json            # allowed email recipients per tenant (synthetic)
│   └── generated/               # synthetic logs + audit log (git-ignored)
├── shared/                      # http-transport.ts: one source, copied into each server by scripts/sync-shared.mjs
├── scripts/                     # sync-shared; planned: seed-elk, seed-jira
├── eval/
│   └── incidents/               # benchmark scenarios + expected results
├── docker-compose.yml           # Elasticsearch (+ Kibana)
├── .env.example
└── README.md
```

---

## Tech stack

TypeScript · Node.js · `@modelcontextprotocol/sdk` · Zod · Express · Elasticsearch · Jira Cloud REST API · Docker Compose · Claude

---

## Roadmap

| Stage | Built with bootcamp lesson | Status |
|---|---|---|
| MCP fundamentals | 1–5 | ✅ |
| Jira-MCP | 6 (ticket server) | ✅ |
| Docs-MCP | 7 (knowledge base server) | ✅ |
| Log-MCP: PII masking, tenant isolation | 8 (CRM server, PII rules) | ✅ |
| Log-MCP: ELK + OCI mock routing, correlation | extension | ⬜ |
| Email-MCP | 9 (email server) | ✅ |
| Triage workflow across all servers | 10 (orchestration) | ✅ |
| Streamable HTTP + API-key auth | 11 | ✅ |
| Caching, structured logging, tests | 12 | ⬜ |
| Benchmark + results | 13 | ⬜ |

---

## Setup

Each server has its own README with setup steps: [Log-MCP](servers/log-mcp/README.md), [Jira-MCP](servers/jira-mcp/README.md), [Docs-MCP](servers/docs-mcp/README.md), [Email-MCP](servers/email-mcp/README.md). Secrets go in `.env`, which is never committed. Use `.env.example` as a template.

### Running over HTTP

Every server has two entry points with the same tools: `dist/index.js` (stdio, for Claude Desktop) and `dist/http.js` (Streamable HTTP, for a shared deployment). Each HTTP server builds its state once, so all connected clients see the same Jira mock, the same email drafts and send limits.

| Server | Start | Default port |
|---|---|---|
| Log-MCP | `MCP_API_KEY=… npm run start:http` | 3201 |
| Docs-MCP | `MCP_API_KEY=… npm run start:http` | 3202 |
| Jira-MCP | `MCP_API_KEY=… npm run start:http` (loads `.env`, live) or `start:http:mock` | 3203 |
| Email-MCP | `MCP_API_KEY=… npm run start:http` | 3204 |

The transport lives in [`shared/http-transport.ts`](shared/http-transport.ts) and is copied into each server (`npm run sync-shared` in the repo root; each server's tests fail if its copy differs). It binds to 127.0.0.1 and checks the Host header, requires `x-api-key` (compared in constant time) and refuses to start on a public host without one, caps sessions and closes idle ones, rate-limits before auth, and exits with code 1 when the port is taken. Optional settings: `HOST`, `PORT`, `ALLOWED_ORIGIN`, `MAX_SESSIONS`, `RATE_LIMIT_PER_MINUTE`, `SESSION_IDLE_MINUTES`. For anything beyond localhost, put a TLS-terminating reverse proxy in front.
