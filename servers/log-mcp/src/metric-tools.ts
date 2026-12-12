// MCP tool get_service_metrics: L7 metrics for one service (request rate, 5xx and 4xx counts, p95 latency) over a
// window, from the metrics file or the OCI Monitoring mock. Counts and latencies only: no log text, no personal data.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { logger, runtime as defaultRuntime } from "./runtime.js";
import type { ToolRuntime } from "./shared/observability.js";
import { UnknownSourceError, UnknownTenantError, resolveWindow } from "./logs.js";
import { TENANT_ID } from "./sources/types.js";
import { MetricsService, UnknownServiceError } from "./metrics/service.js";
import { MetricSourceUnavailableError, STEPS } from "./metrics/types.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

export function registerMetricTools(server: McpServer, metrics: MetricsService, runtime: ToolRuntime = defaultRuntime): void {
  const names = metrics.sourceNames();
  server.registerTool(
    "get_service_metrics",
    {
      description: `L7 metrics for one service over a time window, as a series of steps: requests, 5xx and 4xx counts, 5xx rate and p95 latency (estimated from a latency histogram, as Prometheus's histogram_quantile does). Also totals, the worst step for 5xx rate and for latency, and the median step p95. Leave tenantId out for the whole service across tenants (counts only, so no tenant's data is exposed); give it to see one tenant. Use it to see when a failure began and how large it is, next to get_error_summary (what the errors say) and list_deploys (what changed). The response names the source and its nativeQuery (MQL for the OCI Monitoring mock). Steps are aligned to multiples of the step, so the first point may start before the window.`,
      annotations: READ_ONLY,
      inputSchema: {
        service: z.string().trim().toLowerCase().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Services look like payments-api").max(50).describe("Service, e.g. webhooks, payments-api, auth, public-api, reporting, search"),
        tenantId: z.string().trim().toLowerCase().regex(TENANT_ID, "Tenant IDs look like tenant-a").optional().describe("Only this tenant, e.g. tenant-a. Leave out for all tenants together."),
        sinceMinutes: z.number().int().min(5).max(10_080).default(1440).describe("Look back this many minutes from now (max 7 days). Ignored when from is set."),
        from: z.iso.datetime({ offset: true }).optional().describe("Window start, ISO 8601"),
        to: z.iso.datetime({ offset: true }).optional().describe("Window end, ISO 8601 (default now)"),
        step: z.enum(Object.keys(STEPS) as [keyof typeof STEPS, ...(keyof typeof STEPS)[]]).optional().describe("Step between points. Default: the smallest that gives at most 120 points."),
        source: z.enum(names as [string, ...string[]]).optional().describe(`Metric backend: ${names.join(", ")}. Default ${metrics.defaultSource}; leave it out unless the engineer names a backend.`),
      },
    },
    runtime.logged("get_service_metrics", async ({ sinceMinutes, from, to, ...p }) => {
      try {
        const data = await metrics.serviceMetrics({ ...p, window: resolveWindow({ sinceMinutes, from, to }) });
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        if (err instanceof UnknownTenantError || err instanceof UnknownServiceError || err instanceof UnknownSourceError || err instanceof MetricSourceUnavailableError) {
          return { isError: true, content: [{ type: "text" as const, text: err.message }] };
        }
        logger.error("unexpected_error", { error: (err as Error).message, stack: (err as Error).stack });
        return { isError: true, content: [{ type: "text" as const, text: "Unexpected error while reading metrics. See the server log for details." }] };
      }
    })
  );
}
