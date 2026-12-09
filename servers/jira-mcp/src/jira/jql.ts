// Builds JQL from structured filters. The model never writes raw JQL: it passes typed
// parameters, and every value is escaped here. The project clause is always added, so a
// query can never read issues outside the configured project.

import type { SearchParams } from "./types.js";

// Quote a value for an exact-match clause (status = "In Progress")
export function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// Text search goes through Lucene; its operator characters cause JQL errors or surprising
// matches, so they are replaced with spaces before quoting.
export function textTerm(value: string): string {
  const cleaned = value.replace(/[+\-&|!(){}[\]^~*?:\\/"']/g, " ").replace(/\s+/g, " ").trim();
  return quote(cleaned);
}

export function buildJql(projectKey: string, p: SearchParams): string {
  const clauses = [`project = ${quote(projectKey)}`]; // always scoped to one project
  if (p.issueType) clauses.push(`issuetype = ${quote(p.issueType)}`);
  if (p.status) clauses.push(`status = ${quote(p.status)}`);
  if (p.priority) clauses.push(`priority = ${quote(p.priority)}`);
  if (p.label) clauses.push(`labels = ${quote(p.label)}`);
  if (p.unresolvedOnly) clauses.push(`statusCategory != Done`);
  if (p.text && textTerm(p.text) !== '""') clauses.push(`text ~ ${textTerm(p.text)}`);
  return `${clauses.join(" AND ")} ORDER BY created DESC`;
}
