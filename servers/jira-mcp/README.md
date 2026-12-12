# Jira-MCP

MCP server that lets Claude search, read, create and comment on Jira Cloud issues for one project. Part of the [Incident Triage Agent](../../README.md).

## Tools and resources

| Name | Kind | What it does |
|---|---|---|
| `search_issues` | tool | Free text plus filters (status, priority, label, type, unresolved only). Returns the JQL it ran. |
| `get_issue` | tool | Description, environment, assignee and latest comments as plain text |
| `get_sla_targets` | tool | Priority and response/resolution targets for a tier and impact, plus impact definitions. Read-only, no Jira call. |
| `get_queue_health` | tool | Unresolved Bugs by priority (`issueType` changes the type, `"all"` counts every type), issues past their resolution target (the strictest target the SLA policy gives that priority), the oldest open issue, `as_of`. Optional label filter. Read-only. |
| `create_bug` | tool | Creates a Bug. Priority is explicit, or derived from tenant tier × impact via the SLA policy; the result includes the applied SLA targets. Refuses duplicates of open bugs with the same summary. |
| `add_comment` | tool | Adds a comment to an existing issue |
| `jira://sla-policy` | resource | Priority and response/resolution targets by tier × impact |
| `jira://issues/{key}` | resource template | One issue as JSON |

## Design choices

- **No raw JQL from the model.** Tools take typed filters; values are escaped and every query is pinned to `JIRA_PROJECT_KEY`, so the model cannot read other projects. The tests pass values such as `Open" OR project != "INC` through every filter and check that the query's structure does not change.
- **Mock mode.** With no credentials, an in-memory client with the same interface serves seed data, so the server can be demoed and tested offline.
- **Safe errors.** HTTP 400/401/403/404/429/5xx and timeouts become short, actionable messages; details go to stderr. The API token is never logged or returned.
- **Idempotent bug creation.** `create_bug` checks for an unresolved bug with the same summary first; `allowDuplicate` overrides.
- **SLA policy as both a resource and a tool.** Resources are application-controlled: in Claude Desktop the user attaches them, the model cannot fetch them by itself. Tools are model-controlled. In testing, Claude could not quote response targets before creating a bug because the policy was only a resource. `jira://sla-policy` stays for users and inspectors; `get_sla_targets` lets the model check targets and classify impact before it writes anything.
- **Tool annotations.** Read tools are marked `readOnlyHint`, write tools are not, so clients can treat them differently (e.g. ask for approval only on writes).
- **ADF conversion.** Jira REST v3 stores rich text as Atlassian Document Format; the server converts it to and from plain text, keeping paragraphs (blank lines) and line breaks so text round-trips. URLs get an ADF link mark, because the REST API does not auto-link them the way the web editor does.

## Setup

```bash
npm install
npm run build
npm test                # 30 tests: ADF converter, JQL escaping, queue health, HTTP transport, stdout protocol check (mock mode, never Jira Cloud)
cp .env.example .env    # then fill in values; leave blank for mock mode
npm run inspect         # MCP Inspector
```

Create the API token at https://id.atlassian.com/manage-profile/security/api-tokens and put it only in `.env`.

Claude Desktop (`claude_desktop_config.json`), with absolute paths:

```json
{
  "mcpServers": {
    "jira": {
      "command": "node",
      "args": ["--env-file-if-exists=/ABS/PATH/servers/jira-mcp/.env", "/ABS/PATH/servers/jira-mcp/dist/index.js"]
    }
  }
}
```

The token stays in `.env`; the Claude config only holds the path to it.
