// Builds Log-MCP's state once (config, log source, tenants) and returns how to register it on a server.
// Shared by the stdio entry (index.ts) and the HTTP entry (http.ts), so both serve the same tools.
import { existsSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { LogService, loadTenants } from "./logs.js";
import { JsonlLogSource } from "./sources/jsonl.js";
import { ElkLogSource } from "./sources/elk.js";
import { OciLqlMockSource } from "./sources/oci-lql-mock.js";
import type { LogSource } from "./sources/types.js";
import { registerTools } from "./tools.js";
import { DeployHistory } from "./deploys.js";
import { registerResources } from "./resources.js";
import { logger } from "./runtime.js";
import { FileMetricSource } from "./metrics/file.js";
import { OciMonitoringMockSource } from "./metrics/oci-mql-mock.js";
import { PrometheusMetricSource } from "./metrics/prometheus.js";
import type { MetricSource } from "./metrics/types.js";
import { MetricsService } from "./metrics/service.js";
import { registerMetricTools } from "./metric-tools.js";

export const NAME = "log-mcp";
export const VERSION = "0.1.0";

export async function setup() {
  const cfg = loadConfig();
  // Sources, default first: Elasticsearch or the JSONL file as the primary, plus the OCI Logging mock (read from
  // the same generated file). LOG_SOURCE=oci makes the mock the default.
  const haveFile = existsSync(cfg.logFile);
  const needFile = () => { if (!haveFile) throw new Error(`log file not found: ${cfg.logFile}. Run "npm run generate" first.`); };
  const primary: LogSource = cfg.source.kind === "elk" ? new ElkLogSource(cfg.source) : (needFile(), new JsonlLogSource(cfg.logFile));
  let oci: LogSource | undefined;
  if (haveFile) oci = new OciLqlMockSource(cfg.logFile);
  else logger.warn("log_source_warning", { detail: `OCI Logging mock not available: ${cfg.logFile} not found` });
  if (cfg.source.kind === "oci") needFile();
  const sources = cfg.source.kind === "oci" ? [oci!, primary] : [primary, ...(oci ? [oci] : [])];
  const source = sources[0];
  const logs = new LogService(sources, loadTenants(cfg.tenantsFile), cfg.auditFile);
  const deploys = DeployHistory.fromFile(cfg.deployFile);
  // Metrics: the generated file and the OCI Monitoring mock over it (both read at first use, so a missing file is
  // reported by the tool call, not at startup), plus Prometheus when configured. METRICS_SOURCE picks the default.
  const metricList: MetricSource[] = [new FileMetricSource(cfg.metricsFile), new OciMonitoringMockSource(cfg.metricsFile)];
  if (cfg.metrics.prometheusUrl) metricList.push(new PrometheusMetricSource(cfg.metrics.prometheusUrl));
  const wanted = { file: "metrics-file", oci: "oci-monitoring-mock", prometheus: "prometheus" }[cfg.metrics.default];
  metricList.sort((a, b) => Number(b.name === wanted) - Number(a.name === wanted)); // the default first
  const metrics = new MetricsService(metricList, new Set(logs.tenants.map((t) => t.id)), cfg.auditFile);
  // Elasticsearch may still be starting: the server starts anyway and each tool call reports the problem
  const banner = await source.stats()
    .then((s) => `${s.records} log records for ${s.tenants.length} tenants (${s.oldest} .. ${s.newest}) from ${source.description}; sources: ${sources.map((x) => x.name).join(", ")}`)
    .catch((err) => `${source.description}: not available yet (${(err as Error).message})`);
  return {
    register(server: McpServer) {
      registerTools(server, logs, undefined, deploys);
      registerMetricTools(server, metrics, { logs, deploys });
      registerResources(server, logs, metrics);
    },
    health: async () => { // the source answers and still holds records; counts only, no log content
      // log_source is the default; every other source is checked as log_source:<name>
      const checks: Record<string, { ok: boolean; detail: string }> = {};
      for (const [i, src] of sources.entries()) {
        const key = i === 0 ? "log_source" : `log_source:${src.name}`;
        try {
          const now = await src.stats();
          checks[key] = { ok: now.records > 0, detail: `${src.name}: ${now.records} records, ${now.tenants.length} tenants` };
        } catch (err) {
          checks[key] = { ok: false, detail: `${src.name}: ${(err as Error).message}` };
        }
      }
      return checks;
    },
    banner,
  };
}
