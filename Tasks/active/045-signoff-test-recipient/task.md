---
id: 045
title: Send a sign-off to a chosen address while testing, instead of the parent
status: active
priority: high
depends_on: [044]
created: 2026-12-03
ticket: none — asked for directly during task 044's testing phase
---

# Send a sign-off to a chosen address while testing, instead of the parent

Task 044 built the gate: every lesson waits in the portal's approval queue
until an admin presses Send. Subtask 184 then asks for **one lesson verified end
to end** — and that is where the phase stalls.

Verifying it end to end means pressing Send and watching what arrives: the
subject line, the body, the prefilled Jotform link, the signature coming back
through the webhook. Today pressing Send emails **a real family**. So the one
step that proves the system works is the one step nobody wants to take first.

## Goal

An address field on the approvals page. Type an address, press Send, and the
**real flow runs in full** — approval recorded, re-checks performed, email
built by the same builder, status moved to `sent` — with the email going to the
address typed instead of to the mapped parent.

Not a preview, not a dry run. The thing itself, pointed somewhere safe.

## Decisions taken with the studio

These were settled in conversation on 3 Dec 2026, each one after the
alternative was put forward and rejected.

- **The complete flow, not a side path.** A "test send" that skipped the
  approval and left the row untouched was offered first and turned down. A test
  that takes a different path through the code proves that path works, not the
  real one. So: one code path, one set of re-checks, one place the email is
  built. The override changes *where it goes* and nothing else.

- **The lesson is consumed, and that is accepted.** The row becomes `sent`, and
  a sent row is never picked up again — so the mapped parent never receives that
  lesson's form. This is inherent to running the real flow and is the reason the
  override is for test lessons.

- **A flag, defaulting OFF.** `SIGNOFF_ALLOW_TEST_RECIPIENT`. The opposite
  default from `SIGNOFF_REQUIRE_APPROVAL`, and deliberately so: each flag
  defaults to its safer side. For a gate, safe means *hold*. For an override
  that redirects a child's form, safe means *not available*.

- **The service enforces the flag; the portal only hides the field.** A hidden
  field is a convenience, not a guarantee — anyone holding the token could POST
  the parameter anyway.

- **With the flag off, an override is refused, never ignored.** Silently
  falling back to the parent is the one unacceptable behaviour: the admin would
  believe they were testing while a real family received the form.

- **The chosen address is stored WITH the approval, not passed to the send.**
  Found while wiring the portal. 0086 makes the stored approval authoritative
  and the HTTP send an optimisation, so an address living only in the call is
  outside the backstop: the approval would be recorded, the call would time out
  on a cold start, and the hourly pass would email the **mapped parent** while
  the portal said the test send was queued. The failure the feature exists to
  prevent, an hour late, through the mechanism meant to make it safe.

- **Where it went is recorded, because it is no longer derivable.** `0070`
  deliberately did not store the recipient — the address could always be rebuilt
  from the mapping. An override breaks that, and `status = 'sent'` stops
  answering "to whom".

- **`sent_to` is written only for an override.** Null keeps today's meaning:
  "went wherever the mapping said". This matters for reminders — see below.

## The trap this exists to avoid

`processReminder` re-resolves the parent from the mapping on **every** reminder,
and `lesson-signoff-remind.ts` records why: an admin who notices a form went to
the wrong household fixes the mapping, and the reminder must follow the
correction rather than repeat the mistake three more times.

That reasoning is right, and it is exactly wrong for an override. Left alone,
the form would go to the test address and the +3-day reminder would go to **the
real parent** — chasing a signature for a form they never received. Worse than
the problem being solved.

So reminders prefer `sent_to` **when it is set**, and fall back to the live
mapping when it is null. An overridden lesson keeps its whole thread — form and
reminders — pointed at one address; every other lesson behaves exactly as it
does today, mapping corrections included.

## Scope

| Repository | Change |
|---|---|
| sync | `0087`: `lesson_signoff.sent_to`, and `signoff_approve(uuid, varchar)` |
| sync | `SIGNOFF_ALLOW_TEST_RECIPIENT`, `flagDefaultOff`, and the mapping in `config/index.ts` |
| sync | `releaseApprovedLesson` reads `sent_to` off the row; `override-not-allowed` when the flag is off |
| sync | `processReminder`: prefer `sent_to` over the live mapping |
| sync | `api/signoff-approval.ts`: expose the flag on GET. The recipient is NOT a parameter here |
| sync | `.github/workflows/sync-run.yml`: pass both sign-off flags |
| portal | the address field, rendered only when the service says it is allowed |
| portal | the proxy route passes `p_to` to `signoff_approve` |

## Acceptance criteria

1. Flag off (the default): the page shows no address field, `POST ?to=` is
   refused with a named reason, nothing is sent, and `sent_to` stays null.
2. Flag on, field blank: the parent receives it, exactly as today. `sent_to`
   stays null.
3. Flag on, field filled: the typed address receives the email the parent would
   have received — same subject, same body, same prefilled link. The row is
   `sent` and `sent_to` holds the address.
4. The three re-checks still run on an override. A lesson no longer attended is
   not sent anywhere.
5. A reminder for an overridden lesson goes to `sent_to`, not to the mapping.
6. A reminder for an ordinary lesson still re-resolves the mapping, and still
   follows a correction.
7. `npm run verify` green in both repositories; every new guarantee proved by
   mutation.
