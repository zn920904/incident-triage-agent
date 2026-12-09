# Jira-MCP

MCP server that lets Claude search, read, create and comment on Jira Cloud issues for one project. Part of the [Incident Triage Agent](../../README.md).

## Tools and resources

| Name | Kind | What it does |
|---|---|---|
| `search_issues` | tool | Free text plus filters (status, priority, label, type, unresolved only). Returns the JQL it ran. |
| `get_issue` | tool | Description, environment, assignee and latest comments as plain text |
| `create_bug` | tool | Creates a Bug. Priority is explicit, or derived from tenant tier × impact via the SLA policy. Refuses duplicates of open bugs with the same summary. |
| `add_comment` | tool | Adds a comment to an existing issue |
| `jira://sla-policy` | resource | Priority and response/resolution targets by tier × impact |
| `jira://issues/{key}` | resource template | One issue as JSON |

## Design choices

- **No raw JQL from the model.** Tools take typed filters; values are escaped and every query is pinned to `JIRA_PROJECT_KEY`, so the model cannot read other projects.
- **Mock mode.** With no credentials, an in-memory client with the same interface serves seed data, so the server can be demoed and tested offline.
- **Safe errors.** HTTP 400/401/403/404/429/5xx and timeouts become short, actionable messages; details go to stderr. The API token is never logged or returned.
- **Idempotent bug creation.** `create_bug` checks for an unresolved bug with the same summary first; `allowDuplicate` overrides.
- **ADF conversion.** Jira REST v3 stores rich text as Atlassian Document Format; the server converts it to and from plain text.

## Setup

```bash
npm install
npm run build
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
