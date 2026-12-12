// Deploy history: which version of which service went out when. Platform metadata, not tenant data,
// so it is read without a tenant and holds no customer details. Loaded once at startup from a JSONL file.
import { existsSync, readFileSync } from "node:fs";
import { logger } from "./runtime.js";
import type { Window } from "./logs.js";

export const DEPLOY_STATUSES = ["succeeded", "rolled_back"] as const;

export interface DeployRecord {
  timestamp: string; // when the deploy finished, ISO 8601
  service: string;
  version: string;
  previousVersion: string;
  status: (typeof DEPLOY_STATUSES)[number];
  summary: string; // one line from the change log
}

const SERVICE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function isDeploy(v: unknown): v is DeployRecord {
  const d = v as DeployRecord;
  return !!d && typeof d.timestamp === "string" && !Number.isNaN(Date.parse(d.timestamp))
    && typeof d.service === "string" && SERVICE.test(d.service)
    && typeof d.version === "string" && typeof d.previousVersion === "string"
    && (DEPLOY_STATUSES as readonly string[]).includes(d.status) && typeof d.summary === "string";
}

export class DeployHistory {
  private deploys: DeployRecord[]; // newest first

  constructor(deploys: DeployRecord[]) {
    this.deploys = [...deploys].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  static fromFile(path: string): DeployHistory {
    if (!existsSync(path)) {
      logger.warn("deploy_history_missing", { detail: `${path} not found; list_deploys will return nothing. Run "npm run generate".` });
      return new DeployHistory([]);
    }
    const rows: DeployRecord[] = [];
    readFileSync(path, "utf8").split("\n").forEach((line, i) => {
      if (!line.trim()) return;
      try {
        const v = JSON.parse(line);
        if (isDeploy(v)) rows.push(v);
        else logger.warn("deploy_skipped", { detail: `line ${i + 1}: not a deploy record` });
      } catch {
        logger.warn("deploy_skipped", { detail: `line ${i + 1}: not JSON` });
      }
    });
    return new DeployHistory(rows);
  }

  /**
   * The latest deploy of a service that finished before startedAt and no more than withinMs earlier.
   * A deploy after the first error cannot have caused it, so it is never returned.
   */
  leadFor(service: string, startedAt: Date, withinMs = 24 * 3_600_000): DeployRecord | undefined {
    const t = startedAt.getTime();
    return this.deploys.find((d) => d.service === service && Date.parse(d.timestamp) <= t && Date.parse(d.timestamp) >= t - withinMs);
  }

  /** Services that have at least one deploy, sorted: the tool's service enum. */
  services(): string[] {
    return [...new Set(this.deploys.map((d) => d.service))].sort();
  }

  list(window: Window, service?: string, now = new Date()) {
    const from = window.from.toISOString();
    const to = window.to.toISOString();
    const rows = this.deploys.filter((d) => d.timestamp >= from && d.timestamp < to && (!service || d.service === service));
    return {
      window: { from, to },
      ...(service ? { service } : {}),
      count: rows.length,
      deploys: rows.map((d) => ({
        at: d.timestamp,
        minutesAgo: Math.round((now.getTime() - Date.parse(d.timestamp)) / 60_000),
        service: d.service,
        version: d.version,
        previousVersion: d.previousVersion,
        status: d.status,
        summary: d.summary,
      })),
      ...(rows.length === 0 ? { hint: "No deploys in this window. Widen sinceMinutes (up to 10080) or drop the service filter." } : {}),
    };
  }
}
