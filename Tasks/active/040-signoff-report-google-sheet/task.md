---
id: 040
title: Lesson sign-off report as a Google Sheet — one tab per month, updated hourly
status: active
priority: medium
depends_on: [038]
created: 2026-11-30
---

# Lesson sign-off report as a Google Sheet — one tab per month, updated hourly

## Goal

The studio can open one Google Sheet and see every SDC lesson of a month with its
sign-off status — signed, unsigned or not sent — instead of reading a plain-text
list in an email. At month end the admin gets a short email that links to that
month's tab, and the sheet itself is what can be passed on.

Why: today the month-end report (`monthReportEmail`, `lesson-signoff-remind.ts`)
is a text list in the email body, frozen when it is sent (November's went out
29 Nov 2026 with 25 unsigned). It cannot be sorted, filtered or forwarded as a
document, and a lesson signed after it was sent still shows as unsigned there.

## Decisions (confirmed by the user, 30 Nov 2026)

| Question | Answer |
|---|---|
| Filled once at month end, or kept current? | **Updated every hourly sync.** The tab always shows the current state. |
| Which lessons? | **All lessons of the month**, each with a status, not only the unsigned ones. |
| Month-end email? | **Short: counts + a link to that month's tab.** No long list in the email. |

## Scope

- **One spreadsheet**, e.g. "Lesson sign-offs", in the studio's Drive under
  `GOOGLE_DRIVE_ROOT_FOLDER_ID` (next to the month folders), using the Google login
  the Drive filing already uses. Found or created by the sync itself and tagged
  (as filed PDFs are tagged), so nobody has to create or configure it.
- **One tab per month**, named as the folders are spelled: "NOVEMBER 2026". Created
  the first time a month has a lesson.
- **One row per lesson** of that month (`lesson_signoff`, by the lesson's local
  date), sorted by date and time. Columns (draft, adjust in review):

  | Column | From |
  |---|---|
  | Lesson date, Time | `dtl_start_local` |
  | Student, Teacher | `student_name`, `teacher_name` |
  | Course code, FI | `course_code`, `fi_title` |
  | Status | Signed / Unsigned / Not sent |
  | Reason | why not sent (`skip_reason`: no FI, two FIs, missing detail) |
  | Form emailed | `sent_at` |
  | Reminders sent | `reminder_count` |
  | Signed | `signed_at` |
  | PDF | link to the filed Drive PDF (`drive_file_id`), once filed |
  | Form link | the prefilled Jotform link, for unsigned lessons only |

  Plus, below the lessons or on the same tab, submissions that did not sign a
  lesson (mismatch, unknown lesson, no signature), as the email lists them today.
- **Updated every hourly sync**: the current month's tab, and the previous month's
  for as long as it still changes (late signatures after month end). The tab is
  rewritten from the database each time, so a hand edit is overwritten — the
  database stays the source of truth.
- **Month-end email** (same timing as today: 09:00 studio time the day before the
  last day, once per month, `lesson_signoff_report`) becomes: counts (unsigned /
  not sent) and the link to that month's tab.
- **Fallback:** if the sheet cannot be written, the month-end email carries today's
  text list instead, so the report never goes missing.
- New Google Sheets client beside `src/google/drive.ts` (same OAuth token, same
  rules: host from config, never in source; errors name the path, never the host).
- Tests with mutation checks; docs in the same commits: ARCHITECTURE (new module,
  sync flow), DATA-MODEL if anything is stored, RUNBOOK (Google setup step below),
  STATUS.

## Out of scope

- Sending the sheet or a file to anyone other than `SIGNOFF_TO`, or to parents.
- Writing back from the sheet (edits in the sheet change nothing in the system).
- Phase 4, the month-end merged PDF per student and FI (task 038).
- Sharing settings: the sheet inherits the root folder's sharing; nothing is
  shared by the sync.
- A per-student summary tab (could follow; not asked for).

## Acceptance criteria

- [ ] After an hourly sync, the spreadsheet exists in the root folder with a tab
      for the current month listing every lesson of that month, one row each,
      with the columns above and the correct status.
- [ ] A lesson signed after month end shows as Signed on the next sync, on the
      previous month's tab.
- [ ] Running the sync twice in a row leaves the sheet identical (no duplicate
      rows, tabs or spreadsheets).
- [ ] The month-end email is short — counts and a working link to that month's
      tab — and is sent once per month, as today.
- [ ] With the sheet unreachable, the month-end email still goes out, with the
      text list.
- [ ] No host appears in source; credentials are redacted from logs as today.
- [ ] `npm run verify` green; each new guarantee mutation-checked.
- [ ] Tested end to end against the test Drive with a real month of lessons.

## Constraints & notes

- **Google setup (one step for the user):** enable the **Google Sheets API** in the
  same Google Cloud project as the Drive API (RUNBOOK §1, phase 3). The existing
  refresh token has the full `drive` scope, which the Sheets API accepts, so no new
  token should be needed — to confirm at the first live call.
- New setting expected: `GOOGLE_SHEETS_API_HOST` (`sheets.googleapis.com`), as every
  host is configuration here.
- Expected to need no migration: the spreadsheet is found by its tag in Drive and
  tabs by name. If storing its id turns out simpler, that is a migration and goes
  into DATA-MODEL.
- The sheet holds student names, as the filed PDFs already do; it lives in the same
  Drive, under the same access.
- Where it runs: a new pass (e.g. `lesson_signoff_sheet`) after `lesson_signoff_sync`,
  `lesson_signoff_check` and `lesson_signoff_file` (`after` in `FULL_SYNC_WAVES`),
  and the month-end email moves to after the sheet update so its link points at
  current data. To be settled in the plan before code.
- Live data, 30 Nov 2026: November has 25 unsigned lessons and 0 not sent.

## Resources

- None yet.
