# Progress: Several relationships per student, with one receiving the sign-off

## Checklist
*Steps to reach the acceptance criteria. Add, reorder, or expand as work clarifies the plan.*

### Database (migration 0083)
- [x] Re-key `app.student_parent` on a surrogate `id`, moving the existing rows rather than recreating them
- [x] Unique `(uid, parent_uid)` and unique `(uid, lower(btrim(parent_email)))`, each where the column is not null
- [x] Partial unique index on `(uid) where is_recipient` — at most one recipient per student
- [x] Check constraint: `is_recipient` only where `app.signoff_can_sign(relationship_type)`
- [x] Backfill: every existing row becomes a relationship, and the recipient where its type can sign
- [x] `signoff_parent_recipient(uid)` returns the `is_recipient` row — **shape unchanged**, so the sync is untouched
- [ ] `signoff_admin_roster(...)` reports the recipient's state plus a relationship count
- [x] Admin-gated setter to move the recipient flag
- [x] Insert default: a `parent` row for a student with no recipient takes the flag
- [x] Revoke `anon` by name from anything new in `public`, and assert it (the 0080 lesson)

### Portal
- [x] Panel lists every relationship, each with its own Remove
- [x] Search / dropdown / Save move below the list and add to it
- [x] Roster row shows **the recipient** plus `+N` for the others; one relationship shows no count
- [x] Choose which relationship receives
- [x] Removing the recipient leaves the student held — no silent promotion

### Docs and proof
- [x] Correct 0075's header, DATA-MODEL and ARCHITECTURE, which all say one row per student
- [ ] Every guarantee proven by mutation; `npm run verify` passes in both repos

## Last step
*One line summary of where work paused. Updated whenever a session ends.*

0083 is applied to dev and the page is in real use. Three corrections from first use are in (Close button, no badges, no stale warning). Still unobserved: a sign-off email actually reaching the flagged recipient.

## Blockers
*Anything preventing progress. Empty when there are none.*

None. Note that `0076` (re-run), `0080`, `0081` and `0082` were still unapplied to the dev database as of 2 Dec 2026 — 0083 assumes they are applied, so apply them first.

## Log
*Append-only chronological record. Add an entry whenever a meaningful step completes,
a decision is made, or a blocker is encountered. Newest entries at the bottom.*

### 2026-12-02
- Task created, after the studio asked for several relationships per student (2 Dec 2026).

### 2026-12-03
- `features/HRRAFEBAV-178` merged to `dev` in both repos (sync PR #61, portal PR #28), so `dev` now carries migrations 0075–0082 and the admin page. Branch `features/HRRAFEBAV-181` cut from `dev` in both repos, upstream deliberately unset so a bare `git push` cannot reach `dev`.
- Moved to active.
- Wrote `0083`: surrogate key, two duplicate-relationship indexes, the one-recipient partial unique, the can-sign check, the backfill, the default-recipient trigger, `signoff_student_relations()`, `signoff_set_recipient()`, and guards over permanent invariants only.
- **Decision taken, worth confirming:** the studio’s "the mail send to relationship type is parent" is implemented as a default over **any** type `signoff_can_sign()` accepts, not the literal `parent` alone — otherwise a guardian-only student is recorded, eligible, and still waiting forever on a second action the page gives no reason to perform.
- Corrected 0075’s header, table comment and uid comment, plus DATA-MODEL and ARCHITECTURE. 0075 is "safe to re-run", so a stale comment there would have been *reinstated on the table* by a re-run rather than merely left wrong.
- Portal: `RelationshipRow`, `relationship_count` on `RosterRow`, `relationshipMore()`, `recipientOf()`, `removalLeavesNoRecipient()`. 95 tests, five mutations red — one exposed a missing case where the recipient is already gone and removing a sibling must not warn.
- Sync repo: 1174 tests, lint and typecheck clean. Portal: 95 tests, typecheck and build clean. **0083 is unapplied and has never run against a database.**
- Portal UI: `RelationshipList`, the panel rewired around it, and the roster row showing the recipient plus `+N`.
- API: PUT became an **insert** (the upsert’s conflict target was the student, which is why recording the father deleted the mother); DELETE takes an `id` rather than a `uid`, which would now remove every relationship a student has; PATCH moves the recipient through `signoff_set_recipient` in one request; GET reads the list when the panel opens.
- Dropped `recipientOf()` from the foundation commit — the server flattens the recipient onto the roster row and flags it in the list, so nothing called it. A tested export that nothing calls is still dead code.
- Portal: 92 tests, four mutations red, typecheck and build clean. Sync: 1174 tests, lint and typecheck clean.
- **Not done:** 0083 unapplied, so no acceptance criterion is verified against real data; there is no DOM test harness in the portal, so the markup itself is untested.

### 2026-12-03 (later)
- 0083 applied to dev along with 0076 (re-run), 0080, 0081 and 0082. The guards run on apply, so the key move, the one-recipient index, the can-sign check and the `anon` revokes are proven rather than argued.
- Observed on `/admin`: a student holding two relationships, the roster row showing the recipient with `+1`, the panel listing both.
- Corrections from first real use: Close beside Save link (reversing the "Done" removal — the name was the problem, not the position), both badges removed, and the stale warning fixed. It is computed from the dropdown alone, so saving a spouse left "lessons will be held" under a green "saved as Spouse".
- **Still not observed:** a lesson sign-off emailing the flagged recipient. `signoff_parent_recipient()` keeps its shape and the sync was untouched, but that is an argument rather than a measurement.
