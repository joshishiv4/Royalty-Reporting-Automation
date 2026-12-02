---
id: 042
title: Send the sign-off form to the parent — student→parent mapping by an admin in the portal
status: backlog
priority: high
depends_on: [038, 040]
created: 2026-12-02
---

# Send the sign-off form to the parent — student→parent mapping by an admin in the portal

## Goal

The parent receives the Jotform sign-off link directly, instead of the studio admin
receiving every link and forwarding it by hand. The parent of an SDC student is
recorded once, by an admin, in the portal; from then on every sign-off email and
every reminder for that student goes to that parent.

Why: task 038 shipped with one recipient, `SIGNOFF_TO` — "the one address every
sign-off link is emailed to (the studio admin, for now)" (RUNBOOK §
lesson sign-off). The admin then forwards each one. That is the manual step the
whole sign-off automation was meant to remove, and it is the only step left.

Why it was not built in 038: **WellnessLiving has no relationships API.** WL
Support (George, Nov 2026) confirmed the profile's Relationships section is
UI-only; no endpoint returns it and no credential level unlocks it. Seven paths
were probed and all 404 (WL-API-NOTES, "Client groups, visit status,
relationships and webhooks"). So the parent link cannot be synced and must be
recorded by a human who can read it in the WL back office.

## The measured fact this design rests on

**A parent in WL's Relationships section is themself a WL client, with their own
`uid`, their own profile, and an email we already hold.**

Confirmed from the back office, 2 Dec 2026 (`resources/`): student Ryan Deegan
(`uid 32277096`, SDC Clients + EEDA) shows "Parent(s) of Ryan → Tara Deegan";
Tara Deegan is `uid 57584618` with her own Overview page. Checked against our
own database the same day — both rows exist in `person` with a non-null `email`.

So the admin does **not** type an email address. They record *which WL client is
the parent*, and the email is read from `person.email`, which the existing
`clients` sync already keeps current. An email typed into the portal would be a
second copy of a value WL owns, and it would go stale silently the first time a
parent changes their address in WL.

## Scope

### Database (this repo, `supabase/migrations/`)

- One new migration, next number after `0072`.
- New table `student_parent`: the mapping, keyed by the student's `uid`.
  - `uid` (student, PK, FK → `person`), `parent_uid` (FK → `person`, nullable),
    `parent_email` (nullable fallback), `relationship_type`, `mapped_by`
    (identity id), `mapped_at`, `note`.
  - **`relationship_type` is a constrained set, not free text.** WL's Add
    Relationship dialog offers exactly ten types, read in full from the dropdown
    on 2 Dec 2026 (`resources/wl-relationship-types.png` and `-2.png`):
    **Parent, Guardian, Spouse, Sibling, Child, Dependent, Friend, Caregiver,
    Care receiver, Other.** The column mirrors that list with a check
    constraint. WL supplies its own `Other`, so no extra catch-all is needed.
    Free text would let the same relationship be spelled three ways and make the
    signer rule below unenforceable.
  - **Direction is part of the meaning.** On the student's profile WL shows
    "Parent(s) of Ryan → Tara", and on the parent's "Children of Tara → Ryan" —
    the same link, named from each end. The stored type is always read **from the
    student's side**: `parent` means "this person is the student's parent".
    **Three of the ten types describe someone who depends on the student rather
    than someone responsible for them — `child`, `dependent` and
    `care receiver`.** Those are the wrong direction for a signer and must never
    be treated as one. This is not a quibble: `care receiver` reads as caring
    language and sits one line from `caregiver` in the same dropdown, while
    meaning its exact opposite.
  - Check constraint: **exactly one** of `parent_uid` / `parent_email` is set.
    `parent_uid` is the normal case; `parent_email` covers a parent who has no WL
    client profile at all, which the Relationships section cannot show.
  - Written only by the portal. The sync reads it and never writes it.
- Admin capability on `identity` — see "Open decision" below.
- RLS: parent names and emails are client PII. Only an admin may read or write
  `student_parent`. A student or teacher session reads nothing.

### Portal (`D:\spin-dj-pathways`, separate repo, same Supabase project)

- New admin section with its own role guard, following the shape of
  `app/lib/require-role.ts` and `app/lib/role.ts`.
- A page listing the SDC-group students, **unmapped first**, each row showing:
  student name, WL uid, FI group(s), mapped parent (name + email, or "not
  mapped"), and a link to `https://app.wellnessliving.com/rs/profile.html?uid=<uid>`
  that opens the WL profile in a new tab.
- Map action: the admin opens the WL profile, reads the Relationships section,
  and records the parent — by searching our own `person` rows for that parent by
  name or uid, so the stored value is a `uid`, not typed text — **and picks the
  relationship type from the same list WL shows**, so the portal row reads the
  same as the back office.
- Picking a type that cannot sign (see the open decision below) is allowed and
  recorded, but the page says plainly that no form will be sent for it. Silently
  accepting a mapping that will never send is how a student goes quiet for a
  month without anyone noticing.
- Unmap / re-map, with `mapped_by` and `mapped_at` updated.

### Sync (this repo, `src/sync/lesson-signoff*.ts`)

- Resolve the recipient per lesson: `student_parent.parent_uid → person.email`,
  else `student_parent.parent_email`.
- **Hold when there is no mapping, or when the mapped relationship cannot sign.**
  New skip reason `no-parent`, alongside the existing
  `'no-fi' | 'multiple-fi' | 'missing-detail'` in `lesson-signoff.ts`.
  Nothing is sent. The lesson is re-evaluated every run, so mapping the parent
  releases it automatically — exactly how `no-fi` already behaves.
- **Parent only.** The sign-off email and its reminders go to the parent and are
  not copied to `SIGNOFF_TO`.
- Rewrite the body of `signoffEmail` for a parent audience. Today it reads "A
  lesson needs a signature on the Student Lesson Confirmation Form" and is
  addressed to staff.
- Report: `no-parent` lessons appear in the sheet and in the month-end email with
  their own status, next to the existing no-FI / two-FI rows.

### Docs (same commit, per CLAUDE.md)

- `DATA-MODEL.md` — the new table and why the mapping is a `uid` and not an email.
- `ARCHITECTURE.md` — the new file(s) and the migration table.
- `RUNBOOK.md` — how an admin maps a parent; what `no-parent` means; that
  `SIGNOFF_TO` is now admin reports only.
- `WL-API-NOTES.md` — the measured fact above: a relationship parent is a WL
  client with their own uid and email, even though the relationship itself has no
  endpoint.
- `STATUS.md` + its date.

## Out of scope

- Any attempt to read the relationship from WL. There is no endpoint, and
  `Wl\Family\Relation\RelationModel`'s POST/DELETE **create and delete real
  relationships** — never probe those (WL-API-NOTES).
- The WL custom-field route (staff-only *Parent/Guardian Email* on the profile),
  proposed as open question 5 in task 038. Rejected here: it needs staff to
  re-type an address that WL already holds on the parent's own profile, and it
  cannot be verified by us.
- Giving parents a portal login. They receive email only.
- Changing who receives the **admin** emails — the month-end report, the
  missing-PDF alert and the no-longer-attended flag all still go to `SIGNOFF_TO`.
- Backfilling mappings for the 217 SDC students. That is studio data entry, done
  through the page this task builds.

## Acceptance criteria

- [ ] An admin can open the portal, see every SDC student with unmapped ones
      first, open each student's WL profile from that row, and record the parent.
- [ ] The admin records the relationship type from the same fixed list WL shows,
      and the portal row reads the same as the WL back office.
- [ ] A mapped student's sign-off email goes to the parent's address, read from
      `person.email` and not stored a second time.
- [ ] A relationship type that cannot sign is recorded, is held rather than sent,
      and the page says so at the moment it is saved.
- [ ] A student with no mapping is **held**: no email, no reminder, a `no-parent`
      row in the report. Mapping the parent releases it on the next run, with no
      manual step.
- [ ] `SIGNOFF_TO` receives no sign-off links or reminders, and still receives
      the month-end report, the missing-PDF alert and the no-longer-attended flag.
- [ ] A student or teacher session cannot read `student_parent` — proven by a
      test, the way `supabase/checks/portal_auth_isolation.sql` proves the others.
- [ ] Every new guarantee is proven by mutation: break it, the suite goes red,
      restore (CLAUDE.md).
- [ ] `npm run verify` passes in both repos; docs updated in the same commit.

## Open decision — admin as a flag, not a third role

The instruction was "a new admin role". The portal's role model makes that
ambiguous, and it needs settling before the migration is written.

`identity` carries `student_id` and `teacher_id` with
`constraint identity_one_role_check check (student_id is null or teacher_id is null)`
— "a teacher is a person WL marks with the staff profile type and EVERYONE ELSE
is a student. Those are exclusive, so holding both roles is a bug rather than a
case" (migration 0039).

The studio admin is staff ("OPERATIONS SPIN DJ" in the back office), so they
almost certainly already hold the **teacher** role. A third *exclusive* role would
force a choice between being an admin and being a teacher.

**Recommendation: `is_admin boolean` on `identity`**, a capability that composes
with the existing role, plus an `/admin` prefix guard in the portal. This leaves
`identity_one_role_check` untouched. The alternative — dropping that constraint to
allow a third role — reverses a decision made deliberately in 0039 and would need
its own reasoning recorded.

Needs confirming with the user before the migration is written.

## Open decision — which relationship types may receive the form

The full list is now known (ten types, read from the dropdown 2 Dec 2026). Task
038 settled who signs: **"The parent, even for adult (22+) students."** Against
that rule the ten fall into three groups.

| Group | Types | Proposal |
|---|---|---|
| **Sends** | `parent`, `guardian` | The signer 038 named, and the same role under another name. |
| **Never sends — wrong direction** | `child`, `dependent`, `care receiver` | These describe someone who depends on the **student**. Sending a lesson confirmation to a student's own child or dependant is a privacy incident, not a misconfiguration. Refuse in code, not by convention. |
| **Studio decides** | `spouse`, `sibling`, `caregiver`, `friend`, `other` | Real relationships that may or may not be an acceptable signer. Not an engineering call. |

**`caregiver` is the one worth deciding first.** These are self-direction
students, and a paid or family caregiver is often exactly the responsible adult
who signs. If the studio accepts it, it likely covers more students than `spouse`
and `sibling` together. It is also the type most easily confused with `care
receiver`, which must never send.

**Recommendation: `parent`, `guardian` and `caregiver` send.** Everything else is
recorded and held as `no-parent`, visible in the report. A type that cannot sign
is not an error — it is a mapping the studio still wants on file — but it must
never quietly produce no email.

**Still to settle:** whether `spouse` sends for an adult student with no parent,
guardian or caregiver on file. If it does not, those students are held
indefinitely and need the `parent_email` fallback instead. Confirm before the
migration, since the eligible set belongs in the schema's comment alongside the
check constraint.

## Constraints & notes

- **Two repos, one database.** Migrations live here (`supabase/migrations/`);
  the portal has no `supabase/` directory and reads the same project. The portal
  change cannot land before the migration is applied.
- **Real email to real people.** Today every sign-off email lands on one studio
  address. After this change they reach parents, and a wrong mapping sends a
  child's lesson details to the wrong household. The first live run wants a
  deliberate check — hold `SIGNOFF_START_DATE` or verify a single mapped student
  end to end before the backfill.
- **`person.email` can be the student's own address.** In the sample, student and
  parent share `meech34@yahoo.com`. That is fine — it is still the address the
  parent reads — but it means "student has an email" must never be mistaken for
  "parent is mapped". The hold is on the **mapping**, not on the address.
- Existing sign-off behaviour to preserve: `SIGNOFF_GROUP` ("SDC Clients") selects
  who needs a sign-off; `chooseFi` picks the FI; two FIs or none already hold the
  lesson. This adds a third hold of the same kind.
- `member_group_member` is replaced whole on every sync and has no FK to `person`
  (migration 0070 header). `student_parent` is portal-authored and must **not**
  be swept by any sync replace.

## Resources

- `resources/wl-student-relationships.png` — WL back office, student Ryan Deegan
  (uid 32277096). Shows Client Groups (SDC Clients, EEDA) and the Relationships
  section, "Parent(s) of Ryan → Tara Deegan". This is the screen the admin reads
  when mapping.
- `resources/wl-relationship-types.png` — WL's **Add Relationship** dialog, 2 Dec
  2026, top of the "Relationship type" dropdown: Parent, Guardian, Spouse,
  Sibling, Child. Evidence that a relationship is typed rather than always a
  parent. Also visible: "All transactions for this account paid by", a billing
  setting this task does not touch and which is **not** the FI.
- `resources/wl-relationship-types-2.png` — the rest of the same dropdown:
  Dependent, Friend, Caregiver, Care receiver, Other. Together the two shots give
  the complete set of ten the check constraint is built from.
- `resources/wl-parent-profile.png` — the parent, Tara Deegan (uid 57584618), with
  her own Overview, her own email and "Children of Tara → Ryan Deegan". Evidence
  that a parent is a full WL client whose email we already hold.
