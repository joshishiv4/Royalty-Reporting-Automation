---
id: 044
title: Admin approval gate — nothing is emailed to a parent until an admin releases it
status: backlog
priority: high
depends_on: [042]
created: 2026-12-03
---

# Admin approval gate — nothing is emailed to a parent until an admin releases it

## Goal

While the parent mapping is being backfilled and trusted, a sign-off form is
**held** rather than emailed. An admin sees the lessons awaiting release in the
portal, checks one, and sends it. Turning the gate off is a setting change, not
a rebuild.

## Why this exists, and why it is urgent rather than nice to have

**Task 042 deleted an approval step that nobody designed.** Task 038 shipped
with `SIGNOFF_TO` — "the one address every sign-off link is emailed to (the
studio admin, for now)". The admin then forwarded each link to the parent by
hand. That forwarding was manual work the automation existed to remove, and it
was *also* the only thing standing between this system and a parent's inbox:
nothing reached a parent without a human seeing it first.

042 removes the forwarding. 043 builds on top. Between them, the sync now
resolves the parent itself (`chooseRecipient`, `src/sync/lesson-signoff.ts:630`)
and emails them directly. **There is no human in the loop any more**, and the
first time this runs at full tilt it will email real parents of real children
from a mapping table that was backfilled by hand against a WellnessLiving screen.

The studio has already been told this gate exists. A client update drafted
3 Dec 2026 says: *"We're also adding an approval step, so that in the first
phase nothing is emailed until you've approved it."* That promise currently has
no task, no code and no flag behind it.

## Scope

### Database

- `approved_at` and `approved_by` on `public.lesson_signoff`. The approval is a
  fact about the lesson, recorded where the lesson is.
- A new `status` value for a lesson that is ready but held. The existing check
  is `status in ('pending', 'sent', 'skipped', 'signed')` (0070) — adding to it
  is an `alter ... drop constraint` / `add constraint` pair, not an edit to 0070,
  which is applied.
- An **admin-gated `SECURITY DEFINER` setter** to record the approval, so the
  portal never writes `lesson_signoff` directly. That table is service-role-only
  with RLS on and no policies (0071), and it should stay that way: one function
  is a smaller hole than a policy.
- The `anon` lesson from 0080 applies to anything new in `public` — revoke by
  name and assert it.

### Sync

- `SIGNOFF_REQUIRE_APPROVAL`, default **on**. Off restores today's behaviour
  exactly, and that is what "turns off with a setting change" has to mean.
- `processLessonSignoff` returns **awaiting-approval** instead of emailing, and
  writes the row held.
- A **separate pass** sends lessons that are approved and not yet sent. Sending
  is not done inside the approval request: the admin's click should not wait on
  an SMTP round trip, and a failed send must be retryable without a second
  approval.
- **Re-check at send time, not only at approval time.** Attendance can be
  unmarked, a mapping can be removed, a relationship can be changed to one that
  cannot sign. An approval says "this was right when I looked", not "send this
  whatever happens later".

### Service endpoints (`api/`)

- A **queue** endpoint listing what is awaiting approval, and a **send-now**
  endpoint for one lesson. Bearer-authed, following the existing `api/` pattern.

### Portal (`D:\spin-dj-pathways`)

- An approval queue page: the lessons awaiting release, each with the student,
  the lesson, and **who the form would go to**.
- Admin-checked proxy routes that record the approval and then call the service.
  The admin check is the portal's existing one; the service's bearer token never
  reaches the browser.

## Out of scope

- Changing who receives the **admin** emails. The month-end report, the
  missing-PDF alert and the no-longer-attended flag still go to `SIGNOFF_TO`.
- Approving reminders separately. A reminder chases a form already sent, so the
  decision was made when the form was released.
- Any editing of the lesson from the queue. The queue releases or it does not.

## Acceptance criteria

- [ ] With the flag on, a lesson that would have been emailed is held, and
      nothing is sent until an admin releases it.
- [ ] With the flag off, behaviour is identical to today — proven by a test, not
      by reading.
- [ ] The queue shows **who the form would go to**, so the admin approves a
      recipient rather than a row.
- [ ] Approving records who approved it and when.
- [ ] A lesson whose mapping, attendance or signer changed between approval and
      send is **not** sent, and says why.
- [ ] The portal never writes `lesson_signoff` directly; the setter is the only
      door and it is admin-gated.
- [ ] `anon` can execute nothing new in `public`, asserted in the migration.
- [ ] A failed send can be retried without a second approval.
- [ ] Every guarantee proven by mutation; `npm run verify` passes in both repos.

## Constraints & notes

- **This design came from memos, not from a ticket read here.** The shape above
  was reconstructed on 3 Dec 2026 from one-line memos drafted in the task 041
  fork session, which were themselves written against ticket screenshots this
  session has not seen. Scope and acceptance criteria are therefore **inferred**
  and want confirming against the real ticket before anyone starts.
- **Nothing was built.** Checked across every branch of both repos on 3 Dec
  2026: no commit mentions approval, and both working trees are clean.
- `lesson_signoff` is service-role-only (RLS on, no policies, 0071). The portal
  reaching it directly would be a new hole; the setter exists to avoid one.
- See also the `no-parent` constraint defect recorded in STATUS (3 Dec 2026),
  which blocks 042 independently of this task and should land first — the
  approval queue would otherwise be listing lessons the sync cannot write.
