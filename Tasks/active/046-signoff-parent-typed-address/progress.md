# Progress: Map a parent who has no WellnessLiving profile — record a typed address in the portal

## Checklist

- [x] Ask the studio the open question: typed addresses, or a WL profile for every
      parent? **Answered 9 Dec 2026 — no profile needed.** Ian also asked that the
      parent's name be recordable, which needed `0089`.
- [x] Confirm the portal offers no typed path today. Read from the portal itself —
      it is `D:spin-dj-pathways`, a working directory of this session, so the
      task is buildable here after all. The save route states the omission in a
      comment of its own.
- [x] Migration `0089` — the typed name columns, the boundary constraint, and the
      three name-resolving functions.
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

`0089` written and the royalty-repo docs updated with it (9 Dec 2026). The portal
half — the lib validator, the save route, the panel and its tests — is next, in
`D:spin-dj-pathways`. Nothing is applied to any database yet.

## Blockers

- **`0089` is not applied anywhere**, and the portal half must not be deployed
  without it: the portal would write a name into columns that do not exist.
- Two repositories, so this cannot land as one commit.

## Log

### 2026-12-09
- Task created. Established from the migrations that no schema work is needed:
  `parent_email` (0075), its xor check constraint, 0083's per-student unique index
  on the folded address, the roster's `coalesce(pp.email, sp.parent_email)` state,
  0088's nullable `parent_first_name`, and 0079's grants are all already in place.
  The gap is `docs/SIGNOFF-ADMIN-GUIDE.md:59` — the page only offers parents
  "chosen from the search results, not typed in".

### 2026-12-09 (later)
- The studio answered: no WL profile per parent, and please record the name.
- `0089` written — two name columns permitted only where `parent_uid` is null,
  `student_parent_typed_name_check` enforcing that, and `signoff_parent_recipient`
  / `signoff_student_relations` / `app.signoff_roster_rows` falling back to the
  typed name after the `person` row. The two list functions also stop returning
  `''` for a nameless parent, which the portal had been rendering as a blank.
- Docs updated in the same commit: ARCHITECTURE's migration table, both
  `student_parent` sections of DATA-MODEL, STATUS (+ date). `SIGNOFF-ADMIN-GUIDE`
  and `SIGNOFF-QUICK-START` are named in the acceptance criteria but **no longer
  exist in the repo** — they were uncommitted and have been discarded since this
  task was written. Flagged rather than recreated.
