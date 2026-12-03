---
id: 044
title: Admin approval gate — nothing is emailed to a parent until an admin releases it
status: active
priority: high
depends_on: [042, 043]
created: 2026-12-03
ticket: HRRAFEBAV-181 (subtasks 182, 183, 184)
---

# Admin approval gate — nothing is emailed to a parent until an admin releases it

**Ticket HRRAFEBAV-181**, "Admin approval before a lesson sign-off reaches a
parent — review queue in the portal", with three subtasks:

| Subtask | Covers | Phase here |
|---|---|---|
| **182** Hold the lesson sign-off behind an admin approval | migration, flag, `processLessonSignoff`, the send pass | 1 |
| **183** The approval queue in the portal, and the two service endpoints behind it | queue + send-now endpoints, portal page, proxy routes | 2 |
| **184** Make a backlog visible, document the phase, and verify one lesson end to end | report/sheet count, docs, live run | 3 |

## Goal

Task 042 made the sign-off form go straight to the student's mapped parent:
WellnessLiving's webhook marks attendance, the sync resolves the parent and
emails the prefilled Jotform link within the minute. **Nothing pauses for a
human.**

The 216 student→parent mappings are entered by hand, and the resulting email
reaches a family with a child's lesson details in it. Before trusting that end
to end, the studio wants a person to see each one first.

This is a **testing-phase gate, not a permanent workflow** — which is why
ending the phase must be a setting change and not another migration.

## Decisions already taken on the ticket

These are settled. They are recorded here because each one rules out a design
that would otherwise look reasonable.

- **Every lesson waits for approval**, not just the first contact with each parent.
- **Immediate send on click**, not on the next hourly pass.
- **The service owns the queue and the links**, served to the portal over HTTP.
- **The gate is a config flag**, so the testing phase ends by flipping a setting.

### Why the service owns the links

SMTP, the email body and the prefill builder all live in the royalty service. A
second copy of the link builder in the portal could drift from the one that
actually sends — **the admin would then approve a link that looks right while a
different one is emailed, which is the one failure a review gate must not
have.** The portal→service channel is being built anyway for the immediate send,
so reading the queue over it costs one extra endpoint rather than a new
mechanism. It also keeps the Jotform host in one service's configuration.

### Why the approval is recorded before the send

Clicking Send writes the approval to the database **first**, then calls the
service. The approval is authoritative; the immediate send is an optimisation.
If that HTTP call fails — cold start, network blip — nothing is lost: the lesson
is approved and the hourly pass sends it as a backstop. **An implementation
where the click only fires an HTTP call loses the click when the call fails.**

### Why approval is a column and not a new status value

`status = 'pending'` already means "row written, not sent". Awaiting approval is
therefore `pending` **and** `approved_at is null` — no new value in
`lesson_signoff_status_check`, and no migration needed to end the phase. The
"Awaiting approval" the admin sees in the report is a **derived label**, not a
stored one. DATA-MODEL records this, per subtask 184.

## Scope

### Phase 1 — the gate (subtask 182)

- **Migration:** `approved_at` and `approved_by` on `public.lesson_signoff`, and
  an admin-gated **`SECURITY DEFINER`** function to set them. It has to be a
  function rather than a direct write because `lesson_signoff` is
  service-role-only with RLS on and no policies (0071) — the same constraint
  that shaped 042's reads. One function is a smaller hole than a policy.
  The `anon` lesson from 0080 applies: revoke by name and assert it.
- **`SIGNOFF_REQUIRE_APPROVAL`**, read like the other sign-off settings
  (`src/config/schema.ts` → `src/config/index.ts`).
- **`processLessonSignoff` returns `awaiting-approval`** instead of emailing, and
  leaves the row `pending`. The webhook and the hourly sync both call this one
  function, so a single change covers both triggers.
- **A separate pass** sends lessons that are approved and not yet sent. This is
  what makes phase 2 safe: sending is driven off the stored approval, so the
  immediate send can fail without losing anything.

### Phase 2 — the queue (subtask 183)

- **Service:** a queue endpoint returning the awaiting lessons with their details
  and their prefilled links **built by the same code that will send them**, and
  a send-now endpoint taking a lesson id. Both follow `api/sync-job.ts` and its
  `isAuthorizedByAny` bearer check.
