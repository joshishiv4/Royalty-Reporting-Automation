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
- [x] Portal: a typed-address option on the Link-parent flow, one-of-two enforced
      client-side and refused again at the route, sharing one validator.
- [x] Portal: the stale-copy warning, and the mapping kind visible in the list.
- [ ] Verify the roster badge turns **Ready** for a typed row. Needs `0089` applied.
- [ ] Verify one typed-address student end to end: form sent, greeted by the typed
      name, reminder follows the same address. Needs `0089` applied and the portal
      deployed.
- [x] Extend `supabase/checks/student_parent_isolation.sql` with a typed-address row.
      Four fixtures, isolation split by kind, and a section H for the name.
- [x] Mutation-test every new guarantee. Eight mutations on the validator and the
      receipt, all eight red, file restored.
- [x] Docs: DATA-MODEL (both `student_parent` sections), ARCHITECTURE (migration
      table + the checks row), STATUS (+ date). SIGNOFF-ADMIN-GUIDE and
      SIGNOFF-QUICK-START **no longer exist** — see the log.

## Last step

Both halves written and committed on `features/HRRAFEBAV-187` in both
repositories (9 Dec 2026). `npm run verify` passes in each — 1,294 tests here,
118 in the portal's mapping suite plus a clean build.

**Nothing has touched a database.** `0089` has never been executed, so every SQL
assertion in this task is unverified: the migration's own guards, the extended
isolation check, and whether the three replaced functions even parse. That is
the next step and it needs somebody's go-ahead, not more code.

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

### 2026-12-09 (portal half)
- Portal: `readyTypedParent` / `typedAddressProblem` / `typedParentReceipt` in
  `app/lib/signoff-mapping.ts`, shared with the route so a hand-rolled request
  cannot store what the panel would refuse. The validator is deliberately loose —
  shape, never content — and a test pins the `gmial.com` case so tightening it
  later is a decision rather than a tidy-up.
- The panel offers the typed path from the "Nobody matched" dead end and from a
  standing link, since an admin working down a list of addresses already knows WL
  has no profile for those people. One flag drives it, so no reachable screen has
  both a chosen WL client and a typed address.
- `SIGNOFF-ADMIN-GUIDE.md` and `SIGNOFF-QUICK-START.md` are named in the
  acceptance criteria and **are not in the repository** — they were uncommitted
  when this task was written and have since been discarded. Not recreated: that
  is a separate decision about whether the studio wants those guides at all.
- Noted in passing, not fixed: the portal's `npm run lint` script calls
  `next lint`, which Next 16 removed. Unrelated to this task.
