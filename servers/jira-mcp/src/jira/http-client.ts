// Live Jira Cloud client over REST API v3 (Basic auth: account email + API token).
// Endpoints: POST /search/jql, GET /issue/{key}, POST /issue, POST /issue/{key}/comment.

import type { LiveConfig } from "../config.js";
import { adfToPlain, textToAdf } from "./adf.js";
import { buildJql } from "./jql.js";
import { logger } from "../runtime.js";
import { JiraError, type CreateBugInput, type IssueComment, type IssueDetail, type IssueSummary, type JiraClient, type SearchParams } from "./types.js";

const TIMEOUT_MS = 10_000; // fail fast instead of hanging the MCP call
const MAX_COMMENTS = 10; // keep get_issue responses small
const SUMMARY_FIELDS = ["summary", "issuetype", "status", "priority", "labels", "created", "updated"];
const log = (msg: string) => logger.warn("jira_request_failed", { detail: msg }); // the path and status only, never the auth header

type RawIssue = { key: string; fields: Record<string, any> };

export class HttpJiraClient implements JiraClient {
  readonly mode = "live" as const;
  private readonly authHeader: string;

  constructor(private readonly cfg: LiveConfig) {
    this.authHeader = "Basic " + Buffer.from(`${cfg.email}:${cfg.apiToken}`).toString("base64"); // token lives only in this header
  }

  private async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const url = `${this.cfg.baseUrl}/rest/api/3${path}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: { Authorization: this.authHeader, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const timedOut = (err as Error).name === "TimeoutError";
      log(`${method} ${path} failed: ${(err as Error).message}`); // log the path, never the auth header
      throw new JiraError(timedOut ? `Jira did not respond within ${TIMEOUT_MS / 1000}s.` : "Could not reach Jira.", timedOut ? "timeout" : "unavailable");
    }
    if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T;

    const detail = await res.text().catch(() => "");
    log(`${method} ${path} -> ${res.status} ${detail.slice(0, 300)}`); // full detail for the developer
    throw this.toError(res, detail);
  }

  // Map HTTP status codes to messages that are safe and actionable for the model
  private toError(res: Response, detail: string): JiraError {
    let jiraMessages = "";
    try {
      const j = JSON.parse(detail) as { errorMessages?: string[]; errors?: Record<string, string> };
      jiraMessages = [...(j.errorMessages ?? []), ...Object.entries(j.errors ?? {}).map(([f, m]) => `${f}: ${m}`)].join("; ");
    } catch { /* body was not JSON */ }
    switch (res.status) {
      case 400: return new JiraError(`Jira rejected the request: ${jiraMessages || "bad request"}.`, "bad_request");
      case 401: return new JiraError("Jira authentication failed. Check JIRA_EMAIL and JIRA_API_TOKEN (the token may have expired).", "auth");
      case 403: return new JiraError("The Jira account lacks permission for this action in the project.", "forbidden");
      case 404: return new JiraError(jiraMessages || "Not found in Jira.", "not_found");
      case 429: {
        const retry = Number(res.headers.get("retry-after")) || undefined;
        return new JiraError(`Jira rate limit hit${retry ? `; retry after ${retry}s` : ""}.`, "rate_limited", retry);
      }
      default: return new JiraError(`Jira returned HTTP ${res.status}. Try again later.`, "unavailable");
    }
  }

  private browseUrl(key: string) {
    return `${this.cfg.baseUrl}/browse/${key}`;
  }

  private toSummary(raw: RawIssue): IssueSummary {
    const f = raw.fields;
    return {
      key: raw.key,
      summary: f.summary ?? "",
      issueType: f.issuetype?.name ?? "",
      status: f.status?.name ?? "",
      priority: f.priority?.name ?? null,
      labels: f.labels ?? [],
      created: f.created ?? "",
      updated: f.updated ?? "",
      url: this.browseUrl(raw.key),
    };
  }

  async search(params: SearchParams) {
    const jql = buildJql(this.cfg.projectKey, params);
    // /search/jql replaces the deprecated /search endpoint; it pages with nextPageToken instead of startAt
    const data = await this.request<{ issues?: RawIssue[] }>("POST", "/search/jql", {
      jql,
      maxResults: params.maxResults,
      fields: SUMMARY_FIELDS,
    });
    return { issues: (data.issues ?? []).map((i) => this.toSummary(i)), jql };
  }

  async ping(): Promise<void> { // GET /myself: proves the URL and credentials work; the response is discarded
    await this.request("GET", "/myself");
  }

  async getIssue(key: string): Promise<IssueDetail> {
    const fields = [...SUMMARY_FIELDS, "description", "environment", "assignee", "comment"].join(",");
    const raw = await this.request<RawIssue>("GET", `/issue/${encodeURIComponent(key)}?fields=${fields}`);
    if (!raw.key.startsWith(`${this.cfg.projectKey}-`)) { // a moved issue can resolve to another project
      throw new JiraError(`${key} is not in project ${this.cfg.projectKey}.`, "not_found");
    }
    const all = (raw.fields.comment?.comments ?? []) as any[];
    return {
      ...this.toSummary(raw),
      description: adfToPlain(raw.fields.description),
      environment: adfToPlain(raw.fields.environment),
      assignee: raw.fields.assignee?.displayName ?? null,
      comments: all.slice(-MAX_COMMENTS).map((c) => this.toComment(c)),
      commentCount: raw.fields.comment?.total ?? all.length,
    };
  }

  private toComment(c: any): IssueComment {
    return { id: String(c.id), author: c.author?.displayName ?? null, created: c.created ?? "", body: adfToPlain(c.body) };
  }

  async createBug(input: CreateBugInput): Promise<IssueSummary> {
    const fields: Record<string, unknown> = {
      project: { key: this.cfg.projectKey },
      issuetype: { name: "Bug" },
      summary: input.summary,
      description: textToAdf(input.description),
      priority: { name: input.priority },
      labels: input.labels,
    };
    if (input.environment) fields.environment = textToAdf(input.environment);
    const created = await this.request<{ key: string }>("POST", "/issue", { fields });
    // the create response only has id/key, so read back the issue for an accurate summary
    const detail = await this.getIssue(created.key);
    const { description, environment, assignee, comments, commentCount, ...summary } = detail;
    return summary;
  }

  async addComment(key: string, body: string): Promise<IssueComment> {
    await this.getIssue(key); // confirms the issue exists and is in this project before writing
    const c = await this.request<any>("POST", `/issue/${encodeURIComponent(key)}/comment`, { body: textToAdf(body) });
    return this.toComment(c);
  }
}
