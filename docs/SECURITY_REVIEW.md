# Security review: untrusted input and file access

The agent reads logs, tickets and runbooks, and any of them can contain text written to steer it. So every tool argument is treated as data that may be hostile. This review checks four places where such an argument, or a file on disk, could reach further than intended.

## Finding: a symlink with an ordinary name could load a hidden file (fixed)

**Where:** `servers/docs-mcp/src/docs/loader.ts`

The loader resolved every symlink and refused targets outside `DOCS_DIR`. It skipped names that start with a dot. But it checked the name of the entry it listed, not the path the link led to. A link `faq/public-note.md` pointing to `../.private/secrets.md` passed all three checks:

- the target was inside `DOCS_DIR`;
- the listed name had no leading dot;
- the listed name ended in `.md`.

The hidden file was indexed as a document, and `get_doc` would have returned its body to the model, connection string included.

Reproduction before the fix (a copy of `docs/kb` with the link added):

```text
loaded: 16 leak: secrets | DATABASE_URL=postgres://admin:hunter2@db:5432/prod
```

**Fix.** The loader now checks the resolved path:

- any segment below `DOCS_DIR` that starts with a dot is refused;
- the target must also end in `.md`.

Only the part below `DOCS_DIR` is checked, so a checkout under `~/.cache` or a dot-named worktree still loads. After the fix, the same reproduction loads the 15 real documents and logs:

```text
skipped .../kb/faq/public-note.md: resolves to a hidden file or folder
```

**Last line of defence.** Document bodies are now scanned for credential shapes; matches become `<secret>`, and a warning names the file. The shapes are:

- connection strings and PEM private keys;
- payment, AWS, GitHub, Slack and Atlassian tokens;
- JWTs.

Redaction only knows these shapes, so it backs up the file rules and does not replace them. The current knowledge base has no matches.

## Checks that held

| Area | Rule | Test |
|---|---|---|
| Jira-MCP | The model never writes JQL. Values are quoted (backslash first, then quote), Lucene operators are stripped from text, and the project clause is always first. `Open" OR project != "INC` stays one value. | `jira-mcp/test/jql.test.mjs`: hostile values in every filter, then a check that the query outside quoted strings is unchanged |
| Log-MCP | Text search is a literal substring match on masked text. `%`, `_`, `.*` and quotes match only themselves, and results never include another tenant. | `log-mcp/test/log.test.mjs`: `re_` and `req%` find nothing although every request id looks like `req_hcb8uj8v` |
| All servers | Over stdio, stdout carries only JSON-RPC. | `*/test/stdout.test.mjs` starts each server with a client's minimal environment and calls one tool. Any stdout line that is not JSON-RPC fails the test. |

## Each test fails when its rule is removed

| Rule removed | Result |
|---|---|
| Resolved-path dot check in the docs loader | `not ok 9 - loader checks the resolved path: links to hidden or non-Markdown files are skipped` |
| Escaping in `quote()` (JQL) | 4 of 5 JQL tests fail |
| Literal matching in log search (replaced by LIKE-style wildcards) | `not ok 8 - search text is literal: ...` |
| `console.log("log-mcp ready")` added to the Log-MCP entry point | `not JSON on stdout: log-mcp ready` |

Each change was reverted afterwards.

## Not changed

- **Annotations.** `readOnlyHint` describes a tool to the client; it does not enforce anything. The read-only servers are read-only because no handler writes. Jira and email writes need approval for each call in the client.

## Bounded reads

Every read has a size limit set in the schema, so one call cannot return an unbounded amount of text:

| Tool | Limit | Over the limit |
|---|---|---|
| `search_logs`, `get_error_summary`, `get_tenant_risk`, `list_deploys` | window at most 7 days (`sinceMinutes` ≤ 10080); `search_logs` at most 100 records | JSON-RPC -32602 before the handler runs |
| `get_doc` | at most 120 body lines per call; `start` and `next` page through the rest | -32602 for `lines` over 120; a tool error naming the valid range for `start` past the end |
| `list_deploys` | `service` must be one that has deploys (enum built from the history) | -32602 listing the valid services |

## Test counts after this review

Log-MCP 36, Docs-MCP 26, Jira-MCP 30, Email-MCP 27, orchestrator 6: 125 in total.
