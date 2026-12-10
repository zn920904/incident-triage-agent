// Shared types for documents and search results.

export const DOC_TYPES = ["runbook", "postmortem", "faq"] as const;
export type DocType = (typeof DOC_TYPES)[number];

// Slugs come from file names: lowercase words and digits joined by hyphens
export const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface Doc {
  slug: string; // file name without .md, unique across the knowledge base
  title: string;
  type: DocType;
  summary: string; // one or two sentences; from frontmatter or the first paragraph
  services: string[]; // owning or affected services, lowercase
  errorCodes: string[]; // HTTP statuses or error identifiers, e.g. "502", "ERR-429"
  tags: string[];
  related: string[]; // slugs of related docs, chosen by the author
  owner?: string;
  updated?: string; // ISO date (YYYY-MM-DD)
  path: string; // path relative to the docs root, e.g. runbooks/webhook-502-bad-gateway.md
  content: string; // Markdown body without frontmatter
}

export interface DocSummary {
  slug: string;
  title: string;
  type: DocType;
  summary: string;
  services: string[];
  errorCodes: string[];
  updated?: string;
  url?: string;
}

export interface SearchHit {
  doc: Doc;
  score: number;
  matchedFields: string[];
  matchedTerms: string[];
}
