# Progress: End-of-day sign-off digest

## Checklist

- [ ] Confirm the hourly sync is running again — the digest is noise until it is
- [x] `src/notify/signoff-digest.ts`: pure rows → `{ send, subject, text, counts }`
- [x] Reader: attendance for the studio-local day, sign-off rows, queue state
- [x] Separate "not eligible" from "eligible but no sign-off row"
- [x] CLI command, added to the `COMMANDS` list as well as the switch
- [x] `SIGNOFF_DIGEST_TO` in schema, `.env.example`, RUNBOOK
- [x] Scheduled workflow reusing `sync-run.yml`
- [x] Tests, mutation-proved — the load-bearing one: conflating `pending` with `failed` goes red
- [x] Docs in the same commit: ARCHITECTURE file tables, STATUS with its date
- [ ] Set `SIGNOFF_DIGEST_TO` in Vercel and GitHub — **after** the sync is back on

## Last step

Built and verified. 19 new tests, suite green at 1489 across 95 files. Run live
against 17 Dec: 1 signed, 1 held, 10 never sent, exit 0, nothing mailed because
`SIGNOFF_DIGEST_TO` is unset. Not deployed.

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

### 2026-12-18 (implementation)

- Built: `src/notify/signoff-digest.ts` (pure builder), `src/notify/signoff-day.ts`
  (the day's read and the send), `signoff:digest` CLI command, `SIGNOFF_DIGEST_TO`,
  and `.github/workflows/signoff-digest.yml` at 13:00 UTC reusing `sync-run.yml`.
- `eligibleGroupKey` exported from `lesson-signoff.ts` so the digest can tell an
  ineligible student from a lesson that went missing, rather than re-deriving the
  group and risking a second answer to the same question.
- `localDayWindowUtc` turns a studio day into a UTC range, because `attendance` has
  no local column. The offset is settled TWICE: Auckland on 27 Sep 2026 proves once
  is wrong by an hour, and that case is now a test. (Santiago, 6 Sep 2026, has no
  local midnight at all; the window then starts at the instant the day begins,
  which is the right answer for a boundary.)
- Mutation-proved, five, each red then restored:
  1. dead queue item reported as retrying → 2 tests red
  2. every `pending` lesson collapsed into "not sent" → 3 red
  3. lesson count substituted for an unavailable attendance figure → 1 red
  4. timezone offset settled once instead of twice → 1 red (Auckland)
  5. signed short-circuit dropped, so a dead filing item hides a signature → 3 red
- `npm run verify` green: 1489 tests, 95 files.
- Smoke-run against live data for 17 Dec: signed 1, held 1, not-sent 10,
  eligibleWithoutRow 0, `sent: false`, detail "SIGNOFF_DIGEST_TO is not set". The
  ten not-sent are the switched-off hourly sync, which is the point.
- NOT deployed. The recipient is unset everywhere on purpose; setting it before the
  sync is running again would mail the same backlog every morning.
