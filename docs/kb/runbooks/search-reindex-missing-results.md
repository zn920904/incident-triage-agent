---
title: "Search results missing after reindex"
type: runbook
summary: "Recently created records do not appear in search after a reindex; usually the reindex job stopped early or the alias still points to the old index."
services: [search]
errorCodes: []
tags: [search, reindex, elasticsearch, incident]
related: []
owner: search-team
updated: 2026-10-21
---

## Symptoms
- Records created after a given date are not searchable; older records are.

## Diagnosis
1. Check the last reindex job: did it finish, and how many documents did it write?
2. Check which index the `products` alias points to.
3. Compare document counts between the database and the index.

## Mitigation
- Re-run the reindex job from the last checkpoint.
- Point the alias at the new index once counts match.
