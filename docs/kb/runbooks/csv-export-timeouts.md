---
title: "CSV export times out"
type: runbook
summary: "Large CSV exports exceed the 60 second request limit; move the export to the background job."
services: [reporting]
errorCodes: ["504"]
tags: [export, csv, timeout, reporting, troubleshooting]
related: [gateway-503-504-timeouts]
owner: reporting-team
updated: 2026-11-10
---

## Symptoms
- `Export to CSV` ends with a timeout for every user of a tenant.

## Diagnosis
1. Check the row count of the export; above 200,000 rows the synchronous export cannot finish in 60 s.
2. Check the reporting database for slow queries.

## Mitigation
- Enable `async_export` for the tenant: the file is emailed when ready.
- Add the missing index if a slow query is found.
