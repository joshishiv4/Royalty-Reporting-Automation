---
id: 047
title: Show the lessons nobody can be sent — "Waiting on a parent mapping" on the approvals page
status: active
priority: high
depends_on: [042, 044]
created: 2026-12-10
ticket: none — asked for directly while reading the approval queue
---

# Show the lessons nobody can be sent — "Waiting on a parent mapping" on the approvals page

## Goal

An admin opening /admin/approvals can see the attended lessons that are **not**
in the queue because no parent is mapped to sign for them, grouped by student,
with the mapping one click away.

## Why

`processLessonSignoff` records a lesson it cannot send as `status = 'skipped'`,
`skip_reason = 'no-parent'`. That is deliberate and stays: a lesson nobody can
be sent must not sit in the pending set being retried every hour forever. But
`awaitingApproval` reads `status = 'pending'`, so **those lessons appear on no
screen in either repository.**

Measured on the dev database, 10 Dec 2026:

| | |
|---|---|
| Lessons skipped `no-parent` | **115** |
| Distinct students | **64** |
| Span | 1–9 December 2026 |
| Most held for one student | 5 (Saara Sachdev, William O'Brien, Will Cato) |

Meanwhile the page said *"No lesson is waiting for approval"*, which an admin
reads as nothing to do. 115 lessons were waiting on a human and nothing asked
one.

## Scope

Both repositories. No migration — this is a read of rows that already exist.

| Change | Where |
|---|---|
| `awaitingMapping()` — `status = 'skipped'` and `skip_reason = 'no-parent'`, oldest first | `src/sync/lesson-signoff-approval.ts` |
| `unmapped` + `unmapped_count` on the `GET`, additive | `api/signoff-approval.ts` |
| Read the new field, absent = empty | portal `app/lib/signoff-service.ts` |
| Group by student: key, order, date range | portal `app/lib/unmapped-students.ts` |
| The section itself | portal `app/admin/UnmappedLessons.tsx` |
| Draw it whatever the queue says | portal `app/admin/approvals/page.tsx` |

## Decisions, and what was rejected

**The rows stay `skipped`.** Making them `pending` would put un-sendable lessons
in the sendable queue, break the month-end report's `no-parent` category, and
give the admin Send buttons that can only fail.

**Read-only. No Send button.** A lesson is in this list because there is no
address to send to. The remedy is the mapping, which releases every lesson of
that student's at once — these and the ones not yet taught.

**A one-off manual send was considered and not built.** `sent_to` already wins
over the mapping at send time, but four guards stand in the way, each on purpose:
the override is refused unless `SIGNOFF_ALLOW_TEST_RECIPIENT` is on (a testing
flag); the release re-checks the mapping and writes the row back to `skipped`;
the greeting names a parent who does not exist; and promoting `skipped` →
`pending` races the hourly re-evaluation, which would write the approval away.
Four guards' worth of change to reach what the mapping form reaches by being
filled in — and it leaves an address stuck on one lesson instead of a parent
record. Worth revisiting only for a student with genuinely no guardian to map.

**The stored `skip_reason` is not trusted.** The first build read it straight
and was wrong about 89% of its rows — 57 of 64 students were already mapped, 103
lessons of 115, because nothing rewrites that column until `processLessonSignoff`
runs and the `sync` workflow has been off since 9 Dec. The mapping is resolved
live, per student, through the same `chooseRecipient` the sync applies. The
already-mapped remainder is not shown at all — a count of it was built, seen on
the page and removed the same day, because a line that says "nothing to do
about these" earns no room on a page whose job is to show what needs doing.

**The lookups are batched, not serial and not unbounded.** 24 at a time, from
a measurement: serial was 18-20s for 64 students, 8 was 4.2s, 24 was 2.3s, 32
was 1.6s. The portal's queue read also stops sharing the send's 8-second
timeout — a read resolving a mapping per student is not a button click.

**Grouped by student, keyed on `uid`.** Two children can share a name, and a
merged row looks exactly like a real one — the admin would map a parent for the
wrong child, silently. Ordered by lesson count, because that is the order the
work pays off in.

**Additive payload, not more rows in `lessons`.** The two repositories deploy
separately, so every change to this payload has to survive the gap: an older
portal draws no section, and this portal reads an absent field as an empty list.

## Acceptance criteria

- [x] The section lists every lesson that **still** has no signable parent,
      grouped by student, counted — not every lesson once stamped `no-parent`.
- [x] A student mapped since is excluded entirely.
- [x] It appears whether or not the queue above it is empty.
- [x] No send is possible from it.
- [x] Nothing about the sync, the sending or the reminder ladder changes.
- [x] A student with two lessons on different months reads as "28 Nov - 9 Dec".
- [x] Two students sharing a name are two rows.
- [x] An older service's response still renders the queue.
- [ ] Seen on the deployed portal against the 115 real rows.

## Known gap

Mapping a parent does not promote the row — the next sync run does. The lesson
leaves the actionable list immediately, because the mapping is resolved live,
and is counted in the "already mapped, moves on the next sync run" sentence
until the sync actually runs. With the `sync` workflow off (since 9 Dec 20:30)
that sentence currently covers 103 lessons and will keep growing.

Promoting on save is a separate piece of work. It is worth more now than it
looked before the measurement: 103 lessons are sitting in a state only a sync
run can clear, and the sync is off for unrelated reasons.