- **Re-check at send time**, in the send-now endpoint: still attended, still
  mapped, still a relationship that may sign. **It must not trust that the
  caller checked.**
- **Portal:** a second navigation item beside Parent mapping, one row per
  awaiting lesson — student, date, time, teacher, course code, FI, the parent's
  name and address, the Jotform link opening in a new tab, and a Send button.
- **Portal route handlers** verify the caller is an admin through their own
  session, then call the service with a shared token held **server-side only**.
  The service knows the token, not the human; the portal is where "is this an
  admin" is answered.
- The queue stays **deliberately plain**. Anything added here is something to
  remove when the phase ends.

### Phase 3 — visibility and proof (subtask 184)

- An **"Awaiting approval"** status and count in the month-end email and the
  Google Sheet, beside the existing held and unsigned figures. Without it,
  waiting lessons are simply *absent* from the reports rather than visibly
  piling up.
- **Docs**, each in the same commit as the code it describes: RUNBOOK — what the
  admin does each day, and that switching the gate off is the flag and nothing
  else; DATA-MODEL — why approval is a column rather than a status value, and
  why the link is still not stored; ARCHITECTURE — the two endpoints and the
  migration row; STATUS — with its date.
- **A live end-to-end run**: mark a test lesson attended, confirm it appears in
  the queue with a working link, click Send, confirm a real email arrives and the
  row reads `sent`. **Then turn the flag off and confirm automatic sending
  returns** — that is the state the studio ends on, so it is the one most worth
  proving.

## Out of scope

- Changing who may sign, or how parents are mapped (tasks 042, 043).
- **Bulk approve, filters or search in the queue.** The phase is temporary and
  the queue should stay plain.
- Any change to the reminder ladder. A reminder chases a form already sent.
- Changing who receives the **admin** emails — the month-end report, the
  missing-PDF alert and the no-longer-attended flag still go to `SIGNOFF_TO`.

## Acceptance criteria

From the ticket, with the subtask each comes from.

- [ ] **181** With the flag on, no sign-off email reaches a parent without an
      admin clicking Send.
- [ ] **181** The queue shows every awaiting lesson with the details above and
      the real Jotform link — the same one that will be emailed, not a rebuilt
      copy.
- [ ] **181** Clicking Send delivers the email immediately, and the approval
      survives a failure of that call.
- [ ] **182** A lesson approved but not yet sent goes out on the next hourly
      pass without anyone re-clicking.
- [ ] **183** An unauthenticated call to either endpoint is refused, and a
      non-admin cannot approve.
- [ ] **184** Awaiting lessons are countable in the month-end report and visible
      in the sheet, so a backlog cannot build up unseen.
- [ ] **184** The docs describe the daily routine and how to end the phase.
- [ ] **184** One lesson has gone through the whole path with a real email at
      the end of it.
- [ ] **181/184** With the flag off, behaviour is exactly as task 042 left it —
      proven by a test, not by reading.
- [ ] Every guarantee proven by mutation; both repos' verify commands pass.

## Risks, from the ticket

- **Nothing reaches a parent while the admin is away.** The webhook's "within
  the minute" becomes "within a minute of the click". Accepted — but the report
  must make a backlog visible, which is why phase 3 is not optional.
- **Two services must deploy together.** The portal calls endpoints that have to
  exist.
- **A shared token now exists between the two services.** It must stay
  server-side and never reach the browser.

## Constraints & notes

- `lesson_signoff` is service-role-only (RLS on, no policies, 0071). The portal
  reaching it directly would be a new hole; the setter exists to avoid one.
- Task 043's migrations **`0084` and `0085` are unapplied**. `0085` in
  particular must land before this queue goes near real lessons, or the sync
  cannot write a `no-parent` skip at all and the queue would list lessons it
  fails on.
- `processLessonSignoff` resolves the recipient *before* writing the row
  (`src/sync/lesson-signoff.ts:649`), so a held lesson already knows who it
  would go to. The queue needs that address; whether to store it or re-resolve
  it per read is phase 2's call, and DATA-MODEL must say which and why.
