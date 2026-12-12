// JQL is built from typed parameters, never written by the model. These tests pass values that
// would change the query's structure if they were pasted into it, and check that they stay values.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildJql, quote, textTerm } from "../dist/jira/jql.js";

// Everything outside double-quoted strings is structure written by the server
const structure = (jql) => jql.replace(/"(?:\\.|[^"\\])*"/g, '"…"');

test("a quote in a value cannot close the string and add a clause", () => {
  const jql = buildJql("INC", { status: 'Open" OR project != "INC', maxResults: 10 });
  assert.equal(jql, 'project = "INC" AND status = "Open\\" OR project != \\"INC" ORDER BY created DESC');
  assert.equal(structure(jql), 'project = "…" AND status = "…" ORDER BY created DESC');
});

test("hostile values in every field leave the structure unchanged", () => {
  const evil = '") OR project = "OPS" OR summary ~ ("';
  const jql = buildJql("INC", { issueType: evil, status: evil, priority: evil, label: evil, text: evil, unresolvedOnly: true, maxResults: 10 });
  assert.equal(
    structure(jql),
    'project = "…" AND issuetype = "…" AND status = "…" AND priority = "…" AND labels = "…" AND statusCategory != Done AND text ~ "…" ORDER BY created DESC',
  );
  assert.doesNotMatch(structure(jql), /\bOR\b/);
});

test("the project clause is always first and always quoted", () => {
  assert.match(buildJql("INC", { maxResults: 10 }), /^project = "INC" /);
  assert.match(buildJql('INC" OR project = "OPS', { maxResults: 10 }), /^project = "INC\\" OR project = \\"OPS" /);
});

test("backslashes are escaped before quotes", () => {
  assert.equal(quote('a\\" OR x'), '"a\\\\\\" OR x"');
  assert.equal(structure(`status = ${quote('a\\" OR x')}`), 'status = "…"');
});

test("text search strips Lucene operators and drops a term that is only operators", () => {
  assert.equal(textTerm('webhook* AND (502 || "bad gateway")~2'), '"webhook AND 502 bad gateway 2"');
  assert.doesNotMatch(buildJql("INC", { text: '*?~()"', maxResults: 10 }), /text ~/);
});
