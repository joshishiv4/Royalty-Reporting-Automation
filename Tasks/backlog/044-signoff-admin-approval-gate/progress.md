# Progress: Admin approval gate

## Checklist
*Steps to reach the acceptance criteria. Add, reorder, or expand as work clarifies the plan.*

- [ ] Confirm the scope against the real ticket — the PRD was reconstructed from memos
- [ ] Migration: `approved_at` / `approved_by`, the held status, the admin-gated setter, the `anon` revoke
- [ ] `SIGNOFF_REQUIRE_APPROVAL`, default on; `processLessonSignoff` holds instead of emailing
- [ ] The pass that sends approved-but-unsent lessons, re-checking attendance, mapping and signer
- [ ] Service: bearer-authed queue and send-now endpoints
- [ ] Portal: the approval queue page and its admin-checked proxy routes
- [ ] Prove the flag off is identical to today, by test
- [ ] Mutation over each guarantee; `npm run verify` in both repos

## Last step
*One line summary of where work paused. Updated whenever a session ends.*

Not started. Written 3 Dec 2026 from memos drafted in the task 041 fork session; the ticket behind those memos has not been read here.

## Blockers
*Anything preventing progress. Empty when there are none.*

- The scope wants confirming against the real ticket before code is written.
- The `no-parent` skip reason is missing from `lesson_signoff_skip_reason_check` (see STATUS, 3 Dec 2026). That blocks 042 on its own and should land first, or this queue will list lessons the sync cannot write.

## Log
*Append-only chronological record. Add an entry whenever a meaningful step completes,
a decision is made, or a blocker is encountered. Newest entries at the bottom.*

### 2026-12-03
- Task created. The studio has already been told the gate exists: a client update drafted the same day says "nothing is emailed until you've approved it", and that promise had no task, no code and no flag behind it.
- Confirmed nothing was built: no commit on any branch of either repo mentions approval, and both working trees are clean.
- Recorded that 042 removed an approval step nobody designed — `SIGNOFF_TO` meant the admin saw every link before forwarding it, and the sync now emails parents directly.
