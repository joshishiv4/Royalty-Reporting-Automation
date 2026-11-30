# Progress: Lesson sign-off report as a Google Sheet — one tab per month, updated hourly

## Checklist

- [ ] 1. User enables the Google Sheets API in the Google Cloud project and sets the `GOOGLE_SHEETS_API_HOST` GitHub secret; confirm the existing refresh token can write a sheet.
- [x] 2. Plan the pass, columns and month-end email change; go-ahead given ("implement", 30 Nov).
- [x] 3. Google Sheets client (`src/google/sheets.ts`) + shared Google login (`src/google/auth.ts`) + tests.
- [x] 4. A month's rows from `lesson_signoff` and `jotform_submission` (`monthSheetRows`, `readMonth`) + tests.
- [x] 5. New pass `lesson_signoff_report` writing the current and previous month's tabs, after the other sign-off passes.
- [x] 6. Month-end email: counts + tab link, falling back to the text list + tests.
- [x] 7. Docs: ARCHITECTURE, RUNBOOK, STATUS (no DATA-MODEL change: nothing new is stored).
- [x] 8. `npm run verify` green; 14 mutations red.
- [ ] 9. End to end against the test Drive.

## Last step

Code and docs done on `features/HRRAFEBAV-173`, uncommitted. Step 1 (Google setup) and step 9 need the user.

## Blockers

Step 1 needs the user (Google Cloud console and a GitHub secret).

## Log

### 2026-11-30

- Task created from the user's request: the month-end unsigned list should be a
  Google Sheet with one tab per month, not text in the email.
- Decisions confirmed by the user: tab updated every hourly sync; all lessons of
  the month with a status; month-end email = counts + tab link.
- Defaults chosen here, to confirm in review: spreadsheet found-or-created by the
  sync in the root folder (no setting, no migration); tab names in capitals like
  the month folders; the month-end email falls back to the text list if the sheet
  cannot be written.
- Built. Decisions made while building:
  - The month-end email moved from `lesson_signoff_remind` to the new
    `lesson_signoff_report` pass, which runs after the other four sign-off passes,
    so the email's link points at a tab this run already rewrote. The pass needs
    only the reminder settings; the sheet is optional inside it.
  - Google's token and request code moved out of `drive.ts` into `auth.ts`, shared by
    Drive and Sheets (one token per run). The Drive tests pass unchanged.
  - PDF links are Google's own `webViewLink`, read with one Drive listing per 20 FI
    folders - no Drive host in source, no migration to store links.
  - Values are written RAW: a WL name starting with "=" must not become a formula.
  - The tab is written first and the rows below cleared after, so it is never seen empty.
  - A new spreadsheet's lone default tab ("Sheet1") is renamed to the first month; a tab
    someone adds beside the month tabs is never touched.
- Not covered by a test: that `runLessonSignoffReportPass` throws on a sheet failure
  after sending (`runMonthReport`, which returns the failure, is tested).
- User asked for a properly formatted, structured sheet. Each tab is now a report:
  title, counts and update time; a frozen blue header with filter buttons; Status
  coloured green / amber / red; "Open PDF" and "Open form" links instead of addresses;
  fixed column widths; the non-matching submissions in their own section below the
  filtered table. The whole tab is written in ONE batchUpdate (clear filter and cells,
  write cells with formats, freeze, widths, filter, extra rows past 1,000), replacing
  the earlier values write + clear. 15 more mutations red.
- Row heights: `writeTabRequests` now ends with an `autoResizeDimensions` over the
  written rows, placed AFTER the column widths because a wrapped cell's height depends
  on them. This also pulls back a row left tall by a longer value last run, or dragged
  taller by a reader. 3 more mutations red (never fitted, fitted before the widths,
  only the first row fitted).
- The sample workbook in `resources/` carries a computed height per row, because Excel
  does not fit rows in a file written programmatically the way Google Sheets does.
