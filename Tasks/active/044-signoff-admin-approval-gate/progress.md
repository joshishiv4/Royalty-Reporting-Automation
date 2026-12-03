# Progress: Admin approval gate

## Checklist
*Steps to reach the acceptance criteria. Add, reorder, or expand as work clarifies the plan.*

- [x] Confirm the scope against the real ticket — the PRD was reconstructed from memos
- [x] **Phase 1 (182)** Migration: `approved_at` / `approved_by`, the admin-gated `SECURITY DEFINER` setter, the `anon` revoke
- [x] **Phase 1** `SIGNOFF_REQUIRE_APPROVAL` in schema and config
- [x] **Phase 1** `processLessonSignoff` returns `awaiting-approval` and leaves the row `pending`
- [x] **Phase 1** The pass that sends approved-but-unsent lessons
- [x] **Phase 1** Prove the flag off is identical to today, by test
- [x] **Phase 2 (183)** Service: bearer-authed queue and send-now endpoints, re-checking at send time
- [x] **Phase 2** Portal: the queue page, its navigation entry, the admin-checked proxy routes
- [x] **Phase 2** Portal config: service URL and shared token, server-side only
- [ ] **Phase 3 (184)** "Awaiting approval" count in the month-end email and the sheet
- [ ] **Phase 3** RUNBOOK, DATA-MODEL, ARCHITECTURE, STATUS
- [ ] **Phase 3** Live end-to-end run, then a run with the flag off
- [ ] Mutation over each guarantee; verify in both repos

## Last step
*One line summary of where work paused. Updated whenever a session ends.*

Phases 1 and 2 (subtasks 182, 183) are code complete on `features/HRRAFEBAV-182` in both repositories, unapplied and unpushed. Next: subtask 184 — the "Awaiting approval" count in the report and the sheet, then a live run.

## Blockers
*Anything preventing progress. Empty when there are none.*

- ~~The scope wants confirming against the real ticket.~~ Read 3 Dec 2026. See the log for what the reconstruction got wrong.
- ~~The `no-parent` skip reason is missing from `lesson_signoff_skip_reason_check`.~~ Fixed by `0085` on 3 Dec 2026, **unapplied** — apply it before this queue goes anywhere near real lessons.
- `0084` is also unapplied.

## Log
*Append-only chronological record. Add an entry whenever a meaningful step completes,
a decision is made, or a blocker is encountered. Newest entries at the bottom.*

### 2026-12-03
- Task created. The studio has already been told the gate exists: a client update drafted the same day says "nothing is emailed until you've approved it", and that promise had no task, no code and no flag behind it.
- Confirmed nothing was built: no commit on any branch of either repo mentions approval, and both working trees are clean.
- Recorded that 042 removed an approval step nobody designed — `SIGNOFF_TO` meant the admin saw every link before forwarding it, and the sync now emails parents directly.

### 2026-12-03 — the real ticket, read
Found HRRAFEBAV-181 with subtasks 182 (the gate), 183 (the queue and endpoints) and 184 (visibility, docs, live run). The PRD had been reconstructed from memos; it has been rewritten from the ticket text. What the reconstruction got **wrong or missed**, recorded because the same guesses are tempting again:

- **It proposed a new `status` value for a held lesson.** The ticket says the opposite: subtask 184 requires DATA-MODEL to record "why approval is a column rather than a new status value". `pending` already means "written, not sent", so awaiting approval is `pending` **and** `approved_at is null`. A new status value would have meant a second migration to end a phase the ticket insists ends with a flag. This was the one structural error, and it would have been found at review, after the work.
- **It missed the report entirely.** Subtask 184 makes an "Awaiting approval" status and count in the month-end email and the Google Sheet a scope item and an acceptance criterion, because approval on every lesson means waiting lessons would otherwise be *absent* from the reports rather than visibly piling up.
- **It under-specified the queue row.** The ticket names the columns: student, date, time, teacher, course code, FI, parent's name and address, the Jotform link in a new tab, and Send. The reconstruction said "the student, the lesson, and who the form would go to".
- **It missed why the service owns the queue.** A link builder copied into the portal could drift from the one that sends, so the admin would approve a link that looks right while a different one is emailed — the one failure a review gate must not have.
- **It missed the ordering requirement.** Approval is written to the database *before* the service is called. A click that only fires an HTTP call is lost when the call fails.
- **It got the re-check right**, and the ticket confirms it in subtask 183: the send-now endpoint re-checks attended, mapped and may-sign, and must not trust that the caller checked.
- Out of scope per the ticket, and worth keeping out: bulk approve, filters and search. The phase is temporary; anything added is something to remove.

