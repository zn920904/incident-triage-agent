# Jira-MCP

MCP server that lets Claude search, read, create and comment on Jira Cloud issues for one project. Part of the [Incident Triage Agent](../../README.md).

## Tools and resources

| Name | Kind | What it does |
|---|---|---|
| `search_issues` | tool | Free text plus filters (status, priority, label, type, unresolved only). Returns the JQL it ran. |
| `get_issue` | tool | Description, environment, assignee and latest comments as plain text |
| `get_sla_targets` | tool | Priority and response/resolution targets for a tier and impact, plus impact definitions. Read-only, no Jira call. |
| `get_queue_health` | tool | Unresolved Bugs by priority (`issueType` changes the type, `"all"` counts every type), issues past their resolution target (the strictest target the SLA policy gives that priority), the oldest open issue, `as_of`. Optional label filter. Read-only. |
| `create_bug` | tool | Creates a Bug, after a preview (see below). Priority is explicit, or derived from tenant tier × impact via the SLA policy; the preview and the result include the applied SLA targets. Refuses duplicates of open bugs with the same summary. |
| `add_comment` | tool | Adds a comment to an existing issue, after a preview (see below) |
| `jira://sla-policy` | resource | Priority and response/resolution targets by tier × impact |
| `jira://issues/{key}` | resource template | One issue as JSON |

## Design choices

- **No raw JQL from the model.** Tools take typed filters; values are escaped and every query is pinned to `JIRA_PROJECT_KEY`, so the model cannot read other projects. The tests pass values such as `Open" OR project != "INC` through every filter and check that the query's structure does not change.
- **Mock mode.** With no credentials, an in-memory client with the same interface serves seed data, so the server can be demoed and tested offline.
- **Safe errors.** HTTP 400/401/403/404/429/5xx and timeouts become short, actionable messages; details go to stderr. The API token is never logged or returned.
- **Confirm before write.** `create_bug` and `add_comment` never write unseen. The first call writes nothing: it returns a preview that starts "This bug has NOT been created" (or "This comment has NOT been posted") with the exact fields, the priority and SLA targets, similar open bugs, or the target issue. Then one of two things:
  - If the client declared the elicitation capability, the server asks the person directly through the client ("Write it?"). Only `accept` with `write: true` writes; `no`, `decline` and `cancel` return the preview and `not written: the user said …`. The model is not in that loop.
  - Otherwise the preview ends with a confirm token. Calling again with the same arguments and `confirm` writes. The token is `<expiry>.<HMAC>` over the expiry, the tool name and the arguments after schema parsing (trimmed, key upper-cased, keys sorted), keyed with a secret generated per process: it writes exactly what was previewed, for 5 minutes, on this process only. It proves the write was previewed, not that a person read the preview, so keep the client's own approval prompt on for these tools.

  Refusals carry a prefix that says who refused: `refused:` is this server (a token that does not match or has expired, a duplicate, a missing tier/impact pair), `jira refused:` is Jira (for example an unknown issue key, found while building the preview), `not written:` is the person. A missing issue or a duplicate is refused in the preview, so nobody is asked to approve it. Each write is logged with how it was confirmed (`token` or `user`), never its content. Over HTTP with several instances behind a load balancer, a token from one instance fails on another; that setup would need a shared secret from a secret store.
- **Idempotent bug creation.** `create_bug` checks for an unresolved bug with the same summary first; `allowDuplicate` overrides.
- **SLA policy as both a resource and a tool.** Resources are application-controlled: in Claude Desktop the user attaches them, the model cannot fetch them by itself. Tools are model-controlled. In testing, Claude could not quote response targets before creating a bug because the policy was only a resource. `jira://sla-policy` stays for users and inspectors; `get_sla_targets` lets the model check targets and classify impact before it writes anything.
- **Tool annotations.** Read tools are marked `readOnlyHint`, write tools are not, so clients can treat them differently (e.g. ask for approval only on writes).
- **ADF conversion.** Jira REST v3 stores rich text as Atlassian Document Format; the server converts it to and from plain text, keeping paragraphs (blank lines) and line breaks so text round-trips. URLs get an ADF link mark, because the REST API does not auto-link them the way the web editor does.

## Setup

```bash
npm install
npm run build
npm test                # 38 tests: ADF converter, JQL escaping, confirm before write (token, expiry, elicitation), queue health, HTTP transport, stdout protocol check (mock mode, never Jira Cloud)
cp .env.example .env    # then fill in values; leave blank for mock mode
npm run inspect         # MCP Inspector
```

Create the API token at https://id.atlassian.com/manage-profile/security/api-tokens and put it only in `.env`.

Claude Desktop (`claude_desktop_config.json`), with absolute paths. `npm run install-clients` in the repo root writes this entry for you (and for Claude Code, Cursor and VS Code); see the root README. By hand, use the full path of `node` (`which node`): a desktop app does not have your shell's `PATH`, so a bare `"node"` may not be found or may be a different version.

```json
{
  "mcpServers": {
    "jira": {
      "command": "/ABS/PATH/TO/node",
      "args": ["--env-file-if-exists=/ABS/PATH/servers/jira-mcp/.env", "/ABS/PATH/servers/jira-mcp/dist/index.js"]
    }
  }
}
```

The token stays in `.env`; the Claude config only holds the path to it.
