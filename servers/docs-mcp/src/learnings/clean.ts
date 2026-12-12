// Cleans a note before it is stored: one line, no secrets, no personal data, no links, no mentions.
// This removes what is dangerous in any text. It cannot tell an instruction from a fact; review does that.

import { redactSecrets } from "../docs/redact.js";

const RULES: [RegExp, string][] = [
  [/<!(?:here|channel|everyone)(?:\|[^>]*)?>/gi, "(mention removed)"], // Slack-style broadcast tokens
  [/<[@#!][A-Z0-9][\w|.-]*>/g, "(mention removed)"], // Slack user, channel and subteam tokens: <@U123>, <#C123>
  [/(^|[^\w.])@(?:here|channel|everyone|all)\b/gi, "$1(mention removed)"],
  [/\bhttps?:\/\/\S+/gi, "(link removed)"],
  [/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, "[EMAIL]"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[IP]"],
  [/\+\d[\d ()-]{7,}\d|\(\d{3}\) ?\d{3}-\d{4}|\b\d{3}[ .-]\d{3}[ .-]\d{4}\b/g, "[PHONE]"], // not dates or versions
];

export function clean(text: string): string {
  let t = text.replace(/\s+/g, " ").trim(); // one line: a note can never start a second entry in the file
  t = redactSecrets(t).text;
  for (const [re, to] of RULES) t = t.replace(re, to);
  return t;
}
