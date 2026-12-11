// In-memory stand-in for Jira, used when no credentials are configured. It mirrors the
// three seed bugs in the real INC project so demos and tests work offline. State resets on restart.

import { buildJql } from "./jql.js";
import { JiraError, type CreateBugInput, type IssueComment, type IssueDetail, type IssueSummary, type JiraClient, type SearchParams } from "./types.js";

const DONE = new Set(["Done"]); // statuses in the Done category

export class MockJiraClient implements JiraClient {
  readonly mode = "mock" as const;
  private issues = new Map<string, IssueDetail>();
  private nextNumber = 7; // the real project already has INC-1..INC-6
  private commentSeq = 1;

  constructor(private readonly projectKey: string) {
    const seed = (n: number, summary: string, priority: string, status: string, environment: string, description: string, created: string) => {
      const key = `${projectKey}-${n}`;
      this.issues.set(key, {
        key, summary, issueType: "Bug", status, priority, labels: [], created, updated: created,
        url: `mock://jira/browse/${key}`, description, environment, assignee: null, comments: [], commentCount: 0,
      });
    };
    seed(4, "Login timeout for tenant A", "High", "To Do", "prod / tenant-a", "Users of tenant A see 504 after 30s on /login", "2026-12-08T20:44:00.000-0600");
    seed(5, "Payment API returns 500 intermittently", "Highest", "In Progress", "prod / all tenants", "~5% of POST /payments fail since deploy v2.3", "2026-12-08T20:45:00.000-0600");
    seed(6, "Search results missing after reindex", "Medium", "To Do", "prod / tenant-b", "Products added after 12/01 not searchable", "2026-12-08T20:46:00.000-0600");
  }

  private summaryOf(i: IssueDetail): IssueSummary {
    const { description, environment, assignee, comments, commentCount, ...summary } = i;
    return summary;
  }

  async search(p: SearchParams) {
    const words = (p.text ?? "").toLowerCase().split(/\W+/).filter(Boolean); // approximate Jira's text search
    const matches = [...this.issues.values()]
      .filter((i) => !p.status || i.status === p.status)
      .filter((i) => !p.priority || i.priority === p.priority)
      .filter((i) => !p.label || i.labels.includes(p.label))
      .filter((i) => !p.issueType || i.issueType === p.issueType)
      .filter((i) => !p.unresolvedOnly || !DONE.has(i.status))
      .filter((i) => {
        const hay = [i.summary, i.description, ...i.comments.map((c) => c.body)].join(" ").toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .sort((a, b) => b.created.localeCompare(a.created));
    return { issues: matches.slice(0, p.maxResults).map((i) => this.summaryOf(i)), jql: buildJql(this.projectKey, p) };
  }

  async ping(): Promise<void> {} // always reachable

  async getIssue(key: string) {
    const issue = this.issues.get(key);
    if (!issue) throw new JiraError(`Issue ${key} does not exist or you do not have permission to see it.`, "not_found");
    return structuredClone(issue); // callers cannot mutate stored state
  }

  async createBug(input: CreateBugInput) {
    const key = `${this.projectKey}-${this.nextNumber++}`;
    const now = new Date().toISOString();
    const issue: IssueDetail = {
      key, summary: input.summary, issueType: "Bug", status: "To Do", priority: input.priority, labels: input.labels,
      created: now, updated: now, url: `mock://jira/browse/${key}`,
      description: input.description, environment: input.environment ?? "", assignee: null, comments: [], commentCount: 0,
    };
    this.issues.set(key, issue);
    return this.summaryOf(issue);
  }

  async addComment(key: string, body: string): Promise<IssueComment> {
    const issue = this.issues.get(key);
    if (!issue) throw new JiraError(`Issue ${key} does not exist or you do not have permission to see it.`, "not_found");
    const comment = { id: String(10000 + this.commentSeq++), author: "Mock User", created: new Date().toISOString(), body };
    issue.comments.push(comment);
    issue.commentCount++;
    issue.updated = comment.created;
    return comment;
  }
}
