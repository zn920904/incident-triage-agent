// In-memory document store: lookup, filtered BM25F search, listing and related-doc suggestions.
import { Bm25Index } from "./bm25.js";
import { queryTerms } from "./tokenize.js";
import { DOC_TYPES, type Doc, type DocSummary, type DocType, type SearchHit } from "./types.js";

const ERROR_CODE_BONUS = 1.5; // exact error-code match, e.g. query "502" and errorCodes ["502"]
const FRESHNESS_MAX = 0.5; // newest doc gets +0.5, a doc one year older gets +0
const DAY_MS = 86_400_000;

export interface SearchOptions {
  type?: DocType;
  service?: string;
  errorCode?: string;
  limit?: number;
  excludeSlugs?: string[];
}

export class DocStore {
  private bySlug: Map<string, Doc>;
  private index: Bm25Index;
  private newest: number; // newest "updated" date in the corpus, so freshness does not depend on the clock

  constructor(private docs: Doc[], private baseUrl?: string) {
    this.bySlug = new Map(docs.map((d) => [d.slug, d]));
    this.index = new Bm25Index(docs);
    this.newest = Math.max(0, ...docs.map((d) => Date.parse(d.updated ?? "") || 0));
  }

  get size(): number {
    return this.docs.length;
  }

  all(): Doc[] {
    return this.docs;
  }

  get(slug: string): Doc | undefined {
    return this.bySlug.get(slug);
  }

  url(doc: Doc): string | undefined {
    return this.baseUrl ? `${this.baseUrl}/${doc.path}` : undefined;
  }

  summarize(doc: Doc): DocSummary {
    const url = this.url(doc);
    return {
      slug: doc.slug,
      title: doc.title,
      type: doc.type,
      summary: doc.summary,
      services: doc.services,
      errorCodes: doc.errorCodes,
      ...(doc.updated ? { updated: doc.updated } : {}),
      ...(url ? { url } : {}),
    };
  }

  private freshness(doc: Doc): number {
    const t = Date.parse(doc.updated ?? "");
    if (!t || !this.newest) return 0;
    return FRESHNESS_MAX * Math.max(0, 1 - (this.newest - t) / (365 * DAY_MS));
  }

  search(query: string, opts: SearchOptions = {}): SearchHit[] {
    const terms = queryTerms(query);
    const rawQuery = query.toLowerCase();
    const exclude = new Set(opts.excludeSlugs ?? []);
    const code = opts.errorCode?.toLowerCase();
    const service = opts.service?.toLowerCase();

    const hits: SearchHit[] = [];
    for (const doc of this.docs) {
      if (exclude.has(doc.slug)) continue;
      if (opts.type && doc.type !== opts.type) continue;
      if (service && !doc.services.includes(service)) continue;
      if (code && !doc.errorCodes.some((c) => c.toLowerCase() === code)) continue;

      const { score, fields, terms: matched } = this.index.score(doc.slug, terms);
      if (score <= 0) continue; // nothing matched: not a result, whatever the boosts would add
      let total = score;
      const exact = doc.errorCodes.filter((c) => new RegExp(`(^|[^a-z0-9])${c.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9])`).test(rawQuery));
      if (exact.length) total += ERROR_CODE_BONUS;
      total += this.freshness(doc);
      hits.push({ doc, score: total, matchedFields: [...fields], matchedTerms: matched });
    }
    return hits.sort((a, b) => b.score - a.score || a.doc.slug.localeCompare(b.doc.slug)).slice(0, opts.limit ?? 10);
  }

  list(opts: { type?: DocType; service?: string } = {}) {
    const service = opts.service?.toLowerCase();
    const docs = this.docs.filter((d) => (!opts.type || d.type === opts.type) && (!service || d.services.includes(service)));
    const byType = Object.fromEntries(DOC_TYPES.map((t) => [t, docs.filter((d) => d.type === t).map((d) => this.summarize(d))]));
    const services: Record<string, number> = {};
    for (const d of docs) for (const s of d.services) services[s] = (services[s] ?? 0) + 1;
    return { total: docs.length, byType, services };
  }

  // Author-chosen related docs first, then padding from a BM25F search on the doc's own tags and services.
  // Padding drops tags that name a document type ("runbook") or appear in more than half of all docs
  // ("incident"), and keeps only hits that share a tag or service, so a stray word in a body is not enough.
  related(slug: string, limit = 3, excludeSlugs: string[] = []) {
    const doc = this.get(slug);
    if (!doc) return undefined;
    const skip = new Set([slug, ...excludeSlugs]);
    const results: (DocSummary & { source: "related" | "search" })[] = [];
    const missing: string[] = [];

    for (const r of doc.related) {
      const rel = this.get(r);
      if (!rel) { missing.push(r); continue; } // report broken links even when the limit is reached
      if (results.length >= limit || skip.has(rel.slug)) continue;
      results.push({ ...this.summarize(rel), source: "related" });
      skip.add(rel.slug);
    }

    const generic = (t: string) => (DOC_TYPES as readonly string[]).includes(t) || this.index.docFreq(t) > this.size / 2;
    const padTerms = [...new Set([...doc.tags, ...doc.services])].filter((t) => !generic(t));
    if (results.length < limit && padTerms.length) {
      const hits = this.search(padTerms.join(" "), { limit: this.size, excludeSlugs: [...skip] })
        .filter((h) => h.matchedFields.includes("tags") || h.matchedFields.includes("services"))
        .slice(0, limit - results.length);
      for (const h of hits) results.push({ ...this.summarize(h.doc), source: "search" });
    }
    return { results, missingRelated: missing };
  }
}
