// Replaces values that look like credentials with <secret>. This is the last line of defence:
// the loader already refuses hidden files and links that leave the root, and redaction only
// recognises the shapes listed here, so a key in another format would pass through.

const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, // PEM private keys
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^\s"'`<>]+/g, // connection strings
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_]{8,}/g, // payment-processor keys
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key ids
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, // GitHub tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bATATT[A-Za-z0-9_=-]{20,}/g, // Atlassian API tokens
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWTs
];

export function redactSecrets(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const re of PATTERNS) {
    out = out.replace(re, () => {
      count++;
      return "<secret>";
    });
  }
  return { text: out, count };
}
