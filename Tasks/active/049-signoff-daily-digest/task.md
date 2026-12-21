---
id: 049
title: End-of-day sign-off digest — today's lessons, and whether each parent's form was sent
status: active
priority: high
depends_on: [038]
created: 2026-12-18
---

# End-of-day sign-off digest — today's lessons, and whether each parent's form was sent

## Goal

One email a day that answers, in ten seconds: *did today's lessons all arrive from
WellnessLiving, and did every parent who should have received a sign-off form get one?*
Anything held or failed is named in the same email, in language a studio admin can act
on.

The gap is not theoretical. On 18 Dec 2026 the database held **259 `pending` lessons
that had never been emailed**, and the last genuine send to a mapped parent was **3
December** — fifteen days of silence that nothing reported. The hourly sync had been
switched off by hand. Every existing channel stayed quiet, correctly: the watchdog
reports overdue jobs and parked backlog, and the dead-letter digest reports failures
that exhausted their retries. Neither asks "was a form sent for each lesson today?".

## Scope

A new daily report, its own channel, assembled from data that already exists.

**The email's content**, for the studio's local day:

1. **Headline counts** — attendance received, forms sent, signed, held, failed.
2. **Held, with reasons** — the `skipped` rows grouped by `skip_reason`: `no-parent`
   (23 at time of writing), `multiple-fi`, `no-fi`, `missing-detail`. Name the students
   under `no-parent`: that group is a to-do list, not a statistic.
3. **Not sent and not held** — `pending` rows with no `sent_at`. This is the number that
   would have caught the 259.
4. **Failures** — which stage, how many, a plain-English reason, and whether it will
   retry or has given up.
5. **Still awaiting signature** — `sent` rows with their `reminder_count`.

**The code:**

- `src/notify/signoff-digest.ts` — a pure function from the day's rows to
  `{ send, subject, text, html }`, testable without a database.
- A reader gathering the day's attendance, sign-off rows and queue state.
- A CLI command alongside `alert:sweep`, added to the `COMMANDS` list in
  `src/cli/main.ts` as well as the switch.
- A scheduled workflow that reuses `.github/workflows/sync-run.yml` for its environment.
- `SIGNOFF_DIGEST_TO` in the config schema, `.env.example` and `docs/RUNBOOK.md`.

### Phase 2 (21 Dec 2026, plan approved): webhooks, and "did it cover all of them"

- Store every verified webhook with its outcome (`wl_webhook_delivery`, 0092).
- The email adds: webhooks received and for which lessons; forms emailed that day whatever
  the lesson date; attended lessons with no webhook; lessons no longer attended; one line
  saying whether every attended lesson that needs a form has a record.
- Sent just after the studio's midnight.
- First, the rescheduled-date bug found on the way: it made two false "missing" reports.

## Out of scope

- **Delivery or bounce tracking.** `sent_at` records that the SMTP server accepted the
  message, never that a parent received it. A message in a spam folder and one read on
  arrival are identical here. Tracking real delivery needs the provider's API and is its
  own task. The digest must not imply otherwise.
- **Changing the watchdog's quiet-on-healthy-days behaviour.**
- **Clearing the backlog.** The 259 unsent lessons exist because the hourly sync is
  disabled. No digest will fix that — see "Constraints".
- Mapping the 23 `no-parent` students to parents.

## Acceptance criteria

- [ ] On a day with held lessons, unsent lessons and a failure, one email names all
      three, readable by someone who has never seen the schema.
- [ ] A send that failed is reported as failed (or as retrying), **not** as "not sent" —
      and a test fails if the two are conflated.
- [ ] `SIGNOFF_DIGEST_TO` unset → no email, no error, no failed run.
- [ ] The digest is not sent to the alerts recipient, and the watchdog's behaviour is
      unchanged.
- [ ] Day boundaries are the studio's local day: a lesson at 11pm local appears on its
      own day, not the next.
- [ ] "Attendance received" and "became a sign-off row" are reported as two numbers, with
      ineligible students separated from eligible-but-missing. Any figure that cannot be
      sourced honestly is labelled as not tracked rather than filled in.