### 2026-12-03 — phase 1 built (subtask 182)
- `0086`: `approved_at` / `approved_by`, a partial index on the approved-and-unsent set, and `public.signoff_approve(uuid)`. **Unapplied**, as are `0084` and `0085`.
- `SIGNOFF_REQUIRE_APPROVAL` through `src/config/schema.ts` and `src/config/index.ts`, **on by default**.
- The gate inside `processLessonSignoff`, placed after the skip decision and after the recipient is resolved, so a held lesson is one the queue can show an address for and a lesson nobody can be sent is `skipped` rather than offered for release.
- `src/sync/lesson-signoff-approval.ts` and the `lesson_signoff_release` pass, registered in `jobs.ts` and both of `pass.ts`'s registries.
- 85 tests across `lesson-signoff-approval`, `lesson-signoff` and `config`; 1202 in the suite. Nine mutations red: the gate removed, the gate moved before the skip decision, the flag defaulted off, the seed dropping `approved_at`, the release dropping its approval check, each of the three send-time re-checks, and the `status=eq.pending` filter on the final update.

**A defect the tests found, worth recording.** The flag was declared in the schema and consumed by the sync but never read from the environment: `loadConfig` maps each sign-off setting by name and mine was missing. Typecheck was clean, every sync test passed, and `SIGNOFF_REQUIRE_APPROVAL=false` would have been silently ignored — every deployment holding forever with no way to turn the gate off, which is the exact promise the ticket makes. Caught only by the config test asserting that `false` turns it off. The lesson is that a flag needs a test at the config boundary, not just at the behaviour it gates.

**Decisions taken while building, beyond the ticket.** The release pass runs whether or not the gate is on, so a lesson approved while it was on still goes out after the setting changes. `signoff_approve` is idempotent and does not move `approved_at` on a second call, because the portal approves first and sends second and a retried click must not be an error. `approved_by` has no foreign key to `auth.users`, so the record of who released a child's form outlives the approver's account.

### 2026-12-03 — phase 2 built (subtask 183)

**Service.** `api/signoff-approval.ts`: `GET` returns the awaiting lessons,
`POST ?id=` emails one now. One route for both, for the reason `sync-job.ts`
gives for being one route for six jobs — two files are two copies of the same
auth, and the day one drifts is the day the send refuses a caller the queue
accepts. `awaitingApproval` in `lesson-signoff-approval.ts` builds each row's
link with `buildPrefillUrl`, the same builder the send uses.

**Portal.** `app/lib/signoff-service.ts` (never throws; every failure is a typed
reason), `app/api/v1/admin/signoff-queue/route.ts` (GET + POST),
`/admin/approvals`, `ApprovalQueue.tsx`, and a second rail entry — the shell's
`activeTab` now follows the URL instead of being hard-coded to `mapping`.

**The two guards are different things, and that is the thing to remember here.**
POST is guarded by the database: it calls `signoff_approve`, whose own
`app.current_is_admin()` refuses a non-admin, which is the shape every admin
write in the portal already has. GET cannot be — the queue comes over HTTP from
the service, which reads those lessons as service_role with **no RLS behind it**
— so `currentIsAdmin()` in the route and on the page is the only gate on a list
of children's lessons and their parents' addresses. Written on both, and said
plainly in both files, because this is the one place in the portal where
forgetting that check leaks data rather than returning an empty list.

**Decisions.** The approval is written before the service is called, so a POST
can answer `approved: true, sent: false` and that is not an error — the release
pass finishes it, and the page says "it will be emailed on the next pass" rather
than "failed". A 200 with `ok: false` is the service refusing that lesson and is
shown as itself (no longer attended, no longer a parent who may sign); a 502 is a
failure of the call and is not. Half-configured counts as unconfigured: a URL
with no token would produce a 401 that reads as "refused" rather than "somebody
has not finished the setup". Neither the URL nor the token is ever logged.

