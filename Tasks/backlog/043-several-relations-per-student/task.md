---
id: 043
title: Several relationships per student, with one receiving the sign-off
status: backlog
priority: high
depends_on: [042]
created: 2026-12-02
---

# Several relationships per student, with one receiving the sign-off

## Goal

An admin can record **every** relationship WellnessLiving shows for a student —
two parents, a guardian, a caregiver — rather than only one, and exactly one of
them receives the lesson sign-off form.

## Why this reverses a decision, and why that is now right

Migration 0075 made `app.student_parent.uid` the primary key, deliberately: "A
student may have two parents in WL. A sign-off has one recipient. The primary
key on `uid` forces the studio to choose which parent signs rather than letting
this code guess."

That reasoning was about **the recipient**, and it is still correct. What it got
wrong was conflating the recipient with the record: because only one row could
exist, recording the father meant deleting the mother. The studio asked for both
(2 Dec 2026), which is the right ask — WL shows several relationships and the
portal should mirror what WL shows.

So the fix is to separate the two facts the primary key was carrying at once:
**who is related to this student**, which may be several, and **who receives the
form**, which is exactly one.

## The studio's rule

> "The mail send to relationship type is parent."

Taken literally that is ambiguous in two cases this schema has to answer:

- **Two rows of type `parent`** — mother and father, both recorded. Literal
  reading gives two recipients.
- **A `guardian` and no `parent`** — the studio already decided (2 Dec 2026)
  that Parent **and** Guardian may sign, so a guardian-only student must not be
  held forever.

So the rule becomes a **default**, not the mechanism: the recipient is an
explicit flag, and saving a `parent` sets it automatically when nothing else
holds it. That honours the instruction in the common case and gives the studio a
way to answer the two cases above without this code guessing — the same
principle 0075 was defending.

## Scope

### Database

- `app.student_parent` keyed by a surrogate `id`, not by `uid`.
  - Unique `(uid, parent_uid)` where `parent_uid` is not null — one row per
    (student, person), so the same parent cannot be recorded twice.
  - Unique `(uid, lower(btrim(parent_email)))` where `parent_email` is not null,
    for the typed-address case.
  - **Partial unique index on `(uid) where is_recipient`** — at most one
    recipient per student, enforced rather than trusted.
  - Check: `is_recipient` only on a row whose type `app.signoff_can_sign()`
    accepts. A sibling cannot be made the recipient by an UPDATE that forgets.
- `public.signoff_parent_recipient(uid)` returns the row where `is_recipient`,
  not "the row".
- `public.signoff_admin_roster(...)` reports the recipient's state as now, and
  additionally how many relationships the student has, so the page can say
  "2 relationships, Tara receives".
- An admin-gated setter to move the recipient flag.
- The automatic default: inserting a `parent` row for a student with no
  recipient sets `is_recipient`.
- **Migrate the existing rows**: every current row becomes a relationship, and
  becomes the recipient if its type can sign.

### Portal

Specified by the studio, 2 Dec 2026:

**In the panel — a list, each row with its own Remove link.** Today "Remove
link" is one button for the student's single mapping. With several, removal has
to name which one, so it moves onto each row of the list. The search, the
relationship dropdown and Save link stay below the list and add to it.

**In the roster row — one relation plus a count.** The row shows one and, when
there are more, says how many others: `Ryan Deegan · Parent  +2`.

**The one shown is THE RECIPIENT**, not the first or the newest. The Parent
column answers one question — where does this student's sign-off go — and
showing a sibling or a caregiver there because they happened to be recorded
first would answer it wrongly while looking perfectly reasonable.

Also:

- Add a relationship without closing the panel (already true since `0081`).
- Choose which relationship receives.
- Removing one leaves the others. Removing **the recipient** leaves the student
  held, with no silent promotion of whoever remains — the sign-off address is
  not a thing to infer.
- The count is a count, not a link: `+2` tells the admin to open the row, which
  is where the list already is.

### Sync

- Nothing, if `signoff_parent_recipient()` keeps its contract. **That is the
  test**: the recipient resolution and the `no-parent` hold should not need to
  know that several rows now exist.

## Out of scope

- Emailing more than one person per lesson. Phase 3 files one PDF per lesson,
  and several signed PDFs for one lesson is a different problem.
- Reading relationships from WL. There is still no API (WL Support, Nov 2026).

## Acceptance criteria

- [ ] A student can hold several relationships, and exactly one receives.
- [ ] Recording a `parent` for a student with no recipient makes them the
      recipient without a second action.
- [ ] A student with two `parent` rows has one recipient, chosen by the admin
      rather than by insertion order.
- [ ] A `guardian` can be the recipient when there is no parent.
- [ ] A type that cannot sign can never hold the flag — refused by the database,
      not only by the page.
- [ ] Removing one relationship leaves the others, and removing the recipient
      leaves the student held rather than silently promoting someone.
- [ ] Existing rows survive the migration as recipients where eligible.
- [ ] `signoff_parent_recipient()`'s shape is unchanged, so the sync is untouched.
- [ ] The panel lists every relationship, each removable on its own.
- [ ] The roster row shows **the recipient** plus a count of the others, and the
      recipient is what it shows even when another relationship was recorded
      first.
- [ ] A student with one relationship shows no count.
- [ ] Every guarantee proven by mutation; `npm run verify` passes in both repos.

## Constraints & notes

- **This changes a primary key on a table that is already applied in dev** and
  holds real mappings. The migration has to move them, not recreate them.
- `mapped_by` / `mapped_at` become per-relationship rather than per-student.
- The `anon` lesson from 0080 applies to anything new in `public`: revoke it by
  name and assert it.
- One row per student is referenced in 0075's header, DATA-MODEL and
  ARCHITECTURE. Those must be corrected, not left to contradict the schema.
