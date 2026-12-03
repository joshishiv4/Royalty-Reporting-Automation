# Task 045 — progress

## 3 Dec 2026 — built, both repositories, not yet applied or run

Branch `features/signoff-test-recipient` in both repositories.

### Service

| File | What |
|---|---|
| `supabase/migrations/0087_lesson_signoff_sent_to.sql` | `sent_to`, written only for an override |
| `src/config/schema.ts` | `flagDefaultOff`, `SIGNOFF_ALLOW_TEST_RECIPIENT`, `allowTestRecipient` on `SignoffConfig` |
| `src/config/index.ts` | **both** lines — the `processEnv` forward and the config mapping |
| `src/sync/lesson-signoff-approval.ts` | `overrideTo` on `releaseApprovedLesson`; writes `sent_to` only when set |
| `src/sync/lesson-signoff-remind.ts` | `sent_to` on `ReminderRow`; reminders prefer it and skip the mapping when it is set |
| `api/signoff-approval.ts` | `?to=`, validated; `allow_test_recipient` on GET; 403 when the flag is off |
| `.github/workflows/sync-run.yml` | both sign-off flags, which the hourly run was never passed |

### Mutations run, all red, all restored

1. The 403 refusal becomes a silent fallback to the parent → 2 red.
2. `releaseApprovedLesson` ignores `overrideTo` → 1 red.
3. `processReminder` ignores `sent_to` → 2 red.
4. `sent_to` written on every send, not just an override → 2 red.
5. The `processEnv` forward removed → 2 red.

Mutation 5 is not hypothetical: writing the test **found** the forward missing,
which is the same two-line omission that shipped broken on task 044. The schema
declaration and the config mapping both existed; the line reading the variable
out of the environment did not.

### Not done

- `0087` not applied to any database.
- `SIGNOFF_ALLOW_TEST_RECIPIENT` not set in Vercel, GitHub or the portal.
- No live run. That is the point of the task and it needs the deploy first.