**Verified.** Sync: 1217 tests, lint/format/typecheck clean. Portal: 113 tests,
`next build` clean with `/admin/approvals` and `/api/v1/admin/signoff-queue` in
the route list. Twelve mutations red across the two halves — the bearer check
never refusing, the uuid check removed, a failed send reported 200, every refusal
collapsed to 500, the not-configured check removed, an error leaking its message,
a missing `require_approval` read as off, trailing slashes kept, a URL with no
token counted as configured, any 200 counted as sent, a 502 reported as a refusal
of the lesson, and the host and token put in the log.

**New settings, both halves unset by default.** `PORTAL_SERVICE_TOKEN` in the
service; `SIGNOFF_SERVICE_URL` and `SIGNOFF_SERVICE_TOKEN` in the portal. Unset
means the approvals page says so — and the gate still holds, because the approval
is recorded in the database and never travels over HTTP.

## 2026-12-03 — subtask 184: a backlog that is visible rather than merely absent

The report half of phase 3. Nothing new in the database: "Awaiting approval" is a
label derived from `status = 'pending' and approved_at is null`, exactly as the
PRD settled, and this is the code that derives it.

**The month-end email** (`src/sync/lesson-signoff-remind.ts`). `approved_at` joins
`ReportLesson` and `readMonth`'s select. `isAwaitingApproval` is exported and
tested on its own. Both emails — the short one with the sheet link and the full
list without it — gained an `awaiting` figure, a line, and in the full email a
section that lists the held lessons and says where to release them. The subject
names the approval backlog **first** when it is non-zero: it is the only figure in
that email somebody has to act on today, and the subject is the part read on a
phone.

**The sheet** (`src/sync/lesson-signoff-sheet.ts`). `statusOf` gained a fifth
value, checked **after** signed / skipped / not-attended and **before** Unsigned;
a blue of its own in `COLORS`; a reason in words; and the count in the header row.
A held lesson **keeps its form link** — the same prefilled link the parent will
get. That is not a convenience: an admin asked to approve something has to be able
to read it, and a second builder would be the drift the PRD rejects.

**The one real decision: the flag is a parameter, not something read from the row.**
Both `isAwaitingApproval` and `statusOf` take `requireApproval` and neither infers
it. With the gate OFF the identical row — `pending`, unapproved — is a send that
failed and is retried hourly. Labelling those "awaiting approval" would tell the
studio to go and press a button on a queue that is holding nothing, which is worse
than not reporting the status at all. It cost two widened signatures and five call
sites.

**Shown at zero, deliberately.** With approval required on every lesson, a backlog
is otherwise *absent* from the email and the sheet rather than visibly piling up,
and a cleared queue looks identical to a feature that is not running. "0" is the
sentence that says the queue is clear.

**Held lessons are not counted as unsigned**, and `lesson_signoff_report.unsigned_count`
is the figure the email showed — so while the gate is on, the month's stored
history does not record a missing signature nobody was ever asked for.

**Verified.** 24 new tests (41 in the report file, 35 in the sheet file). Eleven
mutations red: ignoring the flag in `isAwaitingApproval`, in `statusOf` and in
`reasonOf`; holding a lesson WL has un-attended; testing approval before WL
un-attendance in `statusOf`; counting held lessons as unsigned; hiding the line
and hiding the sheet count when the queue is clear; dropping the awaiting section
from the full email; a subject that never names the backlog; and no form link on a
held row. The existing report and sheet suites run with the flag `false` and are
unchanged — which is the acceptance criterion "with the flag off, behaviour is
exactly as task 042 left it", proven rather than read.

**Docs in this commit.** RUNBOOK: a new §7 section — what the admin does each day,
what the Send button actually guarantees (approval recorded, then delivery
attempted), and how the phase ends, with the two traps: drain the queue first,
because rows left `pending` go out on the next pass, and an empty value means ON.
DATA-MODEL: why the flag has to travel with the rows, and what `unsigned_count`
means while the gate is on. ARCHITECTURE: both file rows. STATUS, with its date.

**Blocked, and reported as blocked.** The live end-to-end run — attend a test
lesson, see it in the queue, press Send, watch a real email arrive, then turn the
flag off and watch automatic sending return. It needs `0084`, `0085` and `0086`
applied (`0085` first) and both services deployed with the two new settings.
Nothing in the repository can stand in for it, and inventing a substitute would be
worse than leaving the criterion open.
