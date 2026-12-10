// BM25F ranking: BM25 with per-field weights and length normalization.
// Compared with plain term-frequency scoring it adds:
//  - IDF: a term found in most documents (e.g. "incident") is worth almost nothing,
//    a rare term (e.g. "sso") is worth a lot;
//  - saturation (k1): the tenth occurrence of a word adds far less than the first;
//  - length normalization (b): long documents do not win just by containing more words.
import { tokenize } from "./tokenize.js";
import type { Doc } from "./types.js";

type Field = "title" | "errorCodes" | "tags" | "services" | "summary" | "content";

// w = field weight, b = length normalization strength (0 for short list fields)
export const FIELDS: Record<Field, { w: number; b: number }> = {
  title: { w: 5, b: 0.3 },
  errorCodes: { w: 4, b: 0 },
  tags: { w: 3, b: 0 },
  services: { w: 3, b: 0 },
  summary: { w: 2, b: 0.5 },
  content: { w: 1, b: 0.75 },
};
const K1 = 1.2;
const FIELD_NAMES = Object.keys(FIELDS) as Field[];

interface Entry {
  tf: Record<Field, Map<string, number>>; // term counts per field
  len: Record<Field, number>; // tokens per field
}

const fieldText = (d: Doc): Record<Field, string> => ({
  title: d.title,
  errorCodes: d.errorCodes.join(" "),
  tags: d.tags.join(" "),
  services: d.services.join(" "),
  summary: d.summary,
  content: d.content,
});

export class Bm25Index {
  private entries = new Map<string, Entry>(); // keyed by slug
  private df = new Map<string, number>(); // documents containing each term in any field
  private avgLen = {} as Record<Field, number>;
  readonly size: number;

  constructor(docs: Doc[]) {
    this.size = docs.length;
    const totals = Object.fromEntries(FIELD_NAMES.map((f) => [f, 0])) as Record<Field, number>;
    for (const d of docs) {
      const text = fieldText(d);
      const entry = { tf: {}, len: {} } as Entry;
      const terms = new Set<string>();
      for (const f of FIELD_NAMES) {
        const counts = new Map<string, number>();
        const tokens = tokenize(text[f]);
        for (const t of tokens) {
          counts.set(t, (counts.get(t) ?? 0) + 1);
          terms.add(t);
        }
        entry.tf[f] = counts;
        entry.len[f] = tokens.length;
        totals[f] += tokens.length;
      }
      for (const t of terms) this.df.set(t, (this.df.get(t) ?? 0) + 1);
      this.entries.set(d.slug, entry);
    }
    for (const f of FIELD_NAMES) this.avgLen[f] = docs.length ? totals[f] / docs.length || 1 : 1;
  }

  // Number of documents that contain the term in any field
  docFreq(term: string): number {
    return this.df.get(term) ?? 0;
  }

  // Robertson–Sparck Jones IDF, kept positive with the +1 inside the log
  idf(term: string): number {
    const n = this.df.get(term) ?? 0;
    return Math.log(1 + (this.size - n + 0.5) / (n + 0.5));
  }

  score(slug: string, terms: string[]): { score: number; fields: Set<Field>; terms: string[] } {
    const e = this.entries.get(slug);
    const fields = new Set<Field>();
    const hit: string[] = [];
    let score = 0;
    if (!e) return { score, fields, terms: hit };
    for (const term of terms) {
      let tfTilde = 0; // weighted, length-normalized frequency across fields
      for (const f of FIELD_NAMES) {
        const tf = e.tf[f].get(term) ?? 0;
        if (!tf) continue;
        const { w, b } = FIELDS[f];
        tfTilde += (w * tf) / (1 - b + (b * e.len[f]) / this.avgLen[f]);
        fields.add(f);
      }
      if (tfTilde > 0) {
        score += (this.idf(term) * tfTilde * (K1 + 1)) / (tfTilde + K1);
        hit.push(term);
      }
    }
    return { score, fields, terms: hit };
  }
}
