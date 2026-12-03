# Progress: Admin approval gate

## Checklist
*Steps to reach the acceptance criteria. Add, reorder, or expand as work clarifies the plan.*

- [x] Confirm the scope against the real ticket — the PRD was reconstructed from memos
- [x] **Phase 1 (182)** Migration: `approved_at` / `approved_by`, the admin-gated `SECURITY DEFINER` setter, the `anon` revoke
- [x] **Phase 1** `SIGNOFF_REQUIRE_APPROVAL` in schema and config
- [x] **Phase 1** `processLessonSignoff` returns `awaiting-approval` and leaves the row `pending`
- [x] **Phase 1** The pass that sends approved-but-unsent lessons
- [x] **Phase 1** Prove the flag off is identical to today, by test
- [ ] **Phase 2 (183)** Service: bearer-authed queue and send-now endpoints, re-checking at send time
- [ ] **Phase 2** Portal: the queue page, its navigation entry, the admin-checked proxy routes
- [ ] **Phase 2** Portal config: service URL and shared token, server-side only
- [ ] **Phase 3 (184)** "Awaiting approval" count in the month-end email and the sheet
- [ ] **Phase 3** RUNBOOK, DATA-MODEL, ARCHITECTURE, STATUS
- [ ] **Phase 3** Live end-to-end run, then a run with the flag off
- [ ] Mutation over each guarantee; verify in both repos

## Last step
*One line summary of where work paused. Updated whenever a session ends.*

Phase 1 (subtask 182) is code complete on `features/HRRAFEBAV-182` and unapplied. Next: subtask 183 — the two service endpoints and the portal queue page.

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
