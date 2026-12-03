# Progress: Several relationships per student, with one receiving the sign-off

## Checklist
*Steps to reach the acceptance criteria. Add, reorder, or expand as work clarifies the plan.*

### Database (migration 0083)
- [ ] Re-key `app.student_parent` on a surrogate `id`, moving the existing rows rather than recreating them
- [ ] Unique `(uid, parent_uid)` and unique `(uid, lower(btrim(parent_email)))`, each where the column is not null
- [ ] Partial unique index on `(uid) where is_recipient` — at most one recipient per student
- [ ] Check constraint: `is_recipient` only where `app.signoff_can_sign(relationship_type)`
- [ ] Backfill: every existing row becomes a relationship, and the recipient where its type can sign
- [ ] `signoff_parent_recipient(uid)` returns the `is_recipient` row — **shape unchanged**, so the sync is untouched
- [ ] `signoff_admin_roster(...)` reports the recipient's state plus a relationship count
- [ ] Admin-gated setter to move the recipient flag
- [ ] Insert default: a `parent` row for a student with no recipient takes the flag
- [ ] Revoke `anon` by name from anything new in `public`, and assert it (the 0080 lesson)

### Portal
- [ ] Panel lists every relationship, each with its own Remove
- [ ] Search / dropdown / Save move below the list and add to it
- [ ] Roster row shows **the recipient** plus `+N` for the others; one relationship shows no count
- [ ] Choose which relationship receives
- [ ] Removing the recipient leaves the student held — no silent promotion

### Docs and proof
- [ ] Correct 0075's header, DATA-MODEL and ARCHITECTURE, which all say one row per student
- [ ] Every guarantee proven by mutation; `npm run verify` passes in both repos

## Last step
*One line summary of where work paused. Updated whenever a session ends.*

Branch `features/HRRAFEBAV-181` cut from `dev` in both repos; reading 0075 and 0082 before writing the migration.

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
