# Progress: End-of-day sign-off digest

## Checklist

- [ ] Confirm the hourly sync is running again — the digest is noise until it is
- [ ] `src/notify/signoff-digest.ts`: pure rows → `{ send, subject, text, html }`
- [ ] Reader: attendance for the studio-local day (join `session`), sign-off rows, queue state
- [ ] Separate "not eligible" from "eligible but no sign-off row"
- [ ] CLI command, added to the `COMMANDS` list as well as the switch
- [ ] `SIGNOFF_DIGEST_TO` in schema, `.env.example`, RUNBOOK
- [ ] Scheduled workflow reusing `sync-run.yml`
- [ ] Tests, mutation-proved — the load-bearing one: conflating `pending` with `failed` must go red
- [ ] Docs in the same commit: ARCHITECTURE file tables, STATUS with its date

## Last step

Not yet started. PRD written 18 Dec 2026 with the two design questions already settled.

## Blockers

The hourly sync workflow is still disabled by hand. Shipping the digest before it is
re-enabled means mailing the same backlog every morning until it is ignored.

## Log

### 2026-12-18

- Task created, prompted by finding 259 `pending` lessons never emailed and the last
  genuine parent send dated 3 December — fifteen days that no existing channel reported.
- Settled from the codebase rather than guessed:
  - **Queue join, no new column.** `sync_queue.target_key` is `k_visit`
    (`pass.ts:1131`), and `lesson_signoff.k_visit` is unique (0070), so failure state
    joins one-to-one. Avoids the two-places-one-fact drift 0085 documents.
  - **"Attendance received" is sourceable** from the `attendance` table
    (`lesson-signoff.ts:528`), so received vs became-a-row are two honest numbers.
  - **`attendance` has no `dtl_start_local`** (0004:152) — the local day needs a join to
    `session`. An earlier draft of this task assumed the column; corrected before any
    code was written.
- Root cause of the invisible failure recorded: a failed send leaves the row `pending`
  with `sent_at` null (`lesson-signoff.ts:864`), so "never attempted" and "attempted and
  failed" are indistinguishable on the lesson row alone.
