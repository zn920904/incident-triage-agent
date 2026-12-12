# Docs-MCP

MCP server that lets Claude search and read the team's runbooks, postmortems and FAQs. Documents are Markdown files with YAML frontmatter in [`docs/kb/`](../../docs/kb). Part of the [Incident Triage Agent](../../README.md).

## Tools and resources

| Name | Kind | What it does |
|---|---|---|
| `search_docs` | tool | BM25F search with optional filters (type, service, exact error code). Returns summaries, scores, matched fields and terms. |
| `get_doc` | tool | One document: metadata, related slugs, link (if configured) and its Markdown body, at most 120 lines per call. `start` and `lines` page through longer documents; `next` gives the line to start from when more remain. |
| `list_docs` | tool | All documents grouped by type, with counts per service |
| `suggest_related_docs` | tool | Author-chosen related docs first, then docs that share tags or services. Reports broken `related` links. |
| `docs://index` | resource | Every document with its summary, as JSON |
| `docs://{slug}` | resource template | One document as Markdown; listable, with slug completion |

All tools are marked `readOnlyHint`.

## Document format

```markdown
---
title: "Webhook deliveries failing with 502 Bad Gateway"
type: runbook                 # runbook | postmortem | faq (or implied by the folder)
summary: "One or two sentences."   # optional: the first paragraph is used otherwise
services: [webhooks, edge-gateway]
errorCodes: ["502"]
tags: [webhook, delivery, incident]
related: [webhook-signature-mismatch, 2026-10-webhook-backlog]
owner: platform-team
updated: 2026-11-20
---

## Symptoms
...
```

The slug is the file name (`webhook-502-bad-gateway.md` → `webhook-502-bad-gateway`).

## Design choices

- **BM25F ranking.** Each field has a weight (title 5, error codes 4, tags 3, services 3, summary 2, body 1) and its own length normalization. IDF makes a term that appears in most documents (`incident`, `api`) count for little and a rare one (`sso`, `certificate`) count for a lot. A term-frequency scorer without IDF ranks the rate-limit FAQ first for "api certificate"; BM25F ranks the TLS runbook first. Both cases are in the tests.
- **Error codes are first-class.** The tokenizer keeps `ERR-429` and `5xx` whole and also emits their parts, so "429" finds a doc that lists `ERR-429`. An exact error-code match in the query adds a bonus, and `errorCode` filters on it.
- **Deterministic results.** The small freshness bonus is measured from the newest document, not from today, so the same query gives the same ranking tomorrow.
- **Related docs that mean something.** Padding beyond the author's links only counts tags or services shared with the source doc, and ignores tags found in more than half of all docs. A runbook with no real neighbours returns fewer suggestions instead of noise.
- **Safe file access.** Only `.md` files under `DOCS_DIR` are read. Every check runs on the resolved path, not the listed name: a symlink that leads outside `DOCS_DIR`, to a hidden file or folder inside it (`faq/notes.md -> ../.private/notes.md`), or to a non-Markdown file is skipped. Invalid slugs, duplicates, files over 200 KB and files without valid frontmatter are skipped too, each with a warning on stderr. Only the part of the path below `DOCS_DIR` is checked for dot-names, so a checkout under `~/.cache` still works.
- **Secret redaction as a last line.** Document bodies are scanned for credential shapes (connection strings, PEM private keys, payment, AWS, GitHub, Slack and Atlassian tokens, JWTs); matches become `<secret>` and the loader logs a warning naming the file. It only knows these shapes, so it backs up the file rules rather than replacing them. Slugs in tool inputs must match `^[a-z0-9]+(-[a-z0-9]+)*$`, so paths like `../../etc/passwd` are rejected before any lookup.
- **Document text is data.** Tool descriptions tell the model to quote or summarize runbook steps, never to execute commands from them without the user's approval.
- **Resources and tools.** Resources are for the user to attach; the model reaches the same content through tools (see the Jira-MCP notes on application-controlled resources).

## Setup

```bash
npm install
npm run build
npm test          # 26 tests: search quality, BM25F vs TF regression, loader safety (resolved-path checks, symlinks to hidden files), secret redaction, HTTP transport, stdout protocol check, stdio end-to-end
npm run inspect   # MCP Inspector
```

| Variable | Default | Purpose |
|---|---|---|
| `DOCS_DIR` | `<repo>/docs/kb` | Folder with the Markdown documents |
| `DOCS_BASE_URL` | unset | https prefix for links, e.g. `https://github.com/<owner>/<repo>/blob/main/docs/kb` |

Claude Desktop (`claude_desktop_config.json`), with absolute paths:

```json
{
  "mcpServers": {
    "docs-mcp": {
      "command": "node",
      "args": ["/ABS/PATH/servers/docs-mcp/dist/index.js"],
      "env": { "DOCS_DIR": "/ABS/PATH/docs/kb" }
    }
  }
}
```

No secrets are needed; the server only reads local files.
