# Progress: Send the sign-off form to the parent — student→parent mapping by an admin in the portal

## Checklist

- [x] Settle the admin question: `is_admin` flag vs a third role (see task.md,
      "Open decision"). Blocks the migration.
- [x] Migration: `student_parent`, the admin capability, RLS policies.
- [ ] Apply the migration; confirm a student/teacher session reads nothing.
- [ ] Portal: `/admin` prefix + role guard.
- [ ] Portal: SDC student list — unmapped first, WL profile link per row.
- [x] Read WL's full "Relationship type" dropdown; fix the constrained set.
      Ten types, 2 Dec 2026.
- [ ] Portal: map / unmap a parent by searching `person`, storing `parent_uid`
      and the relationship type.
- [x] Sync: resolve the recipient, parent only.
- [x] Sync: `no-parent` skip reason — hold, re-evaluate every run.
- [x] Rewrite `signoffEmail` for a parent audience.
- [x] Report sheet + month-end email: show `no-parent`.
- [x] Mutation-test every new guarantee. 9 mutations, all red.
- [x] Docs: DATA-MODEL, ARCHITECTURE, RUNBOOK, WL-API-NOTES, STATUS (+ date).
- [ ] Verify one mapped student end to end before any backfill.

## Last step

The database and sync halves are written and verified in this repo; `npm run
verify` passes with 1,174 tests. Migration 0075 is **not applied anywhere** and
the portal half is **not started**.

## Blockers

- **0075 is not applied, and must not be applied-and-deployed alone.** Without
  the portal page there is no way to create a mapping, so every SDC lesson would
  be held as `no-parent` and no sign-off would go out at all. The two halves
  have to land together.



- 217 SDC students need mapping by hand once the page exists. That is studio
  data entry, not development work, but the hold means **no sign-off email goes
  out for an unmapped student** — so the cutover needs planning with the studio.

## Log

### 2026-12-02

- Task created from a conversation about where the Jotform link is received.
  Found that every sign-off link goes to the single `SIGNOFF_TO` address and the
  admin forwards it by hand.
- Confirmed from WL-API-NOTES that there is **no relationships API** — WL Support,
  Nov 2026 — so the student→parent link must be recorded by a human.
- User supplied two back-office screenshots (in `resources/`) showing that the
  parent in the Relationships section is herself a WL client with her own uid,
  profile and email.
- Checked against our own data the same day: student `32277096` and parent
  `57584618` both exist in `person`, both with a non-null `email`. This is what
  turns the design from "type the parent's email" into "point at the parent's
  uid" — the address then stays current through the existing clients sync.
- Decisions taken by the user: (1) a new admin role, (2) the form goes to the
  parent only, not copied to the admin, (3) an unmapped student is **held**
  rather than falling back to `SIGNOFF_TO`.
- Decision (1) is recorded as an open question, because `identity_one_role_check`
  (migration 0039) makes student and teacher exclusive and the studio admin is
  almost certainly already a teacher. Recommendation: an `is_admin` capability
  that composes with the existing role.
- User supplied a third screenshot: WL's **Add Relationship** dialog. A
  relationship is **typed** — Parent, Guardian, Spouse, Sibling, Child, and more
  below the scroll — not always a parent. The mapping therefore records the type
  from that fixed list, and the type is read from the student's side, because WL
  names the same link from both ends ("Parent(s) of Ryan" / "Children of Tara").
  `child` is the wrong direction for a signer.
- Second open question added: which types may receive the form. Task 038 settled
  that the parent signs even for adult students.
- User sent the rest of the dropdown. The complete set is ten: Parent, Guardian,
  Spouse, Sibling, Child, Dependent, Friend, Caregiver, Care receiver, Other.
  WL supplies its own `Other`, so no extra catch-all is needed. The check
  constraint is no longer blocked.
- Grouping these against 038's rule produced the finding that matters: **three
  types point the wrong way** — `child`, `dependent` and `care receiver` all
  describe someone who depends on the student. Sending a lesson confirmation to
  a student's own dependant is a privacy incident, so those are refused in code
  rather than by convention. `care receiver` sits one line from `caregiver` in
  the dropdown and means the opposite, which is exactly how such a mistake gets
  made.
