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

## Jira writes never run unseen

`create_bug` and `add_comment` used to write on the first call, guarded only by the client's approval prompt, which shows the arguments as JSON. Now the first call is a preview that writes nothing, and the write needs either the person's yes through MCP elicitation or a confirm token: `<expiry>.<HMAC>` over the expiry, the tool name and the exact parsed arguments, with a per-process secret, valid 5 minutes.

| What was tried | Result |
|---|---|
| Preview, then the same arguments with its token | written once, `confirmedBy: "token"` |
| A token for one comment, sent with a different comment | `refused: confirm token does not match this exact write: preview it again`; nothing posted |
| A token issued by another server process | `refused: confirm token does not match …` |
| The token 6 minutes later | `refused: confirm token expired (5 minutes): preview it again` (4 minutes later still works) |
| A changed expiry with the original MAC | reported as a mismatch, because the MAC is checked before the expiry |
| A comment on an issue that does not exist | `jira refused: …` while building the preview; nobody is asked |
| A bug whose summary matches an open bug | `refused: an unresolved bug with this summary already exists: INC-…` in the preview, and again at write time |
| Elicitation: yes / no / decline / cancel | written in one call / `not written: the user said no` / `… decline` / `… cancel`, and nothing posted |

The token proves the write was previewed by this server, recently, exactly as it is now. It does not prove that a person read the preview, because the token goes back to the model. Elicitation, when the client supports it, asks the person directly; otherwise the client's own approval prompt is where the person sees the call.

Each rule has a test that fails without it:

| Rule removed | Result |
|---|---|
| HMAC over the expiry only, not the write | 3 tests fail, including "a token for one comment does not post another" |
| No preview: write on the first call, as before | 5 tests fail, including "a preview writes nothing" |
| Duplicate check in the preview only, not at write time | "create_bug: the preview shows the priority …" fails: a reused token created a second bug |

## Bounded reads

Every read has a size limit set in the schema, so one call cannot return an unbounded amount of text:

| Tool | Limit | Over the limit |
|---|---|---|
| `search_logs`, `get_error_summary`, `get_tenant_risk`, `list_deploys` | window at most 7 days (`sinceMinutes` ≤ 10080); `search_logs` at most 100 records | JSON-RPC -32602 before the handler runs |
| `get_doc` | at most 120 body lines per call; `start` and `next` page through the rest | -32602 for `lines` over 120; a tool error naming the valid range for `start` past the end |
| `list_deploys` | `service` must be one that has deploys (enum built from the history) | -32602 listing the valid services |

## Test counts after this review

Log-MCP 36, Docs-MCP 26, Jira-MCP 38, Email-MCP 27, orchestrator 6: 133 in total.
