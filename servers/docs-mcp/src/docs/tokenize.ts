// Tokenizer shared by indexing and querying, so both sides see the same terms.
// Keeps error identifiers whole ("err-429", "5xx", "v2.3") and also emits their parts,
// so a query for "429" still matches a document that says "ERR-429".

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "if", "in", "into", "is", "it",
  "of", "on", "or", "our", "the", "their", "then", "this", "to", "was", "we", "what", "when", "with", "you", "your",
]);

const TOKEN = /[a-z0-9]+(?:[-_.][a-z0-9]+)*/g;

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().match(TOKEN) ?? []) {
    if (!STOPWORDS.has(raw)) out.push(raw);
    if (/[-_.]/.test(raw)) {
      for (const part of raw.split(/[-_.]/)) if (part && !STOPWORDS.has(part)) out.push(part);
    }
  }
  return out;
}

// Unique query terms in first-seen order
export const queryTerms = (text: string): string[] => [...new Set(tokenize(text))];
