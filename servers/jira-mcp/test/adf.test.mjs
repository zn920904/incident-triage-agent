// Tests for the ADF converter. Run with: npm test (builds first, then uses node:test against dist/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { adfToPlain, textToAdf } from "../dist/jira/adf.js";

const RUNBOOK = "https://github.com/zn920904/incident-triage-agent/blob/main/docs/kb/runbooks/webhook-502-bad-gateway.md";

test("URLs become text nodes with a link mark", () => {
  const doc = textToAdf(`Runbook: ${RUNBOOK}`);
  assert.deepEqual(doc.content[0].content, [
    { type: "text", text: "Runbook: " },
    { type: "text", text: RUNBOOK, marks: [{ type: "link", attrs: { href: RUNBOOK } }] },
  ]);
});

test("trailing punctuation stays outside the link", () => {
  const [, link, rest] = textToAdf("See https://example.com/a). Thanks").content[0].content;
  assert.equal(link.attrs, undefined);
  assert.equal(link.marks[0].attrs.href, "https://example.com/a");
  assert.equal(rest.text, "). Thanks");
});

test("several URLs on one line, text without URLs unchanged", () => {
  const nodes = textToAdf("a http://x.io b https://y.io/c?d=1 e").content[0].content;
  assert.deepEqual(nodes.map((n) => [n.text, n.marks?.[0].attrs.href]), [
    ["a ", undefined], ["http://x.io", "http://x.io"], [" b ", undefined], ["https://y.io/c?d=1", "https://y.io/c?d=1"], [" e", undefined],
  ]);
  assert.deepEqual(textToAdf("no links here").content[0].content, [{ type: "text", text: "no links here" }]);
});

test("text -> ADF -> text round-trips, including links and line structure", () => {
  const body = `Triage note\n\nRunbook: ${RUNBOOK}\n\nSteps:\n1. Filter by tenant_id.\n2. Check https://status.example.com.`;
  assert.equal(adfToPlain(textToAdf(body)), body);
});
