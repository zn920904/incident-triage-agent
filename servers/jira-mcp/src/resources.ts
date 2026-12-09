// MCP resources: jira://sla-policy (static) and jira://issues/{key} (template).

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { JiraError, type JiraClient } from "./jira/types.js";
import { IMPACT_DEFINITIONS, SLA_POLICY } from "./sla.js";

const RESOURCE_NOT_FOUND = -32002;
const json = (uri: string, data: unknown) => ({ contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }] });

export function registerResources(server: McpServer, jira: JiraClient, projectKey: string): void {
  server.registerResource(
    "sla-policy",
    "jira://sla-policy",
    {
      description: "SLA policy: Jira priority, first-response and resolution targets by tenant tier × impact. create_bug uses it to set priority.",
      mimeType: "application/json",
    },
    async (uri) => json(uri.href, { impactDefinitions: IMPACT_DEFINITIONS, policy: SLA_POLICY })
  );

  const keyRe = new RegExp(`^${projectKey}-\\d+$`);
  server.registerResource(
    "issue",
    new ResourceTemplate("jira://issues/{key}", { list: undefined }), // not enumerated: read by key
    { description: `One Jira issue as JSON, e.g. jira://issues/${projectKey}-4`, mimeType: "application/json" },
    async (uri, { key }) => {
      const k = String(key).toUpperCase();
      if (!keyRe.test(k)) throw Object.assign(new Error(`"${key}" is not an issue key in ${projectKey}.`), { code: RESOURCE_NOT_FOUND });
      try {
        return json(uri.href, await jira.getIssue(k));
      } catch (err) {
        if (err instanceof JiraError && err.kind === "not_found") throw Object.assign(new Error(err.message), { code: RESOURCE_NOT_FOUND });
        throw err; // other failures (auth, timeout) surface as internal errors with their message
      }
    }
  );
}
