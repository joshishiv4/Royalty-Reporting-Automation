# Progress: Map a parent who has no WellnessLiving profile — record a typed address in the portal

## Checklist

- [ ] Ask the studio the open question: typed addresses, or a WL profile for every
      parent? Blocks everything below — the answer decides whether the task exists.
- [ ] Confirm against the live portal that "Link parent" really offers no typed
      path today (read from the admin guide, not from the portal code, which lives
      in another repository).
- [ ] Portal: a typed-address option on the Link-parent flow, one-of-two enforced
      client-side.
- [ ] Portal: the stale-copy warning, and the mapping kind visible in the list.
- [ ] Verify the roster badge turns **Ready** for a typed row.
- [ ] Verify one typed-address student end to end: form sent, `Hello,` greeting,
      reminder follows the same address.
- [ ] Extend `supabase/checks/student_parent_isolation.sql` with a typed-address row.
- [ ] Mutation-test every new guarantee.
- [ ] Docs: SIGNOFF-ADMIN-GUIDE (Part A step 4 contradicts this today),
      SIGNOFF-QUICK-START, DATA-MODEL, STATUS (+ date).

## Last step

Not yet started. Written up 9 Dec 2026 after confirming the database half already
supports this and the portal UI is the only thing refusing it.

## Blockers

- **The open question is unanswered.** If the studio would rather create a WL
  profile for every parent, this task should be closed rather than built.
- The portal is a separate repository; nothing here can be verified from this one
  beyond the SQL and the sync's read.

## Log

### 2026-12-09
- Task created. Established from the migrations that no schema work is needed:
  `parent_email` (0075), its xor check constraint, 0083's per-student unique index
  on the folded address, the roster's `coalesce(pp.email, sp.parent_email)` state,
  0088's nullable `parent_first_name`, and 0079's grants are all already in place.
  The gap is `docs/SIGNOFF-ADMIN-GUIDE.md:59` — the page only offers parents
  "chosen from the search results, not typed in".