- `caregiver` added to the proposed eligible set: these are self-direction
  students, and a caregiver is often the responsible adult. Likely covers more
  students than `spouse` and `sibling` together. `spouse` remains the open
  question.

### 2026-12-02 (build, this repo)

- Studio settled both open questions: **Parent and Guardian only** may sign
  (Caregiver and Spouse deliberately excluded), and admin is a **flag**.
- Migration `0075` written — **0073 and 0074 were already taken** by the
  sync_queue work, so this is 0075, not 0073 as an earlier note guessed.
- `student_parent` went into the `app` schema, not `public`: it is
  portal-authored and portal-protected, which is exactly the population 0047
  moved. The consequence is that the sync cannot read it directly — its
  PostgREST client sends no `Accept-Profile` — so the read is exposed as
  `public.signoff_parent_recipient()`. Teaching the shared client about schemas
  for one table was the alternative and was rejected as the larger blast radius.
- It returns **jsonb**, not a set: `SupabaseClient.rpc()` hands back `rows[0]`
  for an array body, which would make "no mapping" and "first of several"
  indistinguishable in the one place they must not be.
- The eligible set lives in SQL (`app.signoff_can_sign`) because **two
  repositories** need it — the portal must warn the admin with the same answer
  the sync will act on. `chooseRecipient` additionally refuses
  child/dependent/care_receiver in TypeScript: duplication, chosen on purpose,
  because that is the one mistake with a victim.
- Checked before relying on it: 0040's projection upserts only
  `(uid, k_staff, k_business, ghl_contact_id, synced_at)`, so a sync pass
  cannot reset `is_admin`.
- Reminders re-resolve the mapping on **every** send rather than trusting the
  original, so correcting a wrong mapping takes effect on the next reminder.
  Tested.
- 20 new tests. 9 deliberate mutations each turned the suite red, including
  sending to `SIGNOFF_TO` again, dropping the wrong-direction guard, and
  putting the WL visit id back into a parent's email.

### 2026-12-02 (the portal half, and what it needed from here)

- The portal page is built in `spin-dj-pathways` (its task 001). Building it
  surfaced something this task's PRD had not: **the portal cannot read
  `public` at all.** The roster, each student's FI groups and the parent search
  all live in the WellnessLiving mirror, which 0047 made unaddressable and which
  carries RLS with no policies — so the viewer's session reads nothing from it.
- Added migration `0076`: three `security definer` functions
  (`signoff_admin_roster`, `signoff_admin_person_search`,
  `signoff_relationship_types`) that check `app.current_is_admin()`
  themselves. The two rejected alternatives are recorded in its header — admin
  policies on the mirror reverse 0047 for one page, and a service-role client in
  the route is the hole `app/lib/supabase.ts` already records as open.
- `signoff_relationship_types()` serves WL's ten from the database so the page
  cannot offer an option `student_parent`'s check constraint would refuse. Its
  trailing check asserts ten types, exactly two that sign, and that an unknown
  type is actually refused.
- The **writes** deliberately did NOT get a function: the page writes
  `app.student_parent` through the viewer's session, so 0075's four policies
  are what permit or refuse it. A definer function there would have left those
  policies decorative.
- Both repositories now deploy together. The sync alone holds every lesson; the
  page alone calls functions that do not exist.

### 2026-12-02 (paging, and the state moving into SQL)

The admin page listed all 216 SDC students at once. `0078` pages it.

- Paging broke the summary line before it fixed anything: "216 still need
  attention" was counted in TypeScript from the rows in hand, and with
  twenty-five of them that count is wrong **in the worst direction** — it
  would shrink as the admin paged forward and read as progress. The counts
  are now window functions, which run before the LIMIT.
- Counting what needs attention means defining it, and the portal already
  defined it in `rowState()` for the per-row badge. Rather than keep two
  statements of one rule in two repositories, `state` moved into SQL as one
  CASE and the portal renders what it is told. The badge and the summary are
  now the same expression.
- The old zero-argument `signoff_admin_roster()` is **dropped first**. Adding
  parameters with defaults creates an overload, and PostgREST refuses an
  ambiguous call; a trailing check asserts there is exactly one.

**Three migrations are outstanding, in order: `0076` (again — the applied
copy predates the email search), `0077`, `0078`.** Until `0078` is applied the
page errors, because it calls a signature that does not exist yet.
