# Task 045 — progress

## 3 Dec 2026 — service done, portal next

Branch `features/signoff-test-recipient` in both repositories.

### The design changed once, for a reason worth keeping

The first version passed the chosen address to the send-now endpoint as `?to=`.
It was written, tested and committed before wiring the portal showed the hole:

0086 records the approval **first** and calls the service **second**, so that a
failed call loses nothing — `lesson_signoff_release` sends the lesson on its
next pass. An address carried only in that HTTP call is outside that backstop.
The approval would be stored, the call would time out on a Vercel cold start,
and an hour later the backstop would email **the mapped parent** — while the
portal had told the admin their test send was queued.

That is the exact failure the feature exists to prevent, arriving late through
the mechanism meant to make it safe. So the address moved into the approval:
`signoff_approve(p_id, p_to)` writes `sent_to`, and every path reads the row.

### Service

| File | What |
|---|---|
| `supabase/migrations/0087_lesson_signoff_sent_to.sql` | `sent_to`; `signoff_approve` dropped and recreated as `(uuid, varchar default null)` |
| `src/config/schema.ts` | `flagDefaultOff`, `SIGNOFF_ALLOW_TEST_RECIPIENT`, `allowTestRecipient` on `SignoffConfig` |
| `src/config/index.ts` | **both** lines — the `processEnv` forward and the config mapping |
| `src/sync/lesson-signoff-approval.ts` | sends to `row.sent_to` when set; `override-not-allowed` when the flag is off |
| `src/sync/lesson-signoff-remind.ts` | `sent_to` on `ReminderRow`; reminders prefer it and skip the mapping when set |
| `api/signoff-approval.ts` | `allow_test_recipient` on GET; the recipient is **not** a parameter |
| `.github/workflows/sync-run.yml` | both sign-off flags, which the hourly run was never passed |

### Mutations run, all red, all restored

1. The chosen address ignored, parent emailed → 1 red.
2. The `override-not-allowed` refusal removed, so it falls back to the parent → 1 red.
3. `processReminder` ignores `sent_to` → 2 red.
4. The `processEnv` forward removed → 2 red.

Mutation 4 is not hypothetical: writing that test **found** the forward missing,
the same two-line omission that shipped broken on task 044. The schema
declaration and the config mapping both existed; the line reading the variable
out of the environment did not.

### Not done

- `0087` not applied to any database.
- `SIGNOFF_ALLOW_TEST_RECIPIENT` not set in Vercel, GitHub or the portal.
- The portal half: the address field and the `p_to` pass-through.
- No live run. That is the point of the task and it needs the deploy first.
