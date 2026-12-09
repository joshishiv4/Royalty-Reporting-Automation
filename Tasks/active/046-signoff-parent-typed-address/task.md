---
id: 046
title: Map a parent who has no WellnessLiving profile — record a typed address in the portal
status: active
priority: high
depends_on: [042, 043]
created: 2026-12-09
ticket: none — asked for directly while reading the student→parent mapping rules
---

# Map a parent who has no WellnessLiving profile — record a typed address in the portal

## Goal

An admin can record a student's parent or guardian who is **not** a WellnessLiving
client, by typing their email address, and that student's lessons stop being held
as `no-parent`. From then on the sign-off form and its reminders go to that typed
address.

WL has no relationships API (WL Support, Nov 2026) and — more to the point here —
WL's Relationships section cannot even *display* a relationship to someone with no
client profile. A parent who never transacted themselves (a second parent, a
grandparent, a guardian paying by cheque) exists nowhere in WL. Today that student
can never be mapped, so every one of their lessons is held forever and no sign-off
is ever collected. `parent_email` was added in 0075 for exactly this case and
nothing has ever written it.

## Scope

**The portal repository.** The database half is already built and needs no
migration:

| Already there | Where |
|---|---|
| `parent_email` column, and a check constraint making `parent_uid`/`parent_email` mutually exclusive | `0075_student_parent_signoff_recipient.sql:142,167` |
| Per-student uniqueness on `lower(btrim(parent_email))`, so a typed row joins the several-relations model and can hold `is_recipient` | `0083_student_parent_several_relations.sql:114` |
| Roster state resolves `coalesce(pp.email, sp.parent_email)`, so a typed row reads **Ready**, not **unreachable** | `0083:346` |
| The sync's read returns the typed address, with `parent_first_name` null | `0083:244`, `0088` |
| `insert/update/delete` granted to `authenticated` under portal RLS | `0079_student_parent_grants.sql:42` |

So the work is:

- On the Mapping page's "Link parent" flow, offer a second way to identify the
  parent — a typed email address — alongside the existing
  `signoff_admin_person_search` picker. Exactly one of the two, mirrored in the UI
  so the check constraint is never how the admin finds out.
- Relationship type is unchanged: `app.signoff_can_sign()` stays the single source
  (Parent and Guardian sign; child, dependent and care_receiver refused; anything
  else saves and holds).
- A typed row takes part in the several-relations model as an equal: eligible for
  `is_recipient` under 0083's default rule, removable per person.
- Say plainly on the page that a typed address is **a copy WellnessLiving does not
  own**, and therefore goes stale silently — the admin is taking on a maintenance
  burden a `parent_uid` mapping does not carry. Prefer the search; type only when
  WL has nobody to point at.
- Make the kind of each mapping visible afterwards, so a stale typed address is
  findable deliberately rather than discovered as a form nobody received.

**One migration IS needed, for the name only** (`0089`, 9 Dec 2026). A typed
mapping could not carry a name: 0088 resolves the greeting's first name live from
`public.person`, and a typed parent has no `person` row. So
`parent_first_name` / `parent_last_name` go on `app.student_parent`, permitted
only where `parent_uid` is null — which is the one place 0088's "never hold a
second copy of a WL-owned name" cannot apply, because WL has never held it.
`student_parent_typed_name_check` keeps that boundary. Nothing else needs a
migration: the address, its uniqueness, the roster state and the grants are all
already there.

## Out of scope

- **Creating a WellnessLiving client for the parent.** That is WL data entry and a
  different decision — see the open question; if the studio prefers it, this task
  should be closed rather than built.
- Editing a typed address in place, as a first cut. Remove-and-re-add is acceptable
  if it keeps the recipient rule honest.
- Backfilling the 217 SDC students. Studio data entry, tracked with 042.
- Anything to do with `SIGNOFF_ALLOW_TEST_RECIPIENT`. A different mechanism (see
  Constraints).

## Acceptance criteria

- [ ] An admin can save a Parent relationship with a typed address for a student
      with no WL-profiled parent, and that student's roster badge becomes **Ready**.
- [ ] A sync pass picks that student up: `signoff_parent_recipient()` returns the
      typed address with `parent_first_name` null, and the email greets `Hello,` —
      never `Hello ,`, never the literal placeholder.
- [ ] The UI refuses both-at-once and neither-at-all before the write; the check
      constraint violation is never surfaced to the admin.
- [ ] Two typed addresses differing only in case or surrounding whitespace are one
      relationship, not two — 0083's index enforces it, and the page reports it as
      a clear message rather than a 500.
- [ ] A student, a teacher and an anonymous session each still read **zero** rows:
      `supabase/checks/student_parent_isolation.sql` extended to create and assert
      on a typed-address row.
- [ ] Every new guarantee mutation-tested — break it, confirm the suite goes red,
      restore.
- [ ] Docs updated **in the same commit**: `docs/SIGNOFF-ADMIN-GUIDE.md` Part A
      step 4 (which currently states the opposite — "chosen from the search
      results, not typed in"), `docs/SIGNOFF-QUICK-START.md`, the `student_parent`
      section of `docs/DATA-MODEL.md` (`parent_email` is no longer theoretical),
      and `docs/STATUS.md` with its date.

## The open question, answered 9 Dec 2026

**The studio does not have to create a WellnessLiving profile per parent.** Ian
asked whether that step was necessary and sent a list of addresses. It is not:
0075 built the typed fallback for exactly this, and only the portal screen
insisted on an existing WL client.

He also asked for the parent's **name** to be recordable alongside the address,
which the schema could not hold — see the scope note below. That is now part of
this task.

## Constraints & notes

- `parent_email` is `varchar(255)` on `app.student_parent` but `text` in the read
  functions' return shapes. Don't tighten either on a hunch.
- **A typed mapping can never carry a name** (0088). `app.student_parent` has no
  name column and must not get one: the name belongs to `person`, which the
  client-profile sync keeps current. The nameless greeting is the designed
  behaviour, not a gap to fill.
- `SIGNOFF_ALLOW_TEST_RECIPIENT` is a per-lesson override, emphatically **not** a
  mapping. Don't let the two blur in the UI — null there means "the mapped parent,
  resolved fresh", and that is load-bearing (`docs/DATA-MODEL.md:1431`).
- The eligible-signer set lives in SQL because two repositories need the same
  answer (`docs/DATA-MODEL.md:2146`). Do not retype the rule in the portal.

## Resources

None yet. Add the studio's answer to the open question here once it arrives.
