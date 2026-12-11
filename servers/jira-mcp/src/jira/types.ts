// Shared types for the Jira client layer. Tools depend on the JiraClient interface only,
// so the live HTTP client and the in-memory mock are interchangeable.

export const PRIORITIES = ["Highest", "High", "Medium", "Low", "Lowest"] as const; // Jira's default priority scheme
export type Priority = (typeof PRIORITIES)[number];

export interface SearchParams {
  text?: string; // free-text search across summary, description and comments
  status?: string; // exact workflow status name, e.g. "In Progress"
  priority?: Priority;
  label?: string;
  issueType?: string; // e.g. "Bug"
  unresolvedOnly?: boolean; // exclude issues in the Done status category
  maxResults: number;
}

export interface IssueSummary { // compact shape returned by search
  key: string;
  summary: string;
  issueType: string;
  status: string;
  priority: string | null;
  labels: string[];
  created: string;
  updated: string;
  url: string; // browse link for humans
}

export interface IssueComment {
  id: string;
  author: string | null; // display name only; no emails or account IDs
  created: string;
  body: string; // plain text converted from Atlassian Document Format
}

export interface IssueDetail extends IssueSummary {
  description: string;
  environment: string;
  assignee: string | null;
  comments: IssueComment[]; // most recent last, capped
  commentCount: number;
}

export interface CreateBugInput {
  summary: string;
  description: string;
  environment?: string;
  priority: Priority;
  labels: string[];
}

export interface JiraClient {
  readonly mode: "live" | "mock";
  search(params: SearchParams): Promise<{ issues: IssueSummary[]; jql: string }>; // jql is returned for transparency
  getIssue(key: string): Promise<IssueDetail>;
  createBug(input: CreateBugInput): Promise<IssueSummary>;
  addComment(key: string, body: string): Promise<IssueComment>;
  ping(): Promise<void>; // cheap authenticated call for health checks; throws JiraError when Jira is unreachable
}

// Typed error so tools can turn HTTP failures into clear, safe messages for the model
export class JiraError extends Error {
  constructor(
    message: string,
    readonly kind: "auth" | "forbidden" | "not_found" | "bad_request" | "rate_limited" | "unavailable" | "timeout",
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "JiraError";
  }
}
