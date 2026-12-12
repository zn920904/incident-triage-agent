// MCP resources: logs://sources (what this server can read) and
// logs://tenants/{tenantId}/recent-errors (one tenant's error summary for the last 24 hours, masked).
import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LogService, UnknownTenantError, resolveWindow } from "./logs.js";
import type { MetricsService } from "./metrics/service.js";

const notFound = (msg: string) => Object.assign(new Error(msg), { code: -32002 }); // MCP "resource not found"
const json = (uri: URL, data: unknown) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(data, null, 2) }] });

export function registerResources(server: McpServer, logs: LogService, metrics?: MetricsService): void {
  server.registerResource(
    "log-sources",
    "logs://sources",
    { title: "Log sources", description: "Configured log and metric sources, known tenants, data time range and masking rules", mimeType: "application/json" },
    async (uri) => json(uri, { ...(await logs.sources()), ...(metrics ? { metricSources: await metrics.describe() } : {}) })
  );

  server.registerResource(
    "tenant-recent-errors",
    new ResourceTemplate("logs://tenants/{tenantId}/recent-errors", {
      list: async () => ({
        resources: logs.tenants.map((t) => ({ uri: `logs://tenants/${t.id}/recent-errors`, name: `${t.id}-recent-errors`, title: `${t.name}: recent errors`, mimeType: "application/json" })),
      }),
      complete: { tenantId: (v: string) => logs.tenants.map((t) => t.id).filter((id) => id.startsWith(v.toLowerCase())) },
    }),
    { title: "Recent errors", description: "Error summary for one tenant over the last 24 hours, with PII masked", mimeType: "application/json" },
    async (uri, { tenantId }) => {
      const id = String(Array.isArray(tenantId) ? tenantId[0] : tenantId).toLowerCase();
      try {
        return json(uri, await logs.errorSummary(id, resolveWindow({ sinceMinutes: 1440 }), undefined, "resource:recent-errors"));
      } catch (err) {
        if (err instanceof UnknownTenantError) throw notFound(err.message);
        throw err;
      }
    }
  );
}
