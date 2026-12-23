---
name: youtrack-via-repo-c
description: |
  Hosted-friendly YouTrack actions via Repo C internal-execute (no direct YouTrack token).
  Use for YouTrack issues and commands from Railway/Slack, or to report logged hours by author, project, client, and issue.
metadata: {"clawdbot":{"requires":{"env":["CIA_URL","EXECUTOR_SECRET"]}}}
---

# YouTrack via Repo C (hosted-safe)

## When to use this skill

Use this skill **instead of** the direct `youtrack` REST skill when running hosted (Railway / Slack), or whenever direct YouTrack API tokens are not available.

This path calls **Repo C** `/functions/v1/internal-execute` which performs the YouTrack action server-side.
It uses Lane A authentication: `Authorization: Bearer $EXECUTOR_SECRET` plus
`X-Tenant-Id`. Do not send a consumer `X-API-Key` or Supabase anon key.

## Tenant selection

- Prefer the tenant from the job/session context when available.
- If unclear, default to `leadscore` for now (per current deployment convention).

## Commands

### Read an issue

```bash
node workspace/scripts/youtrack-via-repo-c.mjs issues.get \
  --issueId TGA-293 \
  --tenant-id "$DEFAULT_TENANT_ID"
```

### Create an issue

Run:

```bash
node workspace/scripts/youtrack-via-repo-c.mjs issues.create \
  --projectId 0-97 \
  --summary "Test: Edge bot can create issues in AI Gift" \
  --description "Created through Repo C from hosted agent" \
  --tenant-id leadscore
```

### Apply YouTrack command(s) to an issue

Examples:

```bash
node workspace/scripts/youtrack-via-repo-c.mjs commands.apply \
  --issueId AIGIFT-2 \
  --query "Assignee EdgeBot State Backlog" \
  --tenant-id leadscore
```

```bash
node workspace/scripts/youtrack-via-repo-c.mjs commands.apply \
  --issueId AIGIFT-2 \
  --query "Sprint {Sprint 155}" \
  --tenant-id leadscore
```

### Report logged time

Use `reports.timeSummary` for totals by author, project, and issue. Pass the
project short name and inclusive work dates in `YYYY-MM-DD` form. Omit the author
filter for all people. Use `--author <login>` for one person. Resolve relative
dates such as “last month” against the requester's local calendar.

```bash
node workspace/scripts/youtrack-via-repo-c.mjs reports.timeSummary \
  --project EXAMPLE --startDate 2026-01-01 --endDate 2026-01-31 \
  --tenant-id "$DEFAULT_TENANT_ID"
```

For a billing breakdown, cross-tab by client and author from the raw entries.
Use the Mac workspace wrapper at `/Users/rastakit/tga-workspace/tools/youtrack-via-repo-c.js`
with the same action arguments when working locally through the shared bridge.

```bash
node workspace/scripts/youtrack-via-repo-c.mjs workItems.list \
  --project EXAMPLE --startDate 2026-01-01 --endDate 2026-01-31 \
  --top 100 --skip 0 \
  --fields 'id,date,duration(minutes),author(id,login,fullName),issue(idReadable,project(shortName)),type(name)' \
  --tenant-id "$DEFAULT_TENANT_ID"
```

- For billing periods, use the project-scoped global work-item list. The
  issue-scoped route does not forward date or author filters. Advance `skip`
  by the number of entries returned and continue until the endpoint returns
  an empty page. Verify project and work-date boundaries and check for
  duplicate work-item IDs. The summary's default cap is 1,000 entries and
  reaching its cap does not establish completeness.
- Group by the work item's author ID or login and include the person's display
  name. Add integer minutes and convert to hours after aggregation. Reconcile
  entry counts and minutes with the summary when it covers the same data.
- Attribute each project to its confirmed client. For a shared project, use an
  approved issue-level client field or mapping and flag unmapped entries.
  Preserve issue keys for audit and flag missing work types when relevant.
  Report logged hours and apply the client's approved billable-time rules
  before stating invoice hours. Keep individual work-item notes out of
  client-facing summaries unless requested and authorized.

## Notes on “add to board”

Most agile boards are query-based; “add to board” is typically achieved by setting a field the board query depends on (commonly `Sprint`).