- [ ] No sids, HTTP status codes or trace ids in the email body.
- [ ] `npm run verify` green; mutation-proved tests; docs updated in the same commit
      (`ARCHITECTURE.md` file tables, `RUNBOOK.md`, `STATUS.md` with its date).

## Constraints & notes

### A digest is a report, not an alarm — give it its own channel

`alerts.yml` states the rule it is built on: *"It mails ONLY when something is wrong: a
quiet inbox is the signal that the system is fine, and an alert channel that mails on
healthy days stops being read."* `failure-digest.ts` repeats it.

That rule is correct and this feature is **not** an exception to it. It is a different
kind of message. Mixing a daily report into the alarm channel trains the reader to skim
both. Hence a separate `SIGNOFF_DIGEST_TO`, unset by default. Record this reasoning in
the module header — the next reader will reasonably ask why two email channels exist.

### "Sent" and "failed" are indistinguishable on the lesson row — resolved by joining

When a send fails, `src/sync/lesson-signoff.ts:864` returns `send-failed` and the row is
**left `pending` with `sent_at` null**. In `lesson_signoff` alone, a bounced email and
one never attempted look the same. That conflation is the bug this task exists to
surface, which is why an explicit test guards it.

The failure is not lost: `src/sync/pass.ts:1146` requeues with `internalFailure(...)`,
and `sync_queue` carries `state`, `attempt_count`, `next_attempt_at` and `last_error`.

**Decision: join, do not add a column.** `pass.ts:1131` enqueues sign-off work as
`work_type: 'lesson_signoff'` with `target_key: k_visit`, and
`lesson_signoff.k_visit` is `unique` (0070). The join is exact and one-to-one:

```
sync_queue.target_key = lesson_signoff.k_visit
  where work_type in ('lesson_signoff', 'lesson_signoff_reminder',
                      'lesson_signoff_release', 'lesson_signoff_file')
```

A column on the lesson row would be clearer to read but would record the same fact in
two places — the drift that 0085 documents, where a list of skip reasons lived in both
TypeScript and a CHECK constraint and silently disagreed. Read 0085 before revisiting
this.

### "Attendance received" is answerable, but not from `lesson_signoff`

The source is the `attendance` table filtered on `id_visit = ATTENDED`
(`lesson-signoff.ts:528`). Every lesson WL sent is there whether or not a sign-off row
followed, so *received* and *became a row* are two real numbers and the difference can be
named.

Most of that difference is legitimate — students outside the eligible group produce no
sign-off by design — so the digest must separate **not eligible** from **eligible but no
row**. Only the second is a fault, and it is the blind spot worth catching: a lesson the
sync dropped creates no row at all, so a digest built only from `lesson_signoff` would
omit exactly the failure that matters.

### The local day needs a join

`attendance` has `dt_start_utc` but **no** `dtl_start_local` (0004:152) — the local
timestamp lives on `session`. `lesson_signoff` has its own `dtl_start_local`. So the
studio-local day is a join for attendance rows, a column read for sign-off rows. Do not
assume the column exists on both.

The month a lesson belongs to is already decided in studio time; the digest must agree,
or a late-evening lesson will appear to move between days.

### This reports the problem; it does not fix it

If the digest ships while the hourly sync is still disabled, it will mail the same bad
news every morning and become noise — the precise failure `alerts.yml` warns about.
Turning the sync back on is a prerequisite, not a follow-up.

### Conventions this task will trip over

- `src/cli/main.ts` keeps one `COMMANDS` list that `main()` checks *and* the switch
  dispatches from. A case added to the switch alone is rejected as "Unknown command"
  while looking perfectly present.
- Reuse `sync-run.yml` for the workflow environment as `alerts.yml` and `queue-prune.yml`
  do. Copying the env block is the "two places holding one fact" failure that file exists
  to prevent.
- Every new file under `src/` must appear in `docs/ARCHITECTURE.md` in the same commit or
  `tests/docs-current.test.ts` fails the build.

## Resources

None yet. Add any sample digest wording or studio feedback here as it arrives.
