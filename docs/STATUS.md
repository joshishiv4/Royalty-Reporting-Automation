# Status and plan

Last updated **24 Dec 2026**. Keep the date honest — a stale status file is worse
than none, because it is believed. (The 24 Dec update covers the year-folder entry
under "In progress" only. The 21 Dec update covers the webhook-unstored-appointment, rescheduled-date and webhook-digest entries under "In progress" only. The 18 Dec update covers the never-emailed-lessons entry under "In progress" only. The 17 Dec update covers the sync-reliability entry under "In progress" only. The 16 Dec updates cover the studio-form fields entry, the PDF-names entry, the blank-approvals-page entry and the approvals-paging entry under "In progress" only. The 10 Dec update covers the reminders-paused entry
the unmapped-lessons entry, the approvals-page-ages entry and the roster-waiting entry under "In progress" only. The 9 Dec update covers the typed-parent-name entry under "In progress" only. The 4 Dec update covers the two-mailbox entry under "In progress" only. The 3 Dec update covers the `no-parent` constraint entry, the approval-gate entry, the chosen-recipient entry, the webhook-topic entry, the hourly-backstop entry and the sign-off email entry under "In progress" only. The 1 Dec update covers the WellnessLiving webhook entry under "In progress" only, including the un-attended-lesson change to reminders and the report. The 30 Nov update covers the sign-off class list, report sheet and WellnessLiving webhook entries under "In progress" only. The 27 Nov update covers the two `sync_queue`
entries under the plan only. The 26 Nov update covers the lesson sign-off webhook and sign-off timing entries under "In progress" only. The 25 Nov update covers the lesson sign-off
entries under "In progress" only, phase 3 included. The 28 Oct update covers the client note only:
dropping its date, `0066`, copying it into `teacher_note`, `0067`, and one row per note,
`0068`. The 19 Oct update covers the client-note entry only; the
13 Oct one the retention entry, the 12 Oct one the orphaned run under it, the 8 Oct
one the report pass; the 1 Oct one covered the transaction-report entries only. The
portal work in `0039`–`0049` is still not reflected in the plan table below; `0053`
is, because it starts M05.)

## The plan

| Phase                        | Scope                                                           | Status                                                                                                                                                                      |
| ---------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M01** foundation           | Config, secrets, auth, HTTP client, retry, logging, health      | ✅ done                                                                                                                                                                     |
| **M02** schema               | Tables for people, money, sessions, control plane, raw payloads | ✅ done                                                                                                                                                                     |
| **M03** sync engine          | The code that reads WL and writes to those tables               | ✅ done — 17 passes, 6 scheduled jobs, live                                                                                                                                 |
| **M04a** GHL matching        | Contact matching against GoHighLevel                            | ✅ done — `src/ghl/`, `ghl_match_sync` runs nightly                                                                                                                         |
| **M04b** royalty calculation | The number this project exists to produce                       | ⬜ **not started — this is the next work**. Its missing input got closer on 17 Sep: WL's own transaction reports carry a revenue category (see below)                       |
| **M05** portal               | Student portal reading the same database                        | 🟦 **a student signs in, 9 Oct 2026** — `0053` wires the sign-in, `0054` made it reachable, and a real student has now completed one. Task 028; teacher sign-in is task 032 |

**M03 is complete and running unattended.** Seventeen passes read WellnessLiving
into eighteen tables, grouped into six named jobs on their own crons, with a lease
so no job overlaps itself, a durable queue as the cursor, a monthly re-read for
retroactive edits, and an alert sweep that mails when a job stops running. Operating
it is documented in [RUNBOOK.md](RUNBOOK.md); what it collects is documented in
[DATA-MODEL.md](DATA-MODEL.md).

**What is left is the calculation itself.** Everything above is input. The royalty
number — the thing the project is named for — has not been written. See "Not
started" below.


### Filed PDFs are grouped by year, 24 Dec 2026 - written, not deployed (HRRAFEBAV-200)

Asked for by the studio: the month folders grouped under the year instead of sitting
loose in the root, which gained twelve folders a year and put 2026's months beside
2027's. `folderPath` now returns four names, `Full Year 2026` outermost — mixed case,
alone among the levels, because that is how the studio spells it and the resolver
matches a name exactly as written. The year is the **lesson's**, like the month, so a
31 December lesson signed in January is filed under the old year.

No migration and no new setting: the path is derived per lesson and never stored.
`FolderResolver.resolve` already walked a path of any depth, so only the names
changed. The report spreadsheet stays in the root beside the year folders.

**Verified:** the suite is green; the folder-path, year-name, year-boundary and
resolver cases are updated or new.

**Not done:** the PDFs already filed stay where they are — filing runs once per lesson
(`filed_at`), so nothing is re-filed. The existing `NOVEMBER 2026` and `DECEMBER 2026`
folders must be dragged into a `Full Year 2026` folder in Drive **by hand**; Drive ids
survive a move, so `drive_folder_id` stays correct and the resolver then finds them in
place. Until that is done a month can exist both at the root and under the year.

### The daily digest reports webhooks too, 21 Dec 2026 - written, `0092` not applied, not deployed

Asked for: how many webhooks arrived and for which lessons, which forms went out, and why
anything is missing. The digest (task 049) had only the last part. Now: every verified
delivery is stored (`wl_webhook_delivery`, 0092) with its outcome; the email lists them,
the forms emailed that day whatever the lesson's date, attended lessons no webhook arrived
for, and lessons WL has since un-attended; and it says in one line whether every attended
lesson that needs a form has a record. It goes out at 05:15 UTC, just after the studio's
midnight, instead of 13:00.

**To turn on, in order:** apply 0092; merge and deploy; set the `SIGNOFF_DIGEST_TO` secret
in GitHub. Webhook figures start from the deploy; until a whole day is recorded the email
says "not available" for attended lessons with no webhook.

### Rescheduled lessons carried the wrong date on the form, 21 Dec 2026 - fixed in code, not deployed

A moved lesson keeps its old `attendance` row, and the sign-off read either one. Checked
against WL: 6 of 11 were wrong. Three were already emailed - visits `798630181`,
`726277797`, `726277517` - **and are left for the studio to decide on**. Three are waiting for
approval - `744782993`, `810393549`, `743071105` - and the first sign-off pass after the
deploy rewrites them; **do not approve them before that**. A lesson moved after its row was
written is now refused at release (`date-changed`) until it is rewritten. The portal has no
wording for that result yet. Same cause: the digest called two old dates "no sign-off was
created" (15 and 17 Dec). See DATA-MODEL for the measurement.

**Open:** the old rows still say attended, and whether royalties count them is not checked.

### The webhook waited for the sync when a lesson was not stored yet, 21 Dec 2026 - fixed in code, not deployed

The webhook finds a visit through its stored `attendance` row. An appointment booked since
the last sync has none, so the delivery ended `not-stored-yet` and the lesson waited for
the sync - the wait the webhook exists to remove. It is not an hour either:
`client_session_sync` started at 00:59, 06:22, 13:21, 18:24 and 22:26 UTC on 20 Dec.

Now the client's visits are listed from WL by `uid` and the one whose element carries the
delivery's `k_appointment` is stored and handled as usual. Bookings fire deliveries too, so
a new lesson is normally stored when it is booked. No migration; the approval gate is
unchanged. **Dry run on live data, every write blocked:** 8 stored visits hidden one at a
time, the 6 booked or attended ones found in 3 WL calls and about 3 s; the 2 misses were
cancelled lessons, which WL does not list and which need no sign-off.

**Still the sync's:** a student or SDC membership not stored yet. **Not measured:** how
soon WL's list shows a change after its webhook fires. After deploying, book a test lesson
for an SDC student, mark it attended, and read `wl_webhook_acted`; `not-in-wl-list` there
would mean the list lags and a short retry is needed.

### Nobody was told that 259 lessons were never emailed, 18 Dec 2026 - digest written, not deployed, `SIGNOFF_DIGEST_TO` not set

On 18 Dec the database held **259 `pending` sign-off rows with no `sent_at`**, and
the last genuine send to a mapped parent was dated **3 December** - fifteen days in
which no parent received a form and no channel said so. The counts that morning:

| status | rows |
| --- | --- |
| `pending` (never emailed) | 259 |
| `sent` | 76 |
| `signed` | 13 |
| `skipped/no-parent` | 23 |
| `skipped/multiple-fi` | 3 |

**The cause was NOT the hourly sync, as first assumed.** Checked rather than
guessed, 18 Dec: all 259 are `approved_at is null` - every one is an **approval-gate
hold** waiting for a human on the approvals page, which is `SIGNOFF_REQUIRE_APPROVAL`
working exactly as designed. Zero are approved-but-unsent. The backlog is unworked
queue, not broken machinery, and the first draft of the digest reported it as
"nothing has tried to send these, the hourly sync is probably not running" - a
working system described as a broken one. That is the same class of wrong answer the
digest exists to prevent, so `awaiting-approval` is now an outcome of its own and
deliberately does NOT put "need attention" on the subject line.

The reason nobody knew is the part worth keeping, and it is a gap in the reporting
rather than a bug: the
watchdog reports jobs overdue against their declared cadence and the parked backlog,
and the dead-letter digest reports failures whose retries are spent. **Neither asks
whether a form was sent for each of today's lessons**, so a system that had simply
stopped doing its work looked exactly like one with nothing wrong.

Task 049 adds the missing question as a daily report: `signoff:digest`, every lesson
of a studio day with what became of it, mailed to `SIGNOFF_DIGEST_TO`.

**A report, not an alarm, and therefore its own channel.** `alerts.yml` mails only
when something is wrong, because a channel that mails on healthy days stops being
read. That rule is right, so the digest does not share its recipient: it mails every
day there were lessons, because "all 23 went out" is the answer it exists to give.

**What the lesson row could not say.** A failed send returns `send-failed` and leaves
the row `pending` with `sent_at` null, so a bounced email and one never attempted are
indistinguishable there. The queue holds the difference - `pass.ts` requeues with a
reason - and `lesson_signoff.k_visit` is unique, so the digest joins `sync_queue` on
`target_key` and reports `failed`, `retrying` and `not-sent` as three outcomes. No
column was added: one fact in two places is the drift `0085` documents.

**And a fourth: `awaiting-approval`**, read from `approved_at` together with
`SIGNOFF_REQUIRE_APPROVAL`, because the flag changes what a `pending` row means. The
gate is asked before the queue: `processLessonSignoff` returns `awaiting-approval`
from inside the queue item, so the item completes successfully without sending
anything, and reading the queue first would call that a clean send.

**Attendance is read separately, and honestly.** "Lessons received from WL" comes
from `attendance`, not from `lesson_signoff`, so a lesson the sync dropped - which
creates no row at all - still appears. Students outside the eligible group are
counted apart, since no sign-off is expected for them and reporting the raw
difference would cry wolf daily. A read that fails prints "not available" rather
than substituting the sign-off count.

Proved by mutation, eight of them, each confirmed red then restored: report a dead
queue item as retrying; collapse every `pending` lesson into "not sent"; substitute
the lesson count for an unavailable attendance figure; settle the timezone offset
once instead of twice (caught by Auckland, 27 Sep 2026, where one pass lands an hour
out); drop the signed short-circuit so a dead filing item hides a signature; drop the
approval-gate branch; ignore the gate flag so an unapproved row reads as held even
with the gate off; count approval holds as problems on the subject line.

**NOT DEPLOYED, and deliberately inert until it is turned on.** `SIGNOFF_DIGEST_TO`
is unset everywhere, so the command runs green and sends nothing. Before setting it:
turn the hourly sync back on. Shipped while the sync is off, the digest mails the
same 259-lesson backlog every morning until nobody opens it - which is the exact
failure `alerts.yml` was built to avoid.

### The scheduled sync failed 9 runs in 12, 11-17 Dec 2026 - fixes written, not deployed, maintenance not done

Every failure in Actions runs #332-#343 (except #336, #341, #342, all green) was the database timing out:
`57014` (statement timeout, ~8 s) or the client's 30 s - never WellnessLiving, auth or the code. The
`[table=…]` named in `sync_run.error` was `sync_queue`, `purchase` (receipt_sync), `attendance`
(lesson_signoff_sync, and the report through it) or `session` (attendance_sync).

Causes, measured read-only on 17 Dec:
- **All 24 passes started in the same second** (one wave). Most failures landed in a run's first
  0.1-5 minutes - the seeds colliding - and the rest on `sync_queue` with several passes claiming at once.
- **Four slow reads even on an idle database:** the receipt seed (4.6 s, offset, no index), the session
  seed (offset, up to 2.8 s a page deep in 50,054 rows), the sign-off candidates (2.3 s, no index), and
  `sync_queue` reads under write churn. Together they crossed the timeout.
- **The schedule barely ran:** `0 * * * *` started a run only every 8-20 hours (GitHub delays and drops
  schedules at :00), so each run carried a bigger backlog.

Written (branch `features/sync-reliability`):
- `0091`: two partial indexes - unpriced purchases, attended visits. Indexes only; reversible.
- Receipt seed and session seed page **by key**, not offset (`sessionKeysByKey`, on the primary key; one
  `order=` where there were two). Compared against the old reads on the dev database: purchase 90 = 90,
  session 50,054 = 50,054, nothing missing, nothing extra; the slowest session page 359 ms against 1,125.
- `enqueue()`'s two dedupe reads (active targets; the 24-hour fresh-done window, 28,737 session_attendance
  rows on 17 Dec) page **by key** too, through one shared `afterRowFilter` ("after this row", plus a lower
  bound on the leading column so the index can seek). Fresh-done compared on the dev database: 28,737 =
  28,737, nothing missing or extra; slowest page 589 ms against 1,232 by offset, every page 548-589 ms.
- `runFullSyncPassParallel` takes a `ParallelPacing`; the CLI's `sync:full-parallel` passes
  `SCHEDULED_PACING` (starts 2 s apart; at most 3 of purchase, profile, client_session, purchase_element,
  attendance at once; a pass that waited is held to the run's remaining budget). Default `NO_PACING` is
  today's behaviour, unchanged. Every `after` wait is kept; the job list is untouched.
- `sync.yml`: `17 * * * *` - hourly at :17, off GitHub's :00 peak and clear of queue-prune (:50). Every
  2 hours was proposed and refused: three jobs resume a WL report across runs, and its 3-hour handle
  needs the schedule to fire three times inside it (`tests/report-handle-ttl.test.ts` failed on it).

**No frontend change, no API change, no change to sign-off behaviour.**

**Not done, in order (RUNBOOK §8h):** with `sync` and `queue-prune` disabled and no run in progress -
the bloat check, `vacuum (full, analyze) public.sync_queue;` (locks the table for minutes), `0091`.
`0074` is ALREADY APPLIED - confirmed 17 Dec 2026 in the SQL editor: `pg_class.reloptions` for sync_queue holds
all four of its autovacuum settings (2000 / 0.02 / 2000 / 0.02). Do not run it again. Then re-enable both workflows and run `sync` once by hand. Then merge this branch to `dev`
and `main` - the schedule change only takes effect from `main`.

### The approvals queue is read a page at a time, 16 Dec 2026 - written, not deployed, portal half on its own branch

/admin/approvals asked the service for the whole queue in one read: up to 200 lessons, each student's
parent resolved before the answer, so the page's speed was the backlog's size. PR #83 made each lookup
once per student and parallel; this makes the read the size of a page instead.

- `GET /api/signoff-approval?page=N&limit=M` - one page (25 by default, at most 100), ordered
  `dt_start_utc, id` so lessons sharing a 5:30 PM slot cannot land on two pages or none. Only that
  page's students are resolved.
- With it: `total` (the whole queue - the tile said **200** while **221** waited, because it counted the
  rows it was sent), `page`, `page_size` and `oldest_lesson_date_iso` (`awaitingApprovalSummary`: a
  `count=exact` and a one-row read, no parent lookups).
- **No `page`, no change**: the first 200 and none of the new fields, so the live portal keeps working
  between the two deploys. Deploy this first.
- New `SupabaseClient.count` - PostgREST's total from Content-Range; a missing total throws, never 0.
- Tests: paging, tie-break order, page past the end, whole-queue summary, empty and malformed cases;
  the route's paged/unpaged answers and `readPaging`'s leniency; `count`'s header handling. Eleven
  mutations, each red.

**Not done:** the portal half (`spin-dj-pathways`, branch `features/approvals-paging`); nothing deployed.

### The approvals page went blank behind a 23-second read, 16 Dec 2026 - fixed, not deployed

**The studio could not see its queue at all.** Every load of `/admin/approvals` logged
`signoff_queue { outcome: 'unreachable' }` and drew the red banner instead of the lessons.
`unreachable` is the narrowest of the portal's four outcomes — it means the `fetch` itself
threw, not that anything answered badly — and the service was answering: probed from
outside, `royalty-reporting-psi.vercel.app` resolved and returned 401 to an unauthenticated
call in **1.08s**. The same call with the portal's own token took **23.25s** and returned
200. The portal aborts at 20.

So nothing was down, misconfigured or refusing. `SIGNOFF_SERVICE_URL` was right,
the token matched, DNS was fine. The read had simply become slower than the page
that waits on it.

**The cause was a loop, and the loop was a known one.** `awaitingApproval` awaited
`parentMapping` per row and then `personName` per row, one after another, inside the same
`for`. The 10 Dec work that found exactly this problem in `awaitingMapping` — 64 students,
18–20s serially — fixed that reader and **left this one serial**, because the queue was
short at the time. With the approval gate on and nobody releasing lessons, the queue grew
to the 200-row cap:

| | |
|---|---|
| lessons waiting (the `QUEUE_LIMIT` cap, so the real backlog is ≥ this) | **200** |
| distinct students behind them | **75** |
| students needing a mapping (`unmapped_count`) | 21 |
| round trips, worst case, before | up to **400**, serial |

**The unit was wrong, not just the concurrency.** A student's mapping is one answer
however many lessons they are holding, and a guardian's name is one answer however many
children they sign for. Resolving per student and per parent cuts 400 lookups to 75 plus a
handful, and `resolveInBatches` — now shared with `awaitingMapping` rather than copied —
runs them 24 at a time. Four waves instead of four hundred queued calls.

**One loop in two places is how one of them stays broken**, which is the lesson worth
keeping: the batching existed, was correct, was commented with its own measurements, and
was three hundred lines away from the loop that needed it.

`api/signoff-approval.ts` also gains `maxDuration: 60` in `vercel.json` — it was the only
API route missing one, and the heaviest read was the one running on the default.

Proved by mutation: putting either lookup back in the row loop, widening the wave to
everything at once, dropping the null-uid guard, or removing the parent dedupe each turns
the suite red.

**NOT DEPLOYED.** The approvals page stays blank until this reaches
`royalty-reporting-psi`. Nothing is lost meanwhile — the lessons are in the database and
the gate still holds; they cannot be seen or released.

### Signed PDFs filed under the studio's names, 16 Dec 2026 - written, not deployed (HRRAFEBAV-191)

The first real submission on the studio's form signed its lesson but was never filed: the form's
Google Drive integration names PDFs `<First>-<Last>-<MM-DD-YYYY>.pdf`, and the filer looked only
for `<submission id>.pdf`. Four PDFs sat in the drop folder.

- **Drop folder:** a PDF is now this submission's if it is named `<submission id>.pdf` **or ends
  `-<submission id>.pdf`** - the studio is changing its form to
  `<First>-<Last>-<MM-DD-YYYY>-<submission id>.pdf`. Found with `name contains '<id>'` (Drive
  matches hyphen-separated words, measured on the folder) and then checked exactly, so a longer
  number that starts with the id is not taken.
- **Filed name:** `First-Last-MM-DD-YYYY.pdf`, the studio's own pattern, **without** the start time
  added in November. Two lessons on one day for one student now share a name in the same folder;
  both are kept, each tagged with its lesson.
- The 24-hour missing-PDF email now says the name must end with the Submission ID.
- 10 new tests (1,416 in all); format, lint and typecheck clean.

**Not done:** the new name shape has not been seen on a real upload - the studio has still to change
the integration. PDFs already in the drop folder without the id stay there; each can be renamed by
hand to `<submission id>.pdf`, and the next run files it. `0072`'s column comment on
`drive_file_name` still shows the old pattern (no migration for a comment).

### The studio's Jotform form, 16 Dec 2026 - code written and verified on the form; not deployed (HRRAFEBAV-190)

The sign-off form moves from the developer's text-box test form to the studio's own form
(`263491914580463`, "Clone of Student Lesson Confirmation Form (DO NOT DELETE)"): a Full Name, a
Date Picker, three dropdowns (Teacher Name, Course Code, FI) and a new **Lesson Time** field.

- **Link:** `buildPrefillUrl` writes each field in its own shape (`student[first]`/`[last]`,
  `date[month]`/`[day]`/`[year]`, `lessonTime[timeInput]`/`[ampm]`) and names each dropdown
  value as **the form's own option**, read from the form once per pass (`lesson-signoff-options.ts`):
  alias first, then ignoring capitals, spaces and hyphens. Four aliases are built in, confirmed by
  the studio 16 Dec 2026 (`Robert Sewall`→`Rob Sewall`, `METROPOLITAN`→`METDEV`,
  `Brightway Living & Learning`→`BLL`, `Music Lee Inclided Guy`→`Music Lee Inclined Guy`);
  `SIGNOFF_OPTION_ALIASES` adds more. So the form's dropdown lists did **not** need changing: 314 of the
  316 recorded lessons map to an existing option in all three (measured against the live form);
  the other 2 have no FI by design - held as `multiple-fi`.
- **Hold:** a value with no option holds the lesson as `missing-detail` (approval queue: no link)
  rather than emailing a blank required dropdown. An unreadable option list fails open.
- **Check:** object answers read into text; dates and times compared as a date and a time; the
  dropdowns through the same aliases and key; Lesson Time only on submissions that carry it, so
  the old form's stored submissions are still judged.
- **Verified:** the form's settings and options through the API; prefilled links built by this code
  opened on the form for three cases (nothing submitted by us); one real test submission (made-up
  student) read back through the API and judged `signed` by this code, with five negative cases
  refused. 71 new tests; fourteen mutations, each red. No migration, no portal change.

**Not done, and needed before go-live:**
- **Configuration:** `JOTFORM_FORM_ID` and `JOTFORM_API_KEY` (from the account that owns the form)
  are set only in one developer's local `.env`. GitHub secrets and Vercel still point at the old
  test form - change them together, deliberately, with the approval gate on and reminders paused.
- **The form:** the three dropdowns are not Read-only (a changed value is refused by the check, so
  safe); the Course Code box is too narrow to show long names; the test submission should be
  deleted from the Inbox.
- An end-to-end run with a **real** lesson id (store, match, sign, file the PDF) has not been done.

### Reminders can be stopped entirely, 10 Dec 2026 - flag written, not yet set anywhere

**The approval gate only ever held the first email.** `lesson_signoff_remind`
selects on `status = 'sent'` and never reads `approved_at`, because by then the
decision to write to that family has been taken. On 9 Dec 2026 that turned out to
matter: a deployment in testing was still reminding real parents on schedule, and
the link in those reminders pointed at a Jotform that had exceeded its quota, so
every click reached an error page. A parent replied to say she could not sign.

`SIGNOFF_PAUSE_REMINDERS` (off unless explicitly on) stops the ladder: no reminder
to anybody, the pass reporting `skipped` and naming the flag so a paused pass does
not read like a quiet one. Everything else is untouched — lessons are still created,
still queued for approval, and an admin can still release one to a typed address. On
a testing deployment, the only sign-off mail that can leave is now one a human chose
to send.

**It pauses, it does not cancel**, and that is the part to remember. `reminder_count`
does not advance, so every step that falls due meanwhile goes out on the first pass
after the flag comes down — turning it **off** is the dangerous move, not turning it
on. At the time of writing, 25 lessons are `sent`, unsigned and already due a
reminder, all addressed to real parents. RUNBOOK §7 has the query to count them.

**Not set anywhere yet.** The hourly workflow is disabled by hand, which also stops
every other sync; setting this flag is what lets the rest of the system run again.
Still open: the Jotform form itself is a developer test form on a personal account,
and the production form belongs on the studio's own account — see WL-API-NOTES.

### A parent WellnessLiving does not have can be named, 9 Dec 2026 - migration written, portal half in progress

The studio asked whether they must create a WellnessLiving profile for every
parent before the sign-off mapping will accept them. **They do not** — 0075 built
`parent_email` for exactly that case and 0083 gave it a per-student unique index
on the folded address. Nothing had ever written it: the portal's Link-parent flow
only offered parents chosen from `signoff_admin_person_search`, and its own save
route said why in a comment — "that case is not offered here yet: until the
studio meets one, the honest thing is to not build a second way in". The studio
has now met one, which is the condition that comment named.

`0089` adds what the typed fallback was missing: a name. Until now such a mapping
could not carry one, so the parent was greeted `Hello,` and showed as a blank in
the admin list. See the migration table in ARCHITECTURE.md for why this does not
reverse 0088.

**Not applied anywhere yet, and the portal half is unfinished.** Task 046.

### Two mailboxes: the studio's and the operator's, 4 Dec 2026 - written, variables not set

Parent- and studio-facing mail now sends from the studio's own mailbox; the alert
sweep keeps the operator's. Split by RECIPIENT, so there is one rule rather than
a decision per email:

| Mailbox          | Sends                                                                  |
| ---------------- | ---------------------------------------------------------------------- |
| `STUDIO_SMTP_*`  | the sign-off form, its reminders, the month-end report, the missing-PDF notice |
| `SMTP_*`         | the alert sweep only                                                   |

**Why a second connection and not a second `From`.** Google sends only as an
address the authenticated account owns, and on a mismatch it **rewrites** the
`From` to the authenticated user rather than refusing. A studio `From` on the
operator's connection would have reached parents as a developer's personal
address with nothing failing to say so. RUNBOOK already recorded this
(`SMTP_FROM` "must equal `SMTP_USER` on Gmail; it rewrites any other sender") —
the design follows what was already measured rather than rediscovering it.

**A half-configured block refuses to start.** Every other optional block here
degrades safely; this one degrades into exactly the invisible failure above, so
`studioSmtpProblem()` makes all-five-or-none a startup error that names the
missing variables. Empty strings count as unset, because an unset GitHub secret
arrives as `""` and must not trip the refusal on a deployment that never
configured any of it.

**One place decides which mailbox**, `studioSmtpClient`, so "which mailbox sent
that" has a single answer instead of six call sites each reaching for a config
block. Unset, it falls back to the operator's mailbox — the pre-4-Dec behaviour —
so applying this release before setting the variables changes nothing.

**Found on the way: neither SMTP password was ever redacted.** `credentialValues`
listed the WL, Supabase, GHL, Jotform and Drive credentials and no mailbox
password. The only thing keeping an app password out of a log line was
`smtp.ts` returning `error.name` instead of `error.message` — a choice in one
file that the next caller to log a mailer error in full would have undone. Both
passwords are now scrubbed before the logger fans out.

**Not done, and it is yours:** `STUDIO_SMTP_*` has to be set in **Vercel and
GitHub Actions secrets**, in one go. Vercel runs the instant send; the workflow
runs the reminder ladder and both reports. A split sends one lesson's form and
its +3-day reminder from different addresses to the same parent — the same class
of split that let `SIGNOFF_REQUIRE_APPROVAL` be live on Vercel while the hourly
run ignored it entirely. Until the block is set, everything sends from the
operator's mailbox as before.

### The sign-off email is the studio's own text, 3 Dec 2026 - written, needs `0088` applied

The studio supplied the wording and it ships as given. Three things in it the
code could not do before:

- **`Hello <first name>,`** needed the name. `signoff_parent_recipient` returned
  five keys and none was a name; `0088` adds `parent_first_name`, resolved live
  from `person`. **`0088` is not applied yet** - until it is, every greeting is
  the fallback `Hello,`, which is correct behaviour and not a failure.
- **"Review & Sign Form" as a link.** `toHtml` escaped every character and built
  no anchors, so the mailer gained `htmlEmail`/`htmlLink` and `MailEnvelope` an
  optional `html`. A plain string passed to `htmlEmail` is still escaped; only an
  `HtmlFragment` is trusted, which is why `htmlLink` returns an object rather
  than a string - a caller cannot pass unescaped markup by accident.
- **The plain-text half keeps the bare URL**, because an anchor is invisible to a
  text-only client and the parent would have nothing to click.

**Two things were decided against the obvious reading, by the studio, and are
not bugs:**

1. **The detail block is gone.** Task 042 listed Student, Date, Time, Teacher,
   Course Code and FI so a parent reading it cold could see what they were
   confirming; the new text has none of them, while still saying "if any details
   look incorrect". The trade-off was put to the studio and they kept their
   format. The details are still in the prefilled form, and the date is still in
   the ask line.
2. **"before the scheduled start time" does not match when this sends.** The
   sign-off fires once WL marks the lesson ATTENDED, so the email arrives after
   the lesson. The studio was told and chose to keep both the wording and the
   attendance trigger. Recorded here because it reads exactly like a bug and the
   next reader will otherwise "fix" one side of it.

The reminder ladder inherits the new body through a `prefix` parameter rather
than a caller prepending a line: `html` is a whole document, so prepending to
`text` alone would send a reminder whose HTML half never said it was one. An
overridden send (`sent_to`) consults no mapping, so its reminder opens `Hello,` -
correct, because the recipient is a tester and not the parent.

### The webhook dropped every attendance change, 3 Dec 2026 - fixed in code, not yet deployed

**A lesson marked attended produced no sign-off, and no log line said why.** The
approvals queue showed "No lesson is waiting for approval" while six webhook
deliveries arrived in twenty minutes. Measured on live:

- Every delivery was `wl_webhook_received`, `business: "ours"`, topic
  **`client.appointment.schedule.status_updated`**.
- The gate in `api/wellnessliving-webhook.ts` compared against a single string,
  `client.appointment.schedule.updated` — the topic task 041 measured on 30 Nov.
  Every `status_updated` delivery was answered 200 and returned on, so stage 2
  never ran.
- **The return came before any logging**, so a dropped delivery and one that had
  been acted on were indistinguishable in the log: `wl_webhook_received` and
  nothing after it. That is what made this cost a day to find rather than a minute.

Fixed by `WL_APPOINTMENT_TOPICS` — both topics — and by always logging
`wl_webhook_not_acted {reason: "other-topic" | "other-business", topic}`. Widening
the list cannot send a wrong email: the body is only a trigger, and the visit is
re-read from WL and judged by `isSignoffCandidate` either way.

**Why both topics and not just the new one.** On 1 Dec an attendance change
arrived as `...updated` and stage 2 sent the form (recorded in WL-API-NOTES). WL
fires either topic for an attendance change, so a gate that swapped one string for
the other would have broken what worked.

### The hourly backstop is failing too, 3 Dec 2026 - NOT fixed, needs an index

**With the webhook fixed, the backstop behind it is still down.** From `sync_run`:

| job                     | started (3 Dec UTC) | state      | error                                                                  |
| ----------------------- | ------------------- | ---------- | ---------------------------------------------------------------------- |
| `lesson_signoff_sync`   | 11:26:05            | **failed** | `SupabaseError: 57014: canceling statement due to statement timeout [table=attendance]` |
| `lesson_signoff_report` | 11:26:18            | **failed** | the same timeout, reached through the sheet                            |

The candidate query over `attendance` cannot complete inside the statement
timeout, so no `pending` row is written by the hourly pass either. Nothing has run
since 11:26 UTC. This is the same `attendance` table that bloat has already cost
this project twice (see the 27 Nov entry); it needs an index measured against the
live row counts, which is its own piece of work and is not done here.

**Until it lands, the webhook is the only path that creates a sign-off row.** Say
so rather than assuming the hourly pass will catch up — it will not.

### `sync_queue` is bloated, 27 Nov 2026 - written, `VACUUM FULL` not run, `0074` not applied

**The sync still fails, with the table already small.** The hourly sync of 26 Nov
23:39 UTC (Actions run 45912241531) failed in `attendance_sync`:

```
SupabaseError: 57014: canceling statement due to statement timeout
  [table=enqueue_sync_items]
```

Its seed had about 22,000 sessions to queue (22,042 were last done on 25 Nov
22:00-24:00, just leaving the 24-hour window). Thirty chunks of 500 went in during a 128 s seed;
the 31st was cancelled. A seed failure ends the pass before it claims anything,
so **15,000 `session_attendance` items are pending and none were processed.**
`attendance_sync` has failed in most runs since at least 15 Nov (24 of the last
40; 11 `ok`, 5 `partial`).

**Measured 27 Nov, read-only, through PostgREST** - after `0073`'s prune:

| query                                  | rows    | time                     |
| -------------------------------------- | ------- | ------------------------ |
| `sync_queue_estimated_rows()`          | 172,121 | —                        |
| `state = 'done'`                       | 157,121 | 1,419 ms                 |
| `state = 'pending'`                    | 15,000  | 345 ms                   |
| `state = 'dead'`                       | 0       | 1,082 ms                 |
| `work_type = 'session_attendance'`     | 112,302 | 5,341 ms                 |
| `session_attendance`, `state = 'done'` | 97,302  | 7,064 ms                 |
| count of the whole table               | —       | **cancelled, ~9,000 ms** |

A table of 172,000 rows that cannot be counted in nine seconds is not too many
rows - it is a table still occupying the space of the 1.5M it used to hold.
`DELETE` and plain `VACUUM` make space reusable; they do not return it, and the
indexes keep their size. **This answers the question task 035 left open on 13 Oct:
it is bloat.** Answered by these timings, **not** by `n_dead_tup` or the relation
size - PostgREST cannot read them. `supabase/checks/sync_queue_bloat.sql` does.

**Written (task 035):**

- `0074` - per-table autovacuum on `sync_queue`, `2000 + 0.02 × rows` for vacuum
  and analyze, so the bloat does not return. See DATA-MODEL, "Bounded is not
  fast". The numbers are arithmetic, not measured.
- `enqueue()` sends **200 rows a statement, not 500**, and **re-sends a chunk
  that hits a transient error up to 3 times** (2 s, then 4 s apart). Safe because
  `enqueue_sync_items` is one atomic statement with `ON CONFLICT DO NOTHING`.
- `supabase/checks/sync_queue_bloat.sql` - read-only; sizes, dead rows, settings.

**Verified:** `npm run verify` passes (84 files, 1,047 tests). **Not run against
a database:** `0074` and the check script are untested SQL - there was no SQL
console to run them from. Mutation-checked: each of these turns the
"enqueue survives a slow statement" tests in `tests/sync-queue.test.ts` red - the
chunk back at 500; no retry; retrying every error; retrying a 4xx; one try too
many; a pause that does not grow; no pause; skipping the failed chunk instead of
re-sending it.

**Not done - operational, in this order (RUNBOOK §8h):**

1. Run `sync_queue_bloat.sql` in the SQL editor and keep the output.
2. With no `sync` run in progress: `vacuum (full, analyze) public.sync_queue;`.
3. Apply `0074` (any time - it takes no blocking lock).
4. Deploy the `enqueue()` change, re-run the check, and watch 24 h of green
   hourly `sync` runs. A day later `dead_rows` should be in the low thousands.

**Not decided - both need the user:**

- **A failed seed could still drain what is already queued**, then report the pass
  as failed. Today 15,000 queued items wait for the next run. It changes
  `runPass` for every pass, not only attendance.
- **`attendance_sync` re-queues all 48,716 sessions every 24 hours.** That is most
  of the queue's ~58,000 rows a day and why the pass takes about an hour
  (3,152-4,563 s on the runs that had work and finished). Narrowing the seed to a date window needs a
  rule nobody has recorded: how far back attendance can still change in WL.

**Also seen, not investigated:** over 15-26 Nov the hourly `sync` started only
every four to ten hours (from `sync_run` start times), so one failed run costs
most of a day of freshness. Why the schedule is that sparse is not known.

### `sync_queue` bounded, 26 Nov 2026 - `0073` applied, prune working

The hourly sync failed in `client_session_sync` with `57014: canceling statement
due to statement timeout [table=sync_queue]` (Actions run 45712245583). The table
was ~1.16M rows (estimated): ~1,159,000 `done`, 31 `pending`, 1,001 `dead`;
~709,000 `session_attendance`. That is what `0063`'s 20-day window holds at
~58,000 rows a day — not a missed prune. The daily prune had also failed on 18,
20 and 24 Nov (3 of 8 runs), silently.

**Written (task 035, reopened):** `0073` (oldest-first prune off a new index, the
24 h floor in SQL, `sync_queue_estimated_rows()`, `prune_resolved_dead_sync_queue`);
`pruneQueue` in `src/sync/queue.ts` — resolved dead rows over 2 days, then `done`
over **3 days**, then a **300,000-row cap**; `queue:prune` records a `queue_prune`
sync_run row and exits 1 on failure so the sweep reports it; `queue-prune.yml`
**hourly at :50**. See DATA-MODEL, "Three days, hourly, with a cap".

**Changed from the ticket: resolved dead rows go after 2 days, not 7.** The proof
of "resolved" is a later `done` row, and those now live 3 days, so a 7-day wait
would have outlived its proof and removed almost nothing.

**Verified:** `npm run verify` passes (82 files, 1,008 tests). Mutation-checked:
each of these turns `tests/sync-queue-prune.test.ts` red — retention of 12 h; the
cap ignoring the 24 h floor; the cap ignoring its excess; `overCap` on running out
of batches; the age rule run before the resolved-dead step; a dead wait of 7 days
with the clamp to the retention removed.

**Why the prune failed, read from the logs:** all three runs (18, 20, 24 Nov)
died 9–15 s into `queue:prune --apply` with `57014: canceling statement due to
statement timeout` — a `prune_sync_queue` batch itself timing out, which is what
`0073`'s oldest-first index addresses. They ran at 14:17–16:13 UTC, not 05:30:
GitHub had delayed the scheduled runs by hours, into the hourly syncs.

**Narrowed, not pinned:** in run 45712245583 `client_session_sync` had finished
every item it claimed (`claimed` = `done`, 0 dead) when a `sync_queue` statement
timed out — a queue statement (claim, reclaim or the enqueue reads), not item
processing. The log does not name which; it is the table size either way.

**`0073` is applied and the backlog is cleared** (found 27 Nov: the prune runs
call functions only `0073` creates). The 26 Nov 11:40 UTC run (45812645354)
removed 500,000 `done` rows by age, then 413,690 by the cap from an estimate of
713,690, leaving ~300,000; the 27 Nov 03:18 run removed 50,527 and reported
172,648. Dead rows: 0. **The row count is fixed. The sync is not** - see the
27 Nov entry above.

### Each WL note is its own row, 28 Oct 2026 - written, `0068` not yet applied

WL joins all of a profile's notes into one string; the portal showed a client's two
notes as one card. `0068` makes `wl_client_note` one row per note (keyed by a hash
of the note, `note_key`), the sync splits the string and writes each page through
`replace_wl_client_notes()`, and `teacher_note_link` becomes one link per note with
WL's display `position`. See DATA-MODEL, "One row per note".

**Order: apply `0068`, then deploy the sync code, then run a client-list pass.** The
old sync upserts on `uid` alone, which `0068` removes - run against `0068` it fails.
`0068` does not split existing rows; the first client-list pass after it does (164
clients, 676 notes on dev). The portal change that sorts studio notes by the link's
`position` needs `0068` - that column does not exist before it - so deploy it after.

`0067` **is applied on dev** (found 28 Oct: the trigger is on the table, 339 links).

### WL notes become teacher notes, 28 Oct 2026 - written, `0067` applied on dev

Task 037. A WellnessLiving profile note is now a row of `app.teacher_note`, kept by
a trigger on `wl_client_note`: a student's note is a public note to them with no
author, a teacher's is their own private note, and `app.teacher_note_link` records
which notes came from WL. The two `0065` functions are dropped. See DATA-MODEL,
"Into `teacher_note`, by trigger".

**Release order: the portal change first, then `0067`.** The portal's two note
routes (`spin-dj-pathways`) read WL notes from `teacher_note` and no longer call
`my_wl_note()` / `my_students_wl_notes()`; applied first, `0067` would leave the
deployed portal calling functions that no longer exist. Before `0067` the new portal
simply shows no WL notes.

Not yet done: `wl_client_note_portal_read.sql` run against dev.

### WL client notes sync, 19 Oct 2026 - code complete, `0064` not yet applied

The note studio staff write on a WellnessLiving profile ("$15 VIP Discount
Monthly") now syncs into `wl_client_note`, one row per client, from the Client
List report the sync already reads — no extra API call. Stored as WL's HTML and
as plain text; deleted when WL reports `has_note: false`; staff-only (RLS on, no
policy), because `person` is readable by its own client. See DATA-MODEL, "The
profile note".

**Until `0064` is applied, the client-list pass fails** — it now writes a table
that does not exist yet. Apply the migration before deploying this code. The first
pass after that fills every note; nothing needs backfilling by hand.
`supabase/checks/wl_client_note_isolation.sql` has not been run yet.

Not stored, because WL does not return it: who added a note and when (blocked,
item 5 below).

**Shown in the portal (`0065`, same day).** A teacher sees the WL note of each
student they teach, read-only, in the Public notes view; a student sees their own
as "From the studio". **No date is shown** (`0066`, 28 Oct 2026): WL gives no
written date, and `0065`'s `note_seen_at` — when the sync first saw the note — read
like one and was dropped. The teacher's list is ordered by student name. Apply
`0066` with the portal change that stops reading `note_seen_at`. Portal changes are in
`spin-dj-pathways` (`GET /api/v1/notes`, `GET /api/v1/students/me/notes`, both tabs).
**Apply `0064` then `0065` before deploying the portal** — the routes call the two
functions `0065` creates and fail without them. `wl_client_note_portal_read.sql`
has not been run yet. Every existing note becomes visible to the student it is
about once this ships; the studio decided that knowingly.

### `sync_queue` retention, 13 Oct 2026 - written at last, backlog still to clear

`attendance_sync` failed at 01:15:53 UTC:

```
SupabaseError: 57014: canceling statement due to statement timeout
  [table=enqueue_sync_items]
```

leaving **3,500 `session_attendance` items pending**. Nothing dead, and the
failure reported itself properly - the timeout landed inside the error boundary,
unlike the 9 Oct orphaned run.

**The cause is the one this file has carried since 23 Sep: the table is never
pruned.** Measured 13 Oct:

| query                              | rows          | time                     |
| ---------------------------------- | ------------- | ------------------------ |
| `state = 'done'`                   | **1,506,074** | 3,222 ms                 |
| `state = 'pending'`                | 3,500         | 1,055 ms                 |
| `work_type = 'session_attendance'` | 943,399       | 2,354 ms                 |
| `count(*)` whole table             | —             | **cancelled, 10,141 ms** |

A count of the table no longer completes. Counting 3,500 rows through a partial
index takes a second. Growth: 532,415 (23 Sep) → 869,798 (1 Oct) → 1,506,074
`done` (13 Oct), nearly tripled in three weeks.

**Two indexes bought time; neither shrank the table.** `0050` fixed the fresh-done
dedupe read (8.5-9.7 s → 0.28-1.1 s) and said so itself: _"It does not shrink the
table, so the cleanup above is still open."_ `0060` fixed the post-drain count.
The failure has now moved to the INSERT in `enqueue_sync_items` - a third
statement, same cause.

**`0063` is the actual fix.** `prune_sync_queue(p_before, p_limit)` deletes `done`
rows past a cutoff, in batches; `pruneDoneItems` loops it; `queue:prune` runs it
from the CLI, dry-run unless `--apply`; `.github/workflows/queue-prune.yml` runs
it daily at 05:30 UTC. The :30 matters: `sync` runs hourly ON THE HOUR, so 05:00
is not a quiet slot - and on the 1st `sync-monthly` lands there too. Half past
leaves the hourly pass a clear run, and the prune is batched so an overlap costs
a lock wait rather than an outage. Still an hour before the alert sweep. Retention is **20 days**. The floor is 24 hours - `enqueue()`'s
dedupe reads the last day's `done` rows, and pruning into that window re-queues
the same work the same day - and both the CLI and
`tests/sync-queue-prune.test.ts` enforce it.

**Not done: the 1.5M-row backlog is still there.** `0063` must be applied and the
prune run against the existing rows, when the sync is idle, before any of the
measurements above change. **And one open question that changes what "done" means
here:** if the slowness is bloat rather than row count, the indexes stay bloated
after a DELETE and want `REINDEX` or `VACUUM FULL` to reclaim. `n_dead_tup` from
a SQL console settles it; PostgREST will not answer it. Task 035 carries both.

### A student signs in, 9 Oct 2026 - end to end, against live

`0054` is **applied**, custom SMTP and the `{{ .Token }}` template are
**configured**, and a student has completed the whole round trip: a code
requested through the portal's own form, delivered to a real inbox, exchanged
for a session, linked to exactly one `identity`, and a dashboard rendered from
that student's own rows under Row Level Security.

That closes the three things the 8 Oct entry below left open — the unapplied
migration, the unconfigured sender, and the demo student id in the dashboard
path, which `spin-dj-pathways` `e675a3a` replaced with `/students/me`.
`DEMO_STUDENT_ID` no longer appears anywhere in that app.

**What this does not yet cover: teachers.** All 47 of them have an email and an
`identity` row, and not one can sign in — `app.identity_for_email()` joins
`app.student` only, and every policy in `0053` resolves "me" through
`app.current_student_id()`. Measured 9 Oct 2026 and scoped as **task 032**
(read-only roster, no writes). The measurement's one sharp finding: every teacher
address also sits on an orphaned duplicate student row, which is harmless, except
for one teacher whose address resolves to two identities and who is therefore
refused like a stranger. Task 032 records the case rather than tie-breaking it.

### Portal sign-in, 8 Oct 2026 - the policies are applied, nothing has signed in yet

`0053` is the migration DATA-MODEL.md has been pointing at since `0048`: one auth
anchor on `identity`, `0010`'s five policies re-pointed through it, SELECT policies
on the ten `app` tables the dashboard reads, and `link_signed_in_identity()`.
**Applied 8 Oct 2026** in the Supabase SQL editor, like `0039`–`0049`. The
migration's own trailing checks pass: all five helpers are `SECURITY DEFINER`
with `search_path` pinned to `""`, which is what keeps a definer function from
being an escalation route.

**The isolation check passes, and finding that out found a bug that would have
broken every sign-in.** `link_signed_in_identity()` used `min(i.id)` to pull the
single matching identity, and PostgreSQL has no min/max _aggregate_ for `uuid` —
the type sorts, so it reads as though it should work. `check_function_bodies` only
syntax-checks a plpgsql body, so `0053` created the function cleanly and it raised
`42883` on the first call: every first sign-in, for everyone. `0053` was amended in
place to use `(array_agg(i.id))[1]` and re-run, and the check then passed in full —
A and B (a student reads her own rows), C (and not the other student's), D (signed
out reads nothing), E (the first sign-in link, its idempotence, and its identical
refusal for an ambiguous and an unknown address) and F (one auth user cannot hold
two identities).

The check needed three fixes of its own to be worth believing, and each is worth
knowing:

- D assumed `anon` reaches the table and is filtered to zero rows. `0053` revokes
  anon outright and table privileges are checked _before_ row security, so the
  refusal is the pass and a count asserted the weaker guarantee.
- Every `FAIL` line now travels in the closing exception, not only in a `NOTICE`.
  The Supabase SQL editor does not surface notices, so the first full run said
  five checks failed and named none of them.
- The `like '__pa_%'` guard that proves the rollback took was unescaped. `_` is
  LIKE's single-character wildcard, so it matched three real students' surnames
  and reported a clean rollback as surviving test data — printing their names to
  do it. Now `like '\_\_pa\_%'`, re-run, zero rows.

**The suite is live, measured not asserted.** Dropping `student_self_select` and
re-running turns exactly A1 and C1 red — the two assertions that read `app.student`
directly — and nothing else. A2, A3 and B1–B6 stay green because they resolve
through `app.current_student_id()`, a `SECURITY DEFINER` helper that does not run
under the caller's policies, and the dependent policies match on that helper rather
than reading `app.student` themselves. One notion of "me" is why removing one
policy does not quietly take the rest with it. The policy was restored by re-running
`0053`.

`rls_isolation_test.sql` passes too, so the WellnessLiving mirror still isolates
after `person.auth_user_id` was dropped — and because that test now links through
the hub, it re-proves `0040`'s trigger fires. Its anon section expects zero rows
rather than a refusal, which is right for `public`: Supabase's bootstrap grants
anon there by default. That is the same gap `0053` had to close for `app`, where
nothing granted anything and the policies would have been theatre.

**The sign-in is closed, by decision of 8 Oct 2026.** A code goes only to an
address already in the database, and signing in never creates an account. Supabase
Auth issues the code rather than a hand-rolled OTP table — every rule here is
`auth.uid()`, and a home-made OTP issues no JWT, so RLS could never engage and
every route would keep the service-role key.

**The closed door was closed against everyone, and `0054` is the key — found by
running the form, 8 Oct 2026.** The first real attempt at a sign-in returned the
cheerful 202 the design calls for and no email, and the cause was not the SMTP
everyone expected:

```
POST /auth/v1/otp  ->  422 otp_disabled  "Signups not allowed for otp"
auth.users ......... 0 rows
```

`shouldCreateUser: false` makes Supabase Auth look for an existing row in
`auth.users`. The rule "a code goes only to an address already in the database"
means `app.student`. **Nothing in the flow had ever written to `auth.users`**, so
every student was refused before delivery was attempted — and because every
refusal is deliberately identical, this looked exactly like the unconfigured
sender. The sign-in had been unreachable since the first commit and the uniform
202 is what hid it. A reminder that a design which refuses to explain itself to an
attacker also refuses to explain itself to you.

`0054` makes the portal provision the auth user itself, for an admitted address
only: `app.identity_for_email(text)` carries the matching rule,
`link_signed_in_identity()` now calls it instead of resolving inline, and
`/auth/otp` calls it before creating anything. `shouldCreateUser: false` stays —
the account is opened against a student row the studio already had, never on an
address nobody vouched for. **Applied 9 Oct 2026** in the SQL editor, like
`0039`–`0053`, and exercised the same day by a real sign-in.

**Email does not identify a student, measured before the rule was written:**

|                                   |                                        |
| --------------------------------- | -------------------------------------- |
| `app.student` rows                | 1,297                                  |
| no email at all                   | **17** — cannot sign in by email, ever |
| addresses on more than one row    | **51**, covering 123 rows              |
| worst collision                   | **16 rows share one address**          |
| `identity.auth_user_id` populated | **0**                                  |

So the rule is **exactly one match or no code**, and zero, two and sixteen are
reported identically — a form that answers differently is an oracle for who has an
account. **1,112 of 1,250** student identities can sign in under it; the remaining
138 need a human, and RUNBOOK §10 says what to do with each.

**Two bugs found in the portal on the way here, both fixed** (`spin-dj-pathways`,
commit `1055ff3`). Its Supabase client had no `db.schema`, so it read `public`
while `0047` had moved the tables to `app` — **the dashboard route had returned
nothing since `0047` landed**, invisibly, because the UI falls back to fixtures on
a failed fetch. And it passed every attended session id into one `.in()` filter,
which exceeds the URL limit past ~300 ids; `attendance_record` holds 45,987 rows
across 904 students and **21 are already over that**.

**The portal now has a real sign-in, and it is not yet connected to what it
shows.** `spin-dj-pathways` gained `@supabase/ssr`, a cookie session, a guard in
front of `/student`, the two-stage OTP screens in place of the role picker, and a
sign-out that actually ends the session rather than navigating away from it. Next
16 renamed `middleware.ts` to `proxy.ts`, which no Supabase guide reflects yet.
Everything runs server-side through route handlers, so no anon key or auth code
reaches the browser bundle.

**The gap this entry recorded is closed.** The dashboard fetched
`/api/v1/students/<DEMO_STUDENT_ID>/dashboard`, so a student who signed in
successfully still saw the demo student's data — real sign-in, somebody else's
rows. `/students/me` replaced the id in the path (`e675a3a`), and the SMTP
blocker that kept any of it from being exercised is configured. See the 9 Oct
entry above.

### A completed pass reported `failed` and orphaned its run, 9 Oct 2026 - fixed in code

`purchase_element_sync` drained its whole queue and was logged as a failure:

```
{"msg":"pass failed","job":"purchase_element_sync","state":"failed",
 "claimed":0,"done":0,"requeued":0,"dead":0,"itemsRemaining":-1,
 "error":"57014: canceling statement due to statement timeout"}
```

**Every number in that line is a placeholder.** `claimed`/`done`/`dead` are the
zeros `runFullSyncPassParallel`'s catch fills in, and `itemsRemaining: -1` is its
"unknown" sentinel — the signature of an exception that escaped `runPass`
entirely, not a measurement of a pass that did nothing. The work had in fact
finished: `purchase_item_element` read 399,140 done, 0 pending, 0 failed, with
its last change at 11:09:57, nine minutes before the timeout at 11:19:08Z.

**The cause was the count, not the sync.** `countEligible()` runs after the drain
to fill `items_remaining`, and sat outside the try/catch that records a pass
failure. Its statement timed out, threw past `closeRun()` — the only thing that
moves a run off `running` — and left the row open for `abandonStaleRuns()` to
retire half an hour later. The same table it was counting had just been drained
without trouble.

**Why that query was slow** is `0060`: nothing indexed
`state = 'pending' and work_type = ? and next_attempt_at <= ?`. On an idle
database, returning no rows, it took 2,638 ms for `purchase_item_element`
(399,140 queued) against 849 ms and 697 ms for the other large queues — slowest
where it finds nothing, the same shape `0050` fixed for the dedupe read. Under a
live pass that reaches the statement timeout.

**Fixed both ends.** `0060` adds the partial index. `countEligibleOrUnknown()`
reports a failed count as `UNKNOWN_REMAINING` (`-1`) and the pass closes
`partial` — never `0`, which would read as drained and move the completion
watermark on a count that never ran. `tests/sync-pass-count-failure.test.ts`
drives a whole pass whose post-drain count throws: restoring the unguarded call,
or making the sentinel `0`, each turns it red.

**Same family as 5-7 Oct.** Four `57014` timeouts on `sync_queue` plus one
`HTTP 502` hit `attendance_sync` and `purchase_element_sync` — the two largest
queues — across those three days. Those runs recorded their failure properly;
this one did not, because of where the timeout landed.

### The transaction reports read nothing for six days, 2-8 Oct 2026 - fixed in code

Found by reading `sync_run` and `sync_job_state` on 7 Oct, not by an alert.
**No run failed.** Every run of `tx_item_sync` and `tx_payment_sync` since
2 Oct 13:45 UTC ended `partial` in about 5 seconds with 0 rows, and
`pay_transaction` was last written **1 Oct 12:46 UTC**.

**Measured cause.** `runPass` ended the moment a batch claimed nothing. A report
pass asks WL for a build and defers its item 5 s, so the next batch claims
nothing and the pass closes. Each scheduled run did **one step**. Actions ran the
sync every **4-8 hours** (5 runs in 25 hours on 7-8 Oct), so the 3-hour handle
had always expired at the next run, and the step was "request" again. The 7 Oct 00:33 UTC
run: item deferred to 00:33:27.99, pass closed at 00:33:25.6.
`client_list_sync` escaped because its two requests take longer than 5 s, so its
item was already due when the pass looked. It finished and still closed
`partial`, because any deferral counted as unfinished work.

This is the "one WL poll per scheduled run" entry below, which named the
candidate fix. The 23 Sep fix (3-hour handle) assumed runs under 3 hours apart.

**Fixed in code, 8 Oct.** A pass that deferred an item due within a minute
sleeps until it is due and claims it again, inside its own budget, so one run
requests, polls and reads. A deferral that finishes in the same run closes `ok`.
`tests/sync-pass-deferred-wait.test.ts` drives a whole pass on a fake clock;
removing the wait, restoring the old `partial` rule, or ignoring the budget each
turns it red (mutation-checked). The schedule is unchanged: the fix makes the
gap between runs irrelevant rather than trying to shorten it.

**Not yet confirmed against live data.** Proof is `tx_payment_sync` and
`tx_item_sync` closing `ok` with `last_clean_completion_at` moving, and
`pay_transaction.synced_at` newer than 1 Oct. Scheduled runs only pick this up
once it is merged to `main`.

### The transaction reports were missing 42% of the money, 1 Oct 2026 - fixed in code

Found by reconciling the API against a portal CSV export, not by any error. Both
transaction reports (739, 799) were requested without `o_purchase_accrual_cash`,
which WL treats as **Cash** mode. Cash mode silently drops every sale settled
from a client's account balance, and that is how this business bills its
monthly auto-renewals. WL Support named the key once we sent them the
reconciliation.

**Fixed:** `transactionReportSpec()` in `src/wl/report.ts` now sends
`o_purchase_accrual_cash: 3` (Accrual and cash) on both reports. A test in
`tests/tx-report-poll.test.ts` checks it is on the request, the poll and the page
read. Removing the key turns 5 tests red (mutation-checked).

**Proven against the portal, read-only, 1 Oct 2026:**

|                              | Key omitted   | Key = 3           | Portal        |
| ---------------------------- | ------------- | ----------------- | ------------- |
| 739 full history: rows       | 10,851        | 34,255            | —             |
| 739 full history: total paid | $2,964,730.92 | **$5,243,133.68** | $5,243,133.68 |
| 739 full history: sales tax  | $148.05       | **$177.45**       | $177.45       |
| 739, 1 Jan 2025: net sales   | $12,087.50    | **$13,738.50**    | $13,738.50    |
| 799, 1 Jan 2025: rows        | 54            | **62**            | 57 + 5 failed |

**Since explained, the same day.** Net Sales was the wrong field: the portal sums
`o_net_sale.m_amount`, which matches it to the cent, and `m_net_sale` is $47,592.09
over on 110 Account Payments rows. Of the +1,313 items, all but 20 are explained
(manual account adjustments and later-refunded sales are not counted). The 799
CSV exports reconcile row for row for every year from 14 Sep 2020 to 1 Oct 2026.
Migration `0052` stores the portal's amounts beside the raw ones
(`m_net_sale_portal`, `m_total_paid_portal`). All in WL-API-NOTES.md.

**No reload was needed, because nothing had loaded.** Measured the same day:
`pay_transaction` and `pay_transaction_item` hold **0 rows**, so no Cash-mode row
exists to be duplicated. If either table ever holds Cash-mode rows, it must be
emptied rather than refreshed (DATA-MODEL.md).

### Still open, 1 Oct 2026 - one large read of 799 repeats rows and drops real ones

Reading 799 (Transaction View) for `1980-01-01 .. 2026-09-09` in one window
returns **1,364 rows twice** (on the pages at `i_offset` 15000 and 16000) and
**never returns 1,364 real ones**, with the row count unchanged and no error.
Reproduced on a second read of the same finished build. Read one year at a time,
the same report is clean and matches the portal's CSV exports row for row. The
sync's first load reads one window from `SYNC_HISTORY_START`, so it would store
the repeats and miss the rows. **Not fixed.** The likely fix is a first load
read in yearly windows, plus a refusal when a page carries rows an earlier page
already returned. WL-API-NOTES.md has the measurement.

**Where the tables stand, measured 14:20 UTC:** both jobs show
`last_clean_completion_at` 2026-10-01 14:17:59, and the tables hold 775 item and
742 payment rows, all dated **1 Sep – 1 Oct 2026**. So the history before
September is not loaded. These rows predate `0052` and read null in its two
columns until their window is read again.

### Superseded, 1 Oct 2026 - the transaction reports had never completed

Kept for the record; both jobs have since completed (entry above). The 23 Sep
fix (below) was **not** confirmed at the time. Eight days later both jobs still
have `last_clean_completion_at` **null**, and `page_number` is 0.

**Measured cause:** the sync is scheduled hourly but GitHub Actions does not run it
hourly. From `sync_run` since 26 Sep, passes started roughly every **4-7 hours**
(00:27 → 07:06, 15:48 → 20:43, 08:21 → 15:48 on 30 Sep). `REPORT_HARD_TIMEOUT_MS`
is 3 hours, so the next run almost always finds the handle expired. It requests
a fresh build and defers, and no run ever polls or reads one. That is the same
request-and-expire loop as on 23 Sep, now from dropped runs instead of the
schedule. `tests/report-handle-ttl.test.ts` checks the handle against the
**cron**, not against the gaps Actions actually leaves, so it stays green.

Some of these runs also fail outright on the `sync_queue` statement timeout
(entry below). **Neither is fixed.** Until they are, the accounting fix above
has nothing to write into.

### Incident, 18 Sep 2026 — the sync was dead for four days and nothing said so

Found by comparing our numbers against WellnessLiving's own reports, by hand. Not
by an alert, because the alert was broken by the same cause.

**The chain, in order.** `CRON_SECRET` was not set on the Vercel project. Vercel
Cron only sends an `Authorization` header when that variable exists, so every cron
arrived with none; [`src/http/bearer.ts`](../src/http/bearer.ts) correctly refuses
an unconfigured secret, and every invocation returned **401 in about 5ms having
reached nothing**. `client_session_sync` therefore had not run since **14 Sep**.

**What that cost, measured.** Appointment outcomes come only from
`client-sessions.ts`, and a visit is read once when booked and again after it
happens. With no runs, the second read never came:

| Week               | Total    | WL says attended | We said |
| ------------------ | -------- | ---------------- | ------- |
| 14 Sep             | 190      | —                | **1**   |
| 7 Sep              | 177      | 135              | 108     |
| 31 Aug             | 207      | —                | 173     |
| 24 Aug and earlier | ~150–200 | —                | ≈ total |

Everything to 24 Aug is healthy, so the damage is bounded to two weeks.

**Three things made it silent, and each is worth keeping in mind.**

- **The watchdog shared the failure.** `/api/alerts` 401s like everything else, so
  the one check designed to notice that nothing happened did not happen. It is now
  the only sync-adjacent thing left on Vercel's clock, deliberately.
- **`rows_fetched` is 0 on every `sync_run` row**, including a 7-minute one. A run
  reads as `ok` whether it did everything or nothing. Looking at the run table
  would not have found this. **Not fixed.**
- **`SESSION_IMMUTABLE_AFTER_DAYS = 7` assumes somebody looked.** A visit older
  than a week is never re-read, whatever its state — the rule has no notion of "we
  were not running". That is what turned an outage into permanent bad data.

**What was recovered, and what was not.** The 14 Sep week came back: `attended` 1 →
104 and rising, driven by hand through `/api/sync-job?job=attendance-close` plus a
one-shot window override (`/api/sync-window`) once it emerged that
`SYNC_DAILY_LOOKBACK_DAYS = 3` was excluding 14 Sep from the past-visit list.
**The 7 Sep week cannot be recovered** by the current code: ~30 visits are past the
seven-day rule, and reopening them needs either a code change or a targeted
re-read outside the pass. Left wrong, knowingly, and recorded here because the
royalty calculation is not written yet and must not read that week as fact.

**Two things are still open from this.** `/api/wellness-sync-all` returns **500**
(cause not yet measured — the route's `detail` field has not been read), and ~60
visits in the 14 Sep week remain `BOOK` because their queue items completed within
the 24-hour fresh-done window and will not re-seed until it lapses.

### The report jobs had never completed, 23 Sep 2026 - and nothing failed

A second, quieter consequence of moving the schedule off Vercel, found by reading
`sync_job_state` rather than by an alert. **No run ever failed.** Every one
reported `partial`, which is a normal state, so the run table said the system was
fine while two tables were empty and a third was days old.

**What was measured.**

|                                   |                                                                                              |
| --------------------------------- | -------------------------------------------------------------------------------------------- |
| `tx_payment_sync`, `tx_item_sync` | `last_clean_completion_at` **NULL** - never completed once since they were created on 18 Sep |
| `pay_transaction`                 | **no rows at all**                                                                           |
| `client_list_sync`                | last completed **19 Sep**; `person.synced_at` **4.5 days** old                               |
| every run of all three            | 3-13 seconds, always `partial`, `report_handle` null                                         |

**The cause.** These three resume a WellnessLiving report across invocations: one
asks for a build and saves a handle, a later one polls it, a later one reads
pages. `REPORT_HARD_TIMEOUT_MS` was **10 minutes**, and the poll backoff rungs are
written in seconds - both correct for a Vercel cron that re-entered in seconds.

The schedule became `0 * * * *` on Actions. From then on every handle was already
expired when the next invocation found it, so the step took the timeout branch,
cleared, and the invocation after that requested a fresh build:

```
11:18  handle null   -> request build, expires 11:28  -> defer
12:18  now > 11:28   -> clear, defer                  -> never polls
13:18  handle null   -> request build, expires 13:28  -> defer
```

Request, clear, request, clear. Step 3 was never reached, so no page was ever
read. **The cron move and the constant were each fine; their combination was
not**, and nothing in the codebase tied them together.

**Fixed.** `REPORT_HARD_TIMEOUT_MS` is now 3 hours - more than one scheduled gap,
with room for the runs Actions drops (five-hour gaps measured 22 Sep) - and the
timeout branch now re-requests inside the same invocation instead of spending one
on the clearing alone. `tests/report-handle-ttl.test.ts` parses the cron out of
`.github/workflows/sync.yml` and fails the build if the handle no longer outlives
it, so slowing the schedule and shortening the handle are now the same mistake to
make.

**Not yet confirmed against live data** - no sync pass has run since the change.
What proves it is `tx_payment_sync` reaching a non-null `last_clean_completion_at`
and `pay_transaction` holding rows.

### Still open, 23 Sep 2026 - `sync_queue` has never been pruned

Separate cause, separate fix, and **not done**. `sync_queue` holds **532,415
rows, 532,412 of them `done`**. Claim and enqueue queries measured 1.3-2.0
seconds each against it, and with seventeen passes starting at once that crosses
the statement timeout:

```
SupabaseError: 57014: canceling statement due to statement timeout [table=sync_queue]
```

`purchase_element_sync` and `attendance_sync` fail on it repeatedly;
`receipt_sync`, `purchase_sync` and `profile_sync` intermittently. It is why
`purchase` and `purchase_item` were 21.9 hours stale on 23 Sep. The queue itself
is **not** backed up - 3 items pending - so queue depth reads healthy while the
table's size is the problem. A retention window plus a scheduled cleanup is the
fix; neither is written.

**Update, 1 Oct 2026 - the read that times out is now identified; `0050` applied
to dev.** It has grown to **869,798 rows, 823,322 `done`**. Timing each
queue query alone, with no sync running, picked out one: `enqueue()`'s fresh-done
dedupe (`state = done and updated_at >= now - 24h`), which no index covered. It
took **8.5-9.7 s** on `client_visits`, `promotion_list`, `login_type_list` and
`client_list` and timed out on three of them **by itself**. Claim, `countEligible`
and the active-state dedupe were 0.3-2 s. On 30 Sep 08:21 UTC it killed **16 of
18** passes 10-52 seconds in - the "16 stage(s) crashed" digest - and its
repeated failures of `attendance_sync` and `purchase_element_sync` are two of
the five jobs that digest called overdue.

`0050` adds a partial index for that read. It does **not** shrink the table, so
the cleanup above is still open; and it does nothing for the report jobs, whose
separate cause is the entry above. Proof it worked: the same read under 1 s, and
`attendance_sync` and `purchase_element_sync` reaching `ok`.

After it was applied, the read dropped below 1.1 s on 15 of 17 work types
(`client_visits` went from 9.7 s to 0.85 s), but `purchase_item_element` still timed
out. The index was fine. The read's `order=id` made the planner walk the
primary key instead (see DATA-MODEL.md, control plane). `enqueue()` now orders it
by `updated_at, id`. Re-timed with that order, all 17 work types are 0.28-1.1 s
(`purchase_item_element` 281 ms).

A local `sync:full-parallel` with that change (11:36 UTC) finished 15 passes
`ok`. The 07:06 run on the old code had ten fail on `57014`. `attendance_sync`
still failed on `57014`: the **active-state** dedupe read had the same `order=id`
trap, and timed out for `session_attendance` (16,608 pending). It now orders by
the `sync_queue_active_target_key` columns (353 ms). **Still to confirm:**
`attendance_sync` and `purchase_element_sync` reaching `ok` on a real run.

**`tx_payment_sync` has a second, separate failure, found the same run.** The
3-hour handle now survives between runs as intended, and the job got one step
further. It then failed writing the raw page: `22P05: unsupported Unicode escape
sequence [table=raw_wl]`. WL pads sort fields with a NUL byte, which `jsonb`
cannot hold, and the existing strip only covered the typed rows (WL-API-NOTES.md).
`storeRawWl()` now strips it from the payload too. **Still to confirm:**
`tx_payment_sync` and `tx_item_sync` getting a non-null
`last_clean_completion_at`, and `pay_transaction` holding rows.

**A run that stands down could not record it; `0051` written, to apply.** A sync
was stopped at 12:29:46 UTC while it held `purchase_element_sync`. The next one,
16 s later, found the lease still valid and correctly stood down. Its close as
`skipped` was then rejected by `sync_run_state_check`, which never allowed that
state. The row stayed `running` and nothing worked the 15,981 pending
`purchase_item_element` items until a later run took the expired lease.

**Fixed in code 8 Oct (entry at the top) - the report jobs get one WL poll per scheduled run.** When the
build is not ready, the item is deferred 5-30 s, nothing is claimable, and the
pass ends. On hourly Actions that is one poll an hour. Both builds requested at
11:36 were still "not ready" at 12:30. A read-only poll at 12:40 found WL had
queued fresh builds at that moment, which finished in 6-8 s (743 and 775 rows).
WL appears to drop a build that is not read within about an hour (unproven),
which with one poll an hour can stop these jobs ever completing. Candidate fix:
let a report pass wait within its budget for a deferred build.

### The schedule left Vercel, 18 Sep 2026

A consequence of the above, and of a limit that was always there. The project is
on Vercel's **Hobby** plan: two cron entries, once a day each, 60-second functions.
Ten crons were configured. Draining one queue that day took **six invocations** —
one run a day would have taken a week.

So `sync:full-parallel` now runs hourly on a GitHub Actions runner, which has no
60-second cap, and Vercel keeps the two crons it can honour: `/api/alerts`, the
watchdog that must not share a failure with the thing it watches, and
`/api/wellness-sync-all` as a safety net. The named jobs are unchanged and still
callable at `/api/sync-job?job=<name>`. See section 7 of
[RUNBOOK.md](RUNBOOK.md).

**Nothing about the Vercel account changed**, which was the constraint asked for.

### How M03 got here

The rest of this section is the record of how each piece landed and what was
measured at the time. It is history, not current state.

The staff path (`person`) and
the purchase path (`purchase` + `purchase_item`, the royalty rows) both run end to
end — Supabase write client, writers with `raw_link`, the durable `sync_queue` loop
with per-work-type claiming, and bounded `sync_run` passes. A live run wrote 109
purchases + items across the staff uids. **Money now lands too** (task 015): a
receipt pass fills `purchase` totals, `purchase_item.m_price_total`,
`purchase_payment` and `purchase_account_credit` from `/v1/purchase/receipt` — proven
live (totals like 840/299/280, payment + account-credit rows). Each pass also now
records a `sync_job_state` row — `running` → `idle`/`paused`/`failed`, with
`last_clean_completion_at` moved only on a clean drain (the watermark a future
incremental sync will trust). The receipt pass also fills the **payer as printed**
(`purchase.payer_name/email/phone` from `a_customer`, added 24 Aug 2026 — shape per
the WL Postman collection, live confirmation tracked in task 008). **The recipient
now lands too** (24 Aug 2026): a `purchase_element_sync` pass fetches
`/v1/profile/purchase/list/element` per purchase item and fills
`purchase.uid_recipient` — with a person stub first so the FK holds, a fill-only
write (never overwrites), and a `sync_conflict` parked when two items of one
purchase disagree (the first real use of that table). Proven live: 109/109
purchases attributed across three bounded passes, 0 conflicts, 0 dead, and a
re-run seeded nothing. **Profile enrichment (P6.1) now lands too** (24 Aug 2026): a
`profile_sync` pass fetches `/v1/user` per person and merges the client's contact
detail onto `person` — crucially the **primary email**, which appears nowhere else
(the client report exposes only a secondary email), so this is the enrichment GHL
matching waits for. Merge never clobbers (WL's `""` is read as null and omitted), a
failed profile parks without stopping the others, and upsert-on-uid keeps a re-run a
refresh not a duplicate. Proven live: 20/20 people enriched with email/phone/DOB.
Coverage is bounded by who we can enumerate (staff + purchase payers/recipients) —
the wider client base still needs the client-list unblock (blocker 1).
**Membership and refund detail (P6.2) now lands too** (24 Aug 2026): the element
pass — renamed `purchase_element_sync`, because it now takes two things from one
payload — also fills `purchase_item` with `sid_value`, payment period, period
price, hold state and dates, pending cancellation, renewal and `m_refund`
(migration `0013`). The board said these come from the purchase list; a live probe
over 109 items proved they do not — that endpoint returns eighteen identity fields
— so they are read from the element payload already being fetched, at no extra
API call. The pass now seeds EVERY item rather than only unattributed ones,
because membership state changes where a recipient does not. Still to come:
the `sync_job_state` **page cursor**
(`page_number`/`report_handle`, unused until a paginated endpoint like
`/v1/report/data`); `sync_conflict` creation; and the full client base (blocked
upstream — no client-list endpoint). **Location and service detail (P5.6) now land**:
`location/list` fills `location.title` + timezone, and `service.title`/`is_package`
are derived from purchase items (WL exposes no service-detail endpoint).
**Reference lookups (rest of P5.6) now land too**: `promotion` (per-location,
`/v1/classes/promotion`) and `shop_category` (business-wide, `/v1/shop/category`)
have migration `0011`, writers, queue passes and tests — both endpoints probed live
24 Aug 2026 and both return JSON arrays, not keyed objects. Proven live: the passes
wrote 5 `shop_category` and 12 `promotion` rows, and a promotion re-run stayed at 12
(upsert, no duplicates). **Service catalogue (last of P5.6) now lands too**: the real
catalogue was found live under `/v1/appointment/book/service/{list,category}` (task
020's "no service endpoint" was only true for the `/v1/service*` family), so migration
`0012` adds `service_category`, enriches `service` with title/category/duration, and
introduces `service.is_resolved` + the `unresolved_service` view. A service in the
bookable list is `is_resolved = true`; a service only ever referenced by a transaction
stays `false` and is countable as the Q19 gap (9 bookable vs ~200 referenced). The
"unresolved service" behaviour is live for **purchases**; the same stub-don't-fail
pattern now covers **sessions** too - attendance populates (see below).

**Schedule cadence closed the retroactive-edit gap** (1 Sep 2026). The daily
windows are short by design - 3 days for appointments, 7 back for the class
schedule - which left a session edited weeks after it ran outside every window
and never re-read. The monthly route now derives its own range when nobody has
asked for one (`SYNC_MONTHLY_LOOKBACK_MONTHS`, default 2) and widens the
appointment window to match, so every calendar month is re-read once in full
shortly after it ends. An explicit ask still wins; 0 switches the cadence off.
Nothing else needed it: every other pass is unwindowed and enumerated in full
each night.

## Done

### Foundation

| Area                                                                                                                                    | Where                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Config with three secret providers, fails closed                                                                                        | `src/config/`, `src/secrets/`                               |
| WL OAuth2 with a shared, self-refreshing token cache                                                                                    | `src/wl/token.ts`                                           |
| WL client asserting `status === "ok"` centrally                                                                                         | `src/wl/client.ts`                                          |
| Failure classification: auth / transient / permanent                                                                                    | `src/wl/client.ts`                                          |
| Backoff 1s/5s/25s, requeue 1/5/25 min (rung from prior-attempt count), jittered; WL Retry-After honoured, requeued if too long to sleep | `src/wl/retry.ts`                                           |
| Batch runner: pooled, budget-aware, resumable                                                                                           | `src/wl/batch.ts`                                           |
| Internal trace ids, `runId.seq`                                                                                                         | `src/wl/trace.ts`                                           |
| Structured logging, redaction before fan-out, optional files                                                                            | `src/logging/`                                              |
| Health probes for WL and Supabase                                                                                                       | `src/health/`, `src/wl/health.ts`, `src/supabase/health.ts` |
| Shared constant-time bearer check for routes                                                                                            | `src/http/bearer.ts`                                        |
| Vercel health endpoint                                                                                                                  | `api/health.ts`                                             |

**815 tests across 69 files.** CI runs format, lint, typecheck, tests, a
fail-closed startup assertion, and gitleaks over full history on every push.

### Schema — 18 tables live on dev Supabase

`0001`–`0035` applied; **`0038` written 17 Sep 2026 and NOT yet applied** — see "In progress"). See [DATA-MODEL.md](DATA-MODEL.md) for what each holds and
why it is shaped that way.

### Tickets closed

| Ticket                                  |                                                           |
| --------------------------------------- | --------------------------------------------------------- |
| Supabase projects created and reachable | ✅ dev and prod                                           |
| Repository skeleton, CI                 | ✅                                                        |
| Per-environment settings                | ✅                                                        |
| Secrets management                      | ✅ (local `.env` / settings file; Secrets Manager unused) |
| HTTP 200 error handling                 | ✅                                                        |
| Rate limiting and retry                 | ✅ (limit later removed as unjustified)                   |
| Trace ids                               | ✅ internal; WL's own is unreliable                       |
| Person model                            | ✅                                                        |
| Purchase / payment / service            | ✅                                                        |
| Session / attendance                    | ✅                                                        |
| Sync tracking tables                    | ✅                                                        |
| Raw payload tables                      | ✅                                                        |
| Health views and RLS                    | ✅ applied + proven on the live DB (21 Aug 2026)          |

## In progress

### The roster could not say which missing mapping mattered (10 Dec 2026)

`/admin` says 131 of 218 students have no parent recorded. It could not say
which of them is holding an email up, and that is the only part of the list that
is urgent: measured the same day, **7 of those 131 students were holding 12
attended lessons**. The other 124 are children nobody has taught yet. Given
equal weight, the seven are invisible.

Migration **0090** counts them in the query the roster already runs:
`signoff_roster_rows` gains `held_lesson_count` and `held_since`,
`signoff_admin_roster` a fourth filter (`waiting`), and
`signoff_admin_roster_counts` two totals. The page gains a third tile, a
**Lessons waiting** tab beside *Needs attention*, and a line under the state
badge — *3 lessons waiting · since 6 Dec*. Those students sort first.

**In SQL, not over HTTP.** The portal's other route to this fact is the royalty
service, which resolves a mapping per student across the network and takes 3–6
seconds (see the entry below). `lesson_signoff` is in `public`, beside the
mirror the roster already joins, so this costs nothing.

**Zero for a student who is ready, whatever `skip_reason` says.** The same trap
task 047 fell into: of the 64 students holding a `no-parent` row that day, 57
had been mapped since. The gate is applied once, inside `signoff_roster_rows`,
so the badge, the tab, the total and the ordering cannot disagree — and the two
screens name the same seven students.

**`k_business` is ignored, and the migration says so out loud.** The roster is
built from the "SDC clients" member group, which has no notion of a business.
That is right for one studio and silently wrong for two, so 0090's guard raises
if any one student ever holds lessons from more than one business.

**NOT APPLIED. The SQL has never been run.** No database connection is
available from the session that wrote it — `.env` carries a Supabase
service-role key, not a Postgres URL — so the portal was built to degrade to
nothing when the columns are absent, and every number above is a prediction
computed from the same data by another route. **0089 is also recorded as never
applied**, and 0090 replaces functions 0089 replaced: 0089 goes first. Task 048.

### The lessons nobody could be sent were invisible (10 Dec 2026)

A lesson whose student has no signable parent is recorded `status = 'skipped'`,
`skip_reason = 'no-parent'`. That is still right - a lesson nobody can be sent
must not sit in the pending set being retried hourly forever - but the approval
queue reads `status = 'pending'`, so **those lessons appeared nowhere at all**.

Measured on the dev database the day this was built: **115 attended lessons
across 64 students**, 1-9 December, none of them visible to an admin. Five each
for Saara Sachdev, William O'Brien and Will Cato. The page meanwhile said "No
lesson is waiting for approval", which reads as nothing to do.

`awaitingMapping` now reads that set and the route sends it as its own
`unmapped` field. The approvals page draws it under the queue as **Waiting on a
parent mapping**, grouped by student - the unit the admin acts on, because one
mapping releases every lesson of that student's at once - ordered by how many
lessons each is holding, each row linking to the pre-searched roster.

**Read-only, deliberately.** No Send button, because there is no address to send
to; that is why the row is in this list. The remedy is the mapping.

**THE FIRST VERSION OF THIS WAS 89% WRONG, and it took one click to find out.**
It trusted `skip_reason`. That column records what was true when the lesson was
processed, and nothing rewrites it until `processLessonSignoff` next runs - which
with the `sync` workflow off is never. The first student checked by hand,
William O'Brien, read **Ready** on the roster, parent Bill O'Brien mapped, while
five of his lessons sat under a heading saying nobody was mapped to sign for
them.

Measured straight afterwards, of the 64 students in that set:

| | Students | Lessons |
|---|---|---|
| Already mapped - stale rows | **57** | **103** |
| Genuinely need a mapping | **7** | **12** |

So `awaitingMapping` resolves the mapping **live, per student**, through the
same `chooseRecipient` the sync applies - one lookup per student, not per
lesson. The already-mapped remainder is **simply not shown**. It was briefly
reported as a count beside the list - "a further 103 lessons for 57 students
already have a parent mapped" - and taken out again the same day: a line whose
content is "nothing to do about these" earns no room on a page whose whole job
is to show what needs doing. They are waiting on a sync run, not on a human.

**Resolving live cost a second bug, found the same way.** 64 students meant 64
round trips, one per student, and serially that took **18-20 seconds**. The
portal allows a read 8, so the approvals page showed *"the royalty service did
not answer"* about a service that was answering - the request was still in
flight. Two changes, both measured:

| width | 64 students |
|---|---|
| 1 (serial) | 18-20s |
| 8 | 4.2s |
| 16 | 3.1s |
| **24** | **2.3s** |
| 32 | 1.6s |

The lookups now run 24 at a time, and the portal's queue read gets its own
20-second budget instead of sharing the send's 8. A read doing real work must
not be judged by a click's patience: the page is server-rendered, so a slow
queue is a slow page load, and that is worth far more than a fast lie about an
unreachable service. End to end the page now answers in **3-6 seconds**.

The real fix would be fewer round trips. It is not available: the mapping lives
in the portal's `app` schema, this client addresses `public`, and
`signoff_parent_recipient` takes one student at a time.
`signoff_admin_roster` would answer for all of them and is granted to
`service_role`, but returns **0 rows** called that way - it is written for the
portal's own session. A bulk recipient function in `public` is the answer if
this gets slow again.

The lesson generalises: **a stored reason is a measurement, not a fact.** Any
read that acts on `skip_reason`, `status` or `sent_to` is reading what was true
at write time, and this project writes those rows on a schedule that can be
switched off.

Still worth knowing: **the approval queue will grow by itself when the workflow
is re-enabled.** Those 103 lessons promote to `pending` on the first run.

### The approvals page said what, never how long (10 Dec 2026)

Both halves of the page listed dates and nothing else, so "is this urgent"
was arithmetic the admin did in their head, per row, against today's date. And
the two halves looked alike - the queue had no heading at all, which made the
section under it read as an afterthought rather than as the other half of the
same question.

What changed, and why each one is not decoration:

- **An age on every row**, "waiting 1 day", "waiting 7 days". The number is the
  thing being decided on; the date is how you would work it out.
- **Two counts above both tables** - lessons ready to send, students blocked -
  because the page's one job is to answer "what is waiting" on sight, and the
  blocked count was previously only visible after scrolling past the queue.
- **A heading and a count on the queue too**, so the two lists read as equals:
  one you can act on, one you cannot.
- **The testing banner made quiet.** It was the loudest thing on the page and
  the least important of the three.
- **The recipient address is no longer printed twice.** The name line fell back
  to the address when a mapping carried no name, and then the muted line under
  it repeated the same string - which is every typed-in parent, and was all
  four queue rows on 10 Dec 2026.

**THE AGE IS COUNTED FROM A DATE THE SERVICE SENDS, not from the portal's own
clock**, and that is the only part of this that is a correctness question. The
portal renders on a server set to UTC; the studio is five hours behind it. A
page asking `new Date()` would age every row by an extra day for the last five
hours of each studio day - including the lesson taught that very evening, which
would be announced as waiting since yesterday. `studioToday` answers in
`SIGNOFF_TIMEZONE` and the payload carries it as `as_of`; the portal only
subtracts. An older service sends no such field and the portal then draws **no
age at all**, because a missing age is a gap and a wrong one is a lie.

**Two of the first nine mutation tests survived, and both were the test's
fault, not the code's.** The dates are plain calendar dates, and reading one
through a local `Date` is wrong only where a timezone offset or a
daylight-saving change gets in the way - so on a machine set to UTC, or to
Asia/Calcutta where this was written, the broken version agrees with the
correct one every time and the test cannot fail. Both now pin a zone:
`America/New_York` for the service's local-stamp slice, and a loop over four
zones for the portal's day count, one of which (`Pacific/Auckland`) changes
its clocks inside the measured window - local arithmetic reads 25 Sep to 5 Oct
2026 as nine days there, and it is ten.

### The approvals queue never loaded, and nothing caught it (3 Dec 2026)

`awaitingApproval` read the queue with `selectAll` and a `limit=`. `selectAll`
pages with its own limit and offset, so it REFUSES a query carrying one: it
threw a `SupabaseError` before a single request left the process, the route
turned that into a 500, and the portal showed "the royalty service refused this
portal's request" on every load. **The page had never worked** — the gate was
holding lessons with no way to release them.

Three things had to line up for this to ship, and all three are fixed:

- `awaitingApproval` had **no test of its own**. It has five now.
- The endpoint's tests **mock it out**, so they proved the route and nothing else.
- The fakes were **looser than the real client** — they accepted a `selectAll`
  query the client rejects. `assertSelectAllQuery` now holds both fakes to the
  client's own rule, and the approval fake honours `approved_at=is.null` so the
  two opposite queues can be told apart.

A fake looser than the thing it stands in for is not a test double; it is a
second implementation with different rules, and the tests then describe it
rather than the system.

### A sign-off can be pointed at a chosen address, so one lesson can be verified without emailing a family (3 Dec 2026)

Task 045 (`Tasks/active/045-signoff-test-recipient/`), asked for directly during
044's testing phase — no ticket. Subtask 184 wants one lesson proved end to end,
and the only way to prove it was to email a real household first. Now the
approvals page can carry an address field: type an address, press Send, and the
**real** flow runs with the email going there instead of to the mapped parent.

**Built:** `0087` (`sent_to`, and `signoff_approve` recreated as
`(uuid, varchar default null)`), `SIGNOFF_ALLOW_TEST_RECIPIENT` through
`flagDefaultOff` and **both** halves of `src/config/index.ts`, the `sent_to`
branch in `releaseApprovedLesson` with its `override-not-allowed` verdict, the
`sent_to` preference in `processReminder`, `allow_test_recipient` on the queue
endpoint, and the two sign-off flags finally passed in `sync-run.yml`. Four
mutations red, including turning the refusal into a fallback to the parent.

**A hole found while wiring the portal, and closed.** The address started as a
query parameter on the send-now endpoint. That put it outside the stored
approval `lesson_signoff_release` falls back on: the approval would be recorded,
the call would time out on a cold start, and the hourly pass would email **the
mapped parent** while the portal told the admin their test send was queued — the
exact failure the feature exists to prevent, arriving an hour late through the
backstop meant to make it safe. The address is now part of the approval, so
every path reads one row.

**The trap this closes.** `processReminder` re-resolves the parent from the
mapping every time, and for good reason — an admin who notices a form went to
the wrong household fixes the mapping and the reminders follow. Left alone, an
addressed send would have gone to the tester while the +3-day reminder went to
the real parent, chasing a signature for a form they never received. So
`sent_to` wins when set; null keeps meaning "ask the mapping", and ordinary
lessons behave exactly as before.

**Decided:** the complete flow rather than a preview — a test down a different
code path proves that path, not this one. Which means the lesson is **consumed**:
it becomes `sent`, so the mapped parent will not receive it afterwards. The flag
defaults **off**, the opposite of the gate's default, because each flag defaults
to its safer side.

**Not done:** `0087` is not applied, the flag is not set anywhere, and no live
run has happened. Testing scaffolding — it goes when the gate goes.

### The approval gate — all three subtasks code complete, `0086` **not applied**, no live run yet (3 Dec 2026)

Task 044 (`Tasks/active/044-signoff-admin-approval-gate/`), ticket
`HRRAFEBAV-181` subtask `182`. With `SIGNOFF_REQUIRE_APPROVAL` on — the default —
`processLessonSignoff` writes the lesson row and returns `awaiting-approval`
instead of emailing, and a new `lesson_signoff_release` pass sends the lessons an
admin has approved.

**Why it exists.** Task 042 removed the last human from the loop. Before 042,
`SIGNOFF_TO` meant the admin saw every link and forwarded it by hand; that
forwarding was manual work the automation existed to remove, and it was *also* the
only thing standing between this system and a parent's inbox. The 216
student→parent mappings were entered by hand, so the studio wants a person to see
each one before the automation is trusted end to end. **The studio has already been
told the gate exists**, in a client update drafted 3 Dec 2026.

**Built:** `0086` (`approved_at`, `approved_by`, the approved-and-unsent index,
`public.signoff_approve`), the flag through `src/config/schema.ts` and
`src/config/index.ts`, the gate inside `processLessonSignoff`,
`src/sync/lesson-signoff-approval.ts`, and the pass wired into `jobs.ts` and both
of `pass.ts`'s registries. 85 tests across the three files; nine mutations red,
including removing the gate, defaulting the flag off, and dropping each of the
three send-time re-checks.

**Decided, and recorded because the alternatives look reasonable.** Approval is a
column and not a `status` value, so the phase ends by setting the flag to
`false` and nothing else — a status value would need a second migration to walk
held rows back to `pending`. The setter is `SECURITY DEFINER` because
`lesson_signoff` is RLS-on with no policies, so its `app.current_is_admin()`
check *is* the boundary. The release pass runs whether or not the gate is on, so
turning the phase off does not strand lessons approved while it was on.

**A real defect the tests found**: the flag was declared and consumed but never
read from `processEnv` — `loadConfig` maps each sign-off setting by name, and
mine was missing, so `SIGNOFF_REQUIRE_APPROVAL=false` would have been silently
ignored and every deployment would have held forever. Caught by the config test
asserting that `false` turns it off, not by typecheck.

**Subtask `183` is also code complete (3 Dec 2026)**, in both repositories.
`api/signoff-approval.ts` serves the queue — each lesson with **the prefilled
link built by the code that sends it** — and takes a `POST ?id=` to email one
now, re-checking at send time. In the portal: `app/lib/signoff-service.ts`,
`app/api/v1/admin/signoff-queue/route.ts`, `/admin/approvals` and a second rail
entry beside Parent mapping. 21 portal tests and 15 route tests; twelve more
mutations red across the two.

The service owns the queue because a link builder copied into the portal could
drift from the one that sends, and the admin would then approve a link that looks
right while a different one is emailed — the one failure a review gate must not
have. The portal answers "is this an admin", because the service knows a token
and not a human; and the GET route's own `currentIsAdmin()` is the **only** gate
on that data, since the service reads those lessons as service_role with no RLS
behind it. The approval is written to the database before the service is called,
so a failed call answers `approved: true, sent: false` and the release pass
finishes the job.

Needs two new settings to work: `PORTAL_SERVICE_TOKEN` here and
`SIGNOFF_SERVICE_URL` / `SIGNOFF_SERVICE_TOKEN` in the portal. Unset means the
approvals page says so; the gate still holds either way, because the approval
never travels over HTTP.

**Subtask `184`, the visibility half, is code complete (3 Dec 2026).** A held
lesson now reads as **Awaiting approval** rather than disappearing into
"Unsigned": its own count in both month-end emails (shown even at zero while the
gate is on, and named first in the subject when it is non-zero), its own section
listing the held lessons and where to release them, and its own status, colour
and reason in the report sheet — where it keeps the **same prefilled link** the
parent will get, because an admin being asked to approve something has to be able
to read it. 24 new tests across the report and the sheet; eleven mutations red,
including ignoring the flag, holding an un-attended lesson, counting held lessons
as unsigned, hiding the count when the queue is clear, and dropping the form link
from a held row.

The flag is a **parameter** in both files, never read from the row, and that is
the whole subtlety: with the gate off, `pending and approved_at is null` is a send
that failed and is retried hourly, so labelling it "awaiting approval" would send
the studio to a queue that is holding nothing. The existing report and sheet
suites run with the flag `false` and are unchanged, which is the proof that
turning the gate off restores exactly what task 042 did.

RUNBOOK §7 now carries the admin's daily routine and how the phase ends — one
setting, no migration — including the two things to know first: drain the queue
before flipping it, because rows left `pending` are sent on the next pass; and an
empty value means ON.

**Still outstanding for `184`: the live end-to-end run** — mark a test lesson
attended, see it in the queue with a working link, press Send, confirm a real
email arrives and the row reads `sent`, then turn the flag off and confirm
automatic sending returns. It cannot be done from here: it needs `0084`, `0085`
and `0086` applied and both services deployed with the two new settings.

**Blocked on apply.** `0084`, `0085` and `0086` are all unapplied. `0085`
must land first or the sync cannot write a `no-parent` skip at all.


### Lesson sign-off, phase 1 — code complete, `0070` applied, no email sent yet (25 Nov 2026)

Task 038 (`Tasks/backlog/038-jotform-lesson-signoff-automation/`). Every attended
lesson of an "SDC Clients" student in a sign-off class (Music / DJ / Music
Production For Everyone, from `SIGNOFF_START_DATE` = 24 Nov 2026) gets one
`lesson_signoff` row and one email to `SIGNOFF_TO` — the admin, for now — with a
prefilled Jotform link (Student, Date, Teacher Name, Course Code, FI, and the row's
`id` in a hidden `lessonId` so two identical-looking lessons stay apart). Two new
passes in the hourly wave and a new `lesson-signoff` job: `member_group_sync`
(the FI is a WL client group) and `lesson_signoff_sync` (database only, no WL call).

**Verified:** 32 new tests, each guarantee mutation-checked (never twice, the FI
and class rules, the local start date, failed sends retried, the empty-group-list
guard). The Jotform key and test form (`JOTFORM_FORM_ID`) were checked through the
Jotform API, and a prefilled link filled all five fields in a browser; the hidden
`lessonId` field took a prefilled value and showed nothing on the page.

**Not done / blocked:**

- `JOTFORM_FORM_HOST` must be set (`form.jotform.com`); without it the pass reports
  `skipped` and sends nothing.
- The test account is on Jotform's Free plan (100 submissions a month against ~500).
- Whether the hidden `lessonId` is left off Jotform's submission PDF is unchecked —
  needs one real submission.
- A live dry run found 6 lessons from 24 Nov that would be emailed; none has been
  sent — waiting on the user's go-ahead.
- Phase 3 (Drive filing) is built — see below. The month-end merge is phase 4.

### Lesson sign-off, phase 2 — code complete, `0071` not yet applied (25 Nov 2026)

Two more passes in the hourly wave, in the `lesson-signoff` job:
`lesson_signoff_check` reads new Jotform submissions (one GET an hour) and matches
each to its lesson by the hidden `lessonId`, re-checking the visible fields;
`lesson_signoff_remind` re-sends the same link at +3 days, +7 days and 3 days before
month end (studio time, `SIGNOFF_TIMEZONE`), and sends the month's unsigned list
the day before month end. Still all to `SIGNOFF_TO`.

**Verified:** 45 new tests; 12 mutations each turned the suite red (accepting an
edited field, signing without the status guard, storing the signature URL, the
two-day gap, overdue steps as one, waiting for an unchecked submission, recording
a failed month list, studio timezone, the missed-month catch-up, the key in the
URL, the body's `responseCode`, stopping at a known page).

**Not done / blocked:**

- `0071` must be applied before deploying.
- `JOTFORM_API_HOST` (`api.jotform.com`) and `JOTFORM_API_KEY` must be set, locally
  and as GitHub secrets; until then both passes report `skipped`.
- Answer shape confirmed on one real test submission (25 Nov): parsed as designed and
  judged `signed` against the values its link carried.
- **The hidden `lessonId` DOES appear on Jotform's submission PDF** ("Lesson ID" row,
  checked 25 Nov 2026). Hidden on the form is not hidden on the PDF. The user then set up
  a PDF document template without it; that "Signed PDF Document" shows no Lesson ID —
  but it is **not returned by the submissions API**. Resolved in phase 3: Jotform's Google
  Drive integration delivers that PDF, and phase 3 files it.
- Not run against live data.
- 28 SDC students have no FI group and 2 have two; their lessons are skipped until
  the studio tags them or decides.

### Lesson sign-off, phase 3 — Drive filing, code complete, `0072` not yet applied (25 Nov 2026)

One more pass in the hourly wave, `lesson_signoff_file`: each **signed** lesson's PDF —
made by Jotform's Google Drive integration, `<submission id>.pdf` in one drop folder — is
moved into `<MONTH> / <MONTH> - UNMERGED / <FI> - <MONTH>` (the lesson's month) and renamed
`First-Last-MM-DD-YYYY-HHMMAM.pdf`. Folders are found or created. A signed lesson still
without a PDF 24 hours on is emailed to `SIGNOFF_TO` once. New `src/google/drive.ts` acts as
the studio's Google user through an OAuth refresh token (no new npm package). Jotform's own
folder settings were checked with the user first and cannot build this tree (see
DATA-MODEL.md, phase 3).

**Verified:** 28 new tests; 21 mutations each turned the suite red (filing an unsigned
lesson, no crash recovery, no per-run folder memo, the 24-hour cutoff, alerting twice, a
swallowed alert failure, no time in the name, FI case, the wrong PDF of two, the wrong tag
value, token caching and early refresh, an ignored Drive error, a file left in the drop
folder, no paging, quote escaping, the refresh token and Drive host in logs, a folder URL
as an id, the fetch allow-list, a Google host literal in source). **Not covered by a test:**
that the seed re-enqueues every hour (`freshDoneWindowMs: 0` in `pass.ts`) — without it
a lesson whose PDF arrives late would be looked for again only after 24 hours.

**Not done / blocked:**

- `0072` must be applied before deploying (after `0071`).
- The seven `GOOGLE_*` settings (RUNBOOK §1, phase 3) — the user is making the OAuth
  client and refresh token. Until then the pass reports `skipped`.
- **Run end to end locally, 25 Nov 2026**, against the user's own Drive (test root
  folder) with `SIGNOFF_TO` = the user: 6 lessons of 24 Nov emailed, one signed, the
  check judged it `signed`, and the filing pass moved its PDF to
  `NOVEMBER 2026 / NOVEMBER 2026 - UNMERGED / AIM - NOVEMBER 2026 /
First-Last-11-24-2026-1000AM.pdf`, tagged. Three fake-lessonId test submissions were
  `unknown-lesson`; the one whose PDF reached Drive stayed in the drop folder, as designed.
  Those 6 rows are real lessons with a test signature on one — reset before go-live.
- Not yet on `main`, so the hourly job does not run phases 1-3; the `GOOGLE_*` GitHub
  secrets are not set.
- **Phase 4, the month-end merge** (`FIRST LAST - FI.pdf`), not started; needs the
  grace-period answer (task 038, open question 2) before 30 Nov.

### Lesson sign-off, Jotform webhook — live, tested end to end (task 039, 26 Nov 2026)

New Vercel route `api/jotform-webhook.ts`: Jotform calls it on every submission, it answers
at once (Jotform's webhook times out after 5 s) and, under Vercel's `waitUntil`, reads the
submission back from the Jotform API, stores and judges it with phase 2's functions and, if
signed, files it with phase 3's `processFiling` under the `lesson_signoff_file` job lock,
polling up to 45 s for the PDF. Target: filed within a minute instead of at the next hourly
run, which stays as the backstop. No migration. New dependency `@vercel/functions` (pinned
3.11.1) for `waitUntil` — chosen by the user over working only inside Jotform's 5 s.

**Verified:** `npm run verify` green, 1,035 tests, 27 of them new; 11 mutations each turned
the suite red (filing without the lock, the lock not released on a throw, overrunning the
budget, re-filing a filed lesson, overwriting a known submission, storing another form's
submission, an unchecked key, an unvalidated id, the key or a host left in the log line).

**Tested end to end, 26 Nov 2026**, on Vercel production (`main`), the test form and the
developer's Drive: a real lesson link from the hourly sync (a 25 Nov lesson, FI ISS) was
signed. Vercel logged `POST /api/jotform-webhook` 200 and a `jotform_webhook` line; the
submission was judged `signed` at 13:39:16.82 UTC and the PDF was filed (`filed_at`) at
13:39:18.92 — **2 seconds**, no sync run. This confirms what the docs did not say: the
body carries `submissionID`, the `?key=` query string survives, and `GET /submission/{id}`
works on the Free plan.

**Still to know:**

- The body's exact content type was not captured (the route reads multipart, urlencoded and
  JSON alike).
- The webhook files only after the hourly `lesson_signoff_file` pass has run once on that
  database (it creates the lock's row). On this database it has.

### WellnessLiving webhook, stage 1 (listen) — LIVE on production, real deliveries accepted (task 041, 30 Nov – 1 Dec 2026)

**Deployed 30 Nov 2026** (royalty #51/#52, portal #26/#27). A manually signed test through
`www.spindjevents.com/` passed end to end (17:52 IST: portal relayed, route answered 200,
`wl_webhook_received` logged), and a wrong signature got 401. **But about 30 deliveries
relayed between 17:44 and 17:51 IST were all refused 401**, almost certainly WL's own
retries, and the route logged nothing for a refusal. Follow-up (this entry's second
change): refusals now log `wl_webhook_rejected` with a diagnosis — which likely
alternative signing scheme (V1, PHP-encoded V1, hex, decoded key, trimmed body) would
have matched, as booleans. 11 more mutations each turned the suite red; 1,114 tests.
**Answered 30 Nov, 18:39–18:43 IST:** nine real WL retries, every `wouldMatch` false,
and an **88-character** signature where WL's guide makes 44. WL signs differently from
its own guide (base64 of the hex text of an HMAC-SHA256, or HMAC-SHA512; WL-API-NOTES has
the reasoning). Third change: `wlSignatureScheme` accepts those candidates, over the whole
and the V1 bodies, all still HMACs under our key, and `wl_webhook_received` logs which one
matched; a refusal now also logs what the header decodes to. 8 more mutations caught.
**Working, 30 Nov 13:49 UTC:** after #55/#56 deployed, real deliveries were accepted
(`wl_webhook_received`, `business: "ours"`) with `scheme:
"sha256-hex-text/without-meta-php"`: the subscription is V1, signed as base64 of the hex
text of HMAC-SHA256 over the body without `meta_data`, PHP-encoded. Appointments fire
(`client.appointment.schedule.updated`). Fourth change (1 Dec): the check accepts only
that scheme and the guide's V2, the other five candidates removed; 9 mutations caught.
**Known risk:** V1 is checked against a rebuilt body, so a value PHP encodes differently
(a float like `1.0`) would refuse a genuine delivery; asking WL to move the subscription
to V2 removes it.

**Stage 2 (act) — LIVE, measured end to end 1 Dec 2026** (#57/#58). Marking an SDC
appointment attended in WL fired a delivery, the webhook sent the sign-off form, it was
signed, and the PDF was filed to Drive — without waiting for the hourly sync. An appointment
delivery for our business finds the stored visit (`k_appointment` + `uid`), re-reads it
from WL with the hourly writer, and if it is attended and passes `isSignoffCandidate` (the
hourly pass's rules, now shared, task 041 trap 1) sends the sign-off under the
`lesson_signoff_sync` lock (trap 2). The body is used for its two ids only: retries can be
days stale. 18 new tests; 14 deliberate breakages caught. **Not covered:** an appointment
booked and attended between two syncs (left to the hourly sync), and classes (topic not
seen yet).

**A lesson un-attended after its form went out — 1 Dec 2026, written, not deployed.** WL's
status can go back from Attended to Booked or Confirmed after the form was emailed, or even
signed and filed. Nothing is undone (the form, signature and PDF are real records; the
studio decides). Now: **reminders stop** for such a lesson (`processReminder` →
`not-attended`, reminder count kept, so they resume if it is marked attended again), and
the **report sheet and month-end email flag it** — sheet status "Not attended" (or
"Signed" with a warning reason), no form link, a "No longer attended in WL - check" count;
it is no longer counted as "still unsigned". One shared check, `noLongerAttended`: flagged
only when an attendance row exists and none says attended. 8 new tests; 11 deliberate
breakages caught.

New Vercel route `api/wellnessliving-webhook.ts` and `src/http/wl-webhook.ts`. WL posts to
the student portal's root (the URL it holds, unchanged); the portal's `proxy.ts` relays the
raw bytes and headers here (portal repo, its own PR). The route checks
`base64(HMAC-SHA256(WL_WEBHOOK_KEY, raw body))` against `X-Signature-256` in constant time,
answers 401 on any mismatch or an unset key (so WL retries for up to 3 days), otherwise
200 at once and one `wl_webhook_received` log line: topic, ours/other business, version,
field names, id values. **No database writes and nothing sent** — stage 1 only listens.

**Verified:** all 1,104 tests pass, 16 of them new (prettier, eslint, tsc and vitest run
separately; `npm run verify` dies on this machine's full C: drive). 10 mutations each
turned the suite red: hex digest, HMAC over a re-serialised body, any signature accepted,
an empty key opening the route, the key not trimmed, `k_business` logged, every field value
logged, a bad signature answered 200, the key not redacted, the answer waiting for the work.

**Not yet:** a real delivery accepted. Then mark one SDC
appointment and one class attended and read the log — that answers whether appointments
fire (4,412 of 4,423 sessions here), the topic, and the ids, and decides stage 2.

### Lesson sign-off report as a Google Sheet — code complete, not deployed (task 040, 30 Nov 2026)

New pass `lesson_signoff_report`, last of the sign-off passes (`after` the other four).
Every run it rewrites this month's and last month's tab of a **"Lesson sign-offs"** Google
Sheet in the root folder, laid out as a report (asked for by the user, 30 Nov): title, the
month's counts and the update time; a frozen, styled header with filter buttons; one row per
lesson with the Status cell coloured (green Signed, amber Unsigned, red Not sent), reason,
emailed, reminders, signed, an "Open PDF" link and, for unsigned lessons, an "Open form"
link; submissions that did not sign a lesson in their own section below. Every row is
fitted to its content after the column widths are set, so a two-line course code is never
clipped. Each tab is rewritten in ONE Sheets batchUpdate, so it is never seen half-written.
The sync creates the sheet and finds it again by an appProperties tag; no new id setting,
no migration. The month-end email moved here from `lesson_signoff_remind`: with the sheet it
is short (counts + the tab's link); without it, or when the sheet fails, it is the full list
as before, and a sheet failure marks the run failed only after the email has gone. Decisions
confirmed by the user: updated hourly; all lessons with a status; short email with a link.

Google's token exchange and request moved from `src/google/drive.ts` to a shared
`src/google/auth.ts`, so Drive and the new `src/google/sheets.ts` use one access token per
run; the Drive client's own tests pass unchanged. New setting `GOOGLE_SHEETS_API_HOST`.

**Verified:** new tests for the Sheets client, the tab layout, the writer, the short email
and the months kept current; 29 mutations each turned them red - among them a value sent as
a formula, the old cells or filter not cleared, a link or colour dropped, no rows added past
1,000, widths not set, the status not coloured, a raw address instead of "Open PDF", the
header not frozen, the filter running over the submissions, rows never fitted or fitted
before the widths, a second token per run, a new spreadsheet every run, a sheet failure
stopping the email, last month not kept current.
`npm run verify` green.
**Not covered by a test:** that the pass throws on a sheet failure after the email
(`runLessonSignoffReportPass` in `pass.ts`; `runMonthReport` itself is tested).

**Not done / blocked:**

- **Not run against Google yet.** Needs the Google Sheets API enabled in the Google Cloud
  project and the `GOOGLE_SHEETS_API_HOST` GitHub secret (RUNBOOK, "Monthly report sheet").
  That the refresh token's `drive` scope is accepted by the Sheets API, and that a cell-level
  link format renders as a link, are from Google's docs, not yet measured.
- Not deployed. Until it is, `lesson_signoff_remind` on `main` still sends the full list.

### Lesson sign-off classes widened to the reimbursement price sheet — code complete (30 Nov 2026)

The studio's "Reimbursement Billing Prices 2025" sheet lists seven class families. Only
three got sign-off forms (Music, DJ and Music Production For Everyone, agreed 25 Nov).
The default `SIGNOFF_CLASSES` now has all seven: Media, Podcasting and Video Production
For Everyone and A Joyful Noise were added at the user's request. No `SIGNOFF_CLASSES`
secret is set in GitHub, so the default is what runs. Private and Group Institutional
classes stay out.

**Effect:** measured 30 Nov against dev, the next run emails 5 more lessons (attended
since `SIGNOFF_START_DATE`, 24 Nov), 12 in all.

**Verified:** sign-off tests updated (the four families included, `Video Production for
Everyone` matching its lower-case "for", Private and Group classes excluded); dropping a
family from the default turns them red.

**Not done:** not deployed. The studio has not confirmed that these four families need a
signed form for reimbursement; the user asked for them to be added.

### Lesson sign-off emails in the same run as the attendance — code complete (26 Nov 2026)

**Found:** sync run #298 (manual, 26 Nov, green) emailed nothing although 10 lessons were
due. `lesson_signoff_sync` ran 11:53:30–11:53:35 UTC and found 0; `attendance_sync`
ran 11:53:31–12:52:03, catching up 26,659 items after a day of failed runs, and stored
the 25–26 Nov lessons after the sign-off pass had looked. Every pass in the parallel wave
started at once, by design, on the idea that the next hourly run catches up. But runs
take about an hour and never overlap, so "next run" was hours away (03:49, 10:21, 17:23
that day).

**Changed:** a wave entry may name passes it waits for (`after`, earlier in the same
wave). `lesson_signoff_sync` waits for `attendance_sync` and `member_group_sync`;
`lesson_signoff_file` waits for `lesson_signoff_check`. Every other pass still starts at
once, and a waiting pass starts after a failed dependency too. No migration.

**Verified:** 5 new tests in `tests/sync-full-pass.test.ts`; 6 mutations each turned them
red (waits ignored, skipped after a failed dependency, only the first dependency awaited,
an unknown name silently ignored, sign-off not waiting for groups, filing not waiting for
the check).

**Not done:** not deployed. The 10 waiting lessons are emailed by the next run either way.

### The two transaction reports — code complete, waiting on one migration (17 Sep 2026)

WellnessLiving's integrations team named two reports on `POST /v1/report/query`:
**739 "All Transactions (Item View)"** and **799 "All Transactions (Payment
View)"**. Both were probed live against dev the same day and both work.

|                                                                     | 739             | 799    |
| ------------------------------------------------------------------- | --------------- | ------ |
| Fields                                                              | 141             | 140    |
| Rows, `1980-01-01 .. today`, Cash mode (key absent, see 1 Oct 2026) | 10,913          | 10,196 |
| Rows, Accrual and cash, to 9 Sep 2026                               | **34,255**      | —      |
| Pages at `i_limit` 1000                                             | 11              | 11     |
| Full-history build time                                             | **90s**         | ~60s   |
| A 20-day window                                                     | 62 rows, **6s** | —      |

**What is built:** migration `0038` (`pay_transaction`, `pay_transaction_item`),
`src/sync/transactions.ts`, `src/sync/tx-window.ts`, two passes
(`tx_item_sync`, `tx_payment_sync`) in a new `transactions` job group on its own
cron at 03:45, both also in the parallel full sync, the monthly route widened to
re-read them over the last `SYNC_MONTHLY_LOOKBACK_MONTHS` months, and 33 new
tests. `npm run verify` is green at **815 tests across 69 files**, and two
guarantees were mutation-proven: recomputing the window instead of reading the
frozen one, and accepting a page from an unfinished build, each turns the suite
red.

**What it is waiting on, and it is not code:** `0038` has to be applied to dev.
There is no DDL path in this repository — the service role key reaches
PostgREST only and no Postgres connection string exists in any config — so the
migration is run in the Supabase SQL editor, the same way `0001`–`0035` were.
Until then both passes have nothing to write to and the first (1980 → today)
load has not run.

**Three things worth knowing before using these tables.**

_They are not yet a proven replacement for the purchase path._ The 10,913-row
count measured here was Cash mode, the accounting key being absent (see 1 Oct
2026 above). In Accrual and cash the item report returns 34,255 rows, more than
the 20,561 in `purchase_item`. Whether it covers every purchase item has not
been measured. The two sources must be reconciled before either produces a
royalty figure, and **that reconciliation is not written**.

_A refund finally has a date._ `purchase.m_refund` carries none, so a refund has
always landed in the original purchase's month. In the reports it is its own
negative row with its own `dtu_date`.

_A queued build on these reports returns ROWS_ — fifty of them, from the previous
build — where the client-list report returns an empty list. "We got rows" is
evidence of nothing here, and the page reader now refuses outright to return
rows from an unfinished build.

The next work after that is still the royalty calculation — see below.

One item is carried, and it is not code: **nobody unfamiliar with this system has
yet tried to recover it using the runbook alone.** Every other check on that
runbook confirms the document exists and its commands are real; only that one
tests whether it can be followed under pressure. 30 minutes, one engineer who did
not build this.

Historical note: `0010_health_views_and_rls.sql` is applied to the live database and its
isolation proof passed (task 007): the five SELECT policies exist, all six views
(`client`, `teacher`, `data_health`, `data_health_issue`, `customer_journey`,
`enrollment_margin`) run with `security_invoker = on`, and the isolation test
confirmed a user reads only their own rows while anon reads none — run cleanly in
the Supabase SQL editor with no error and no test data left behind.

## Not started

**The royalty calculation.** This is the next real piece of work, and the only
part of the original scope not built:

```
purchase_item (the royalty row) ──> calculation ──> a reportable figure
```

Every input it needs is being collected nightly. What is missing is the rule: which
purchase items count, how they are grouped, and what the studio is actually billed
on. That rule is not recorded anywhere in this repository — it needs the client, not
more code, and it should go through a PRD before anything is written.

Two limits are already known and will not be removed by writing the calculation.
Say them when reporting any number (they are also in RUNBOOK.md section 9):

- **Any client count is a floor, not a total** — WL has no endpoint that enumerates
  clients (blocker 1).
- **Margin and profit cannot be computed at all** — WL never returns staff pay
  amounts (blocker 2). Revenue per class is available; profit per class is not.

**M05**, the student portal, remains not started.

## Measured 31 Aug 2026 — `id_visit` is read by the view but written by nothing

Migration 0029 made `attendance.id_visit` the field the royalty rule turns on.
Measured on live dev the same day, read-only:

|                                                         |                       |
| ------------------------------------------------------- | --------------------- |
| `attendance` rows                                       | 4,431                 |
| `id_visit` **is null**                                  | **4,431 — every row** |
| `session_outcome.is_countable = true`                   | **0**                 |
| stored `/v1/schedule/page/element` payloads in `raw_wl` | **4,990**             |
| `attendance.k_visit` present                            | 4,431 — every row     |

0029 added the column and rebuilt the view to require `id_visit = '3'`, but the
column starts empty and no pass has run since. `client-sessions.ts` does write it;
`attendance.ts` does not, even though `id_visit` is in the payload it already
receives (55 of 55 client records — see WL-API-NOTES.md).

**Keep this in proportion.** Only **32 of 4,423** sessions are in the past — the
other 4,391 are upcoming. So `is_countable = 0` is mostly "almost nothing has
happened yet", not "the data was lost". The defect is that the column is empty,
not that a month of royalties is missing.

**The cheap fix was a re-parse, not a re-sync — and it is done.** Those 4,990
stored payloads each carry `id_visit` (200 of 200 sampled), and every attendance
row has its `k_visit`, so the gap was closed with **zero WellnessLiving calls**.
Re-parsed and applied 31 Aug 2026:

|                                | before    | after |
| ------------------------------ | --------- | ----- |
| `attendance` rows              | 4,431     | 4,431 |
| `id_visit` is null             | **4,431** | **0** |
| `is_attended = true`           | 0         | 3     |
| `session_outcome.is_countable` | 0         | 0     |

### Why `is_countable` is still 0 — and why that is correct

Measured the same day, each condition the view requires, counted separately:

| Condition                                                     | Rows passing |
| ------------------------------------------------------------- | ------------ |
| `id_visit = '3'` (ATTEND)                                     | 3            |
| session has already started                                   | 34           |
| **`is_reviewed = true`**                                      | **0**        |
| not a booking request / not studio-cancelled / not waitlisted | 4,431 each   |

**`is_reviewed` is the only thing standing in the way, and it is ours, not
WellnessLiving's** (0010). It is studio-review workflow state, `not null default
false`, set by whoever reviews — nothing in WL supplies it. So zero countable
sessions is the schema doing exactly what M08 asked for: _"sessions not yet
reviewed by the studio are stored and visible, but never counted as attended"_.
Nothing is broken here; the pipeline is waiting on a human.

### Then appointment attendance was read for the first time — 31 Aug 2026

The backfill above left 4,425 BOOK against 3 ATTEND, and 29 past sessions reading
`unknown`. That was not WellnessLiving being vague: `/v1/login/attendance/list`
had never been called for an appointment, because sending the appointment key as
`k_class_period` returns `id-nx` and that was recorded as "the endpoint is
class-only". It is `k_appointment`. The pass now picks the parameter from
`session_kind`, and the queue drained **4,441 done, 0 requeued, 0 dead** — against
681 dead out of 1,018 before.

| `attendance.id_visit` | after backfill | after appointment sync |
| --------------------- | -------------- | ---------------------- |
| 1 BOOK                | 4,425          | 4,371                  |
| 3 ATTEND              | 3              | **19**                 |
| **6 CANCEL**          | **0**          | **26**                 |
| 7 PENDING             | 3              | 15                     |

| `session_outcome.outcome` | after backfill | after appointment sync |
| ------------------------- | -------------- | ---------------------- |
| `upcoming`                | 4,396          | 4,371                  |
| **`unknown`**             | **29**         | **0**                  |
| `attended`                | 3              | 19                     |
| **`client_cancelled`**    | **0**          | **26**                 |
| `awaiting_staff`          | 3              | 15                     |

Two things to take from this.

**The 29 `unknown` rows were not ambiguous data — they were unread data.** Every
one resolved into a real outcome. `visit_unresolved_past` (0030) still earns its
place, but it now reports 0 rather than 29.

**Client cancellation is in the database for the first time — 26 of them.** This
is the M08 blocker that read "client cancellation is not reported anywhere in the
API" closed with evidence: WL reports it as `id_visit` 6 (CANCEL, in time) and 4
(PENALTY, too late). What is still not published is a cancellation _timestamp_ on
the endpoints this project calls — see WL-API-NOTES.md for the two that do carry
one and why neither is wired up yet.

All 19 attended visits are already past, so `is_reviewed` remains the only thing
between them and being countable.

### An outcome is only as fresh as the last read AFTER the session ran

Within an hour of the run above, `session_outcome` showed **115 `unknown`** where
it had shown 0, and `visit_unresolved_past` (0030, applied the same day) reported
the same 115. Nothing regressed — this is the pass working exactly as designed and
the design having a consequence nobody had written down:

**A session read while it is still upcoming records BOOK, and nothing re-reads it
once it has happened.** Those 115 started between 27 and 30 Aug. When the sync ran,
they were in the future, so `id_visit = 1` was WellnessLiving's correct answer.
Time passed; the answer went stale; the row did not.

Two things follow.

**The attendance pass has to run on a schedule, not once.** It is not a backfill
that completes. A session's outcome is settled only after it runs, so the useful
cadence is "daily, over anything that has started since the last pass" — and
because every write is an upsert on a WL key, re-reading is always safe.

**`visit_unresolved_past` is the thing that makes this visible**, and it earned its
place immediately: it went from 0 to 115 and named exactly which sessions had gone
stale. Without it those rows read `unknown` in a column nobody watches.

A caveat on the dates in this batch. The machine clock moved forward roughly four
days mid-session — git stamped these commits `27 Aug 2026` while the database and
the OS now both read `31 Aug`. Measurements taken in this batch are dated **31 Aug
2026**, which is when they were actually taken; the commit timestamps are wrong and
were left alone rather than rewriting history. It is also part of why the 115
appeared: the clock correction moved four days of sessions into the past at once.

### Coverage, measured 31 Aug 2026

Everything below is read-only counting, no WellnessLiving calls:

|                                  |                                                                        |
| -------------------------------- | ---------------------------------------------------------------------- |
| `person`                         | 1,285, of which **517 `is_active`** — matches the portal's 517 exactly |
| matched to a GoHighLevel contact | 317                                                                    |
| `session`                        | 4,423 — 11 class, 4,412 appointment                                    |
| `session_staff`                  | 4,423 — **every session has a teacher attached**                       |
| `purchase` / `purchase_item`     | 20,347 / 20,561                                                        |
| `purchase_payment`               | 19,975                                                                 |
| `purchase_account_credit`        | 19,438 — the prepaid-credit breakdown M06 requires                     |
| `sync_queue`                     | every work type fully drained, 0 pending, 0 failed, 0 dead             |

## Blocked, and what unblocks it

### 1. No way to enumerate WL clients — the main blocker

`/v1/login/search/staff-app/list` requires a search term. There is no paged client
list, so `person` can only be filled from the 20 in `/v1/staff/list`, not the wider
client base.

**Needs:** WL integrations to confirm whether a client list or export endpoint
exists. Without it a full sync is not possible.

### 2. No staff pay amounts — margin cannot be computed

WL returns pay rate keys, never amounts, and none of its 75 documented endpoints
resolves them. `enrollment_margin` reports revenue with `teacher_cost` null.

**Needs:** either an endpoint we have not found, or the rates supplied another way
into `staff_pay_rate.m_rate`.

### ~~3. `/v1/login/attendance/list` returns `date-incorrect`~~ — RESOLVED 25 Aug 2026, AND IT WAS OURS

Recorded as a WL problem: "every date format tried fails, including the one other
endpoints require". **The date was never the problem — the parameter NAME was.**
It is `dt_date_local`, not `dt_date`, and it wants the occurrence's LOCAL start
time (`YYYY-MM-DD HH:MM:SS`) alongside `k_class_period`. Measured: `dt_date` is
rejected, a bare date is rejected, and the session's global time answers with an
empty list. Only the local time returns anything. The Postman collection
documented this correctly the whole time.

`attendance` now populates — 12 rows live, and it is currently the only route to
clients outside the staff list (both attendees of every session were people we do
not otherwise hold).

**The lesson, which is the reason this entry is kept rather than deleted:** two of
our four "WL blockers" turned out to be our own parameter mistakes — this one and
the schedule window, which wanted bare dates. Before recording a blocker, check
the supplied Postman collection against the call actually being made.

### ~~4. Nothing identifies a purchase's recipient~~ — RESOLVED 24 Aug 2026

Recorded as a blocker earlier the same day, then unblocked: the WL Postman
collection pointed at `/v1/profile/purchase/list/element`, which a live probe
confirmed carries `uid_recipient` per purchase item (see WL-API-NOTES). The
`purchase_element_sync` pass now fills `purchase.uid_recipient`. Still genuinely open
within it: a parent-child purchase (recipient ≠ payer) has never been observed on
dev — every sample is a self-purchase — so that path is mock-verified only
(task 008).

### 5. A client note's author and date — not returned by any endpoint (19 Oct 2026)

The portal shows "Added by Cameron Escovedo on May 28, 2025" above a profile note.
The Client List report carries the note text (`o_note.text_note_list`) and a
flag, nothing else — all 38 of its columns read. `/v1/report/data`'s `s_note` is
empty on every row. No other documented endpoint mentions notes (69 in the index).
So `wl_client_note` has no author or created date, rather than a guessed one.

How WL joins **several** notes on one profile is now observed (28 Oct 2026): with
`", "`, 164 of 339 clients have more than one, and `0068` stores each separately.

**Needs:** WL integrations to name an endpoint that returns profile notes with
author and date, if one exists.

## A view is rewritten whole, and that has already cost us twice

`data_health_issue` cannot be appended to - Postgres makes you write the whole
thing out - so a branch nobody retypes simply vanishes. It has happened:

- `0023` added `ghl_unresolved_48h` (board item M05's 48-hour alert) and pointed
  the three GoHighLevel rows at `ghl_unresolved_since` so `data_health.oldest`
  meant something. `0026` recreated the view from an older copy and **silently
  lost both**. Nothing failed. The alert simply stopped existing, and `oldest`
  went back to resetting on every sync.
- Found 31 Aug 2026 only because `0033` had to touch the view too, and the live
  view was checked against the file before rewriting it.

**Before recreating `data_health_issue`, list the live view's branches first**
(`select distinct issue from data_health_issue`) and diff them against what you
are about to write. The file in `supabase/migrations/` is not the authority -
the newest migration that recreated the view is, and that is easy to miss.

## Decisions waiting on someone

**`WL_REQUESTS_PER_SECOND` is set and read by nothing (31 Aug 2026).** It sits in
`.env` at 2, and a grep across `src/` and `api/` finds no reader. The live drain
ran at 1,591 items/min - roughly 26 requests/second - so nothing is throttling
WellnessLiving at all. WL has never pushed back, so this is not urgent, but a
knob that looks like a safety limit and is not is worse than no knob. Either wire
it up or delete it.

**`attendance.synced_at` says when a row was first written, not when it was last
confirmed (31 Aug 2026).** The writer never sends the column, so its `now()`
default only fires on insert. After a full re-check of all 43,733 rows, not one
of them reported having been confirmed. `data_health`'s staleness checks read
this column.

**Which GoHighLevel fields to report — no longer blocks M06 (27 Aug 2026).**
M06 is built and the ticket can close. The blocker was self-inflicted: "the
agreed fields" was being modelled as **columns**, so nothing could be built
before the list arrived. Migration 0026 models it as **data** instead —
`ghl_contact.fields` stores every custom field the contact carried and
`ghl_custom_field.is_reported` says which may be shown, so confirming the list is
an `UPDATE`, not a migration and a backfill.

The re-parse promise was kept literally: 0026 backfilled 317 clients out of the
1,098 already-stored `raw_ghl` payloads with **zero** GoHighLevel calls.

**Still needed from the client, but nothing waits on it:**

| Question                   | What happens meanwhile                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which fields to report     | `is_reported` is false on all of them, so no field appears on a client record. One `UPDATE` turns each on                                                                                                                                                                                                                                                                                             |
| What the fields are called | `ghl_custom_field.name` is null and `client_ghl` falls back to the id. Measured: exactly **three** field ids exist in this location's data — `ibhlYPvuAeAA3N8iJqv6` (54 contacts; values `DJ`, `PIANO`, `LIVE SOUND`, `VOICE`, `MUSIC PRODUCTION`), `7NBvgQs2s08waeVnsl6J` (21, free text), `f48pVfYaewIDJl35G1X1` (2). So the conversation is "here are your three fields", not "please send a list" |
| Replace or merge on tags   | **Decided: replace.** Many tags are operational state GoHighLevel retires, and merging would strand them permanently. `raw_ghl` keeps every fetch, so it is reversible                                                                                                                                                                                                                                |

The one thing to know rather than fix: enrichment is **fetched once** at match
time and never refreshed, so `fetched_at` is the date of the match, not of the
data. `data_health_issue.stale_ghl_contact` reports that age past 30 days
deliberately, and will not clear while nothing refreshes — it states an age for a
reader, not a queue of work. If it ever needs to be actionable, the honest fix is
a refresh route, not a longer interval.

**Field id → name is unreachable with the current token.** The mapping lives at
`GET /locations/{id}/customFields`, which answers **401** for a contacts-scope
Private Integration Token. Adding `locations.readonly` in GHL → Settings →
Private Integrations would let the names be fetched instead of asked for.

**Raw payload retention — now measured (24 Aug 2026, task 024).** `raw_wl` and
`raw_ghl` will outgrow every other table and hold the most personal data in the
database. A policy is needed **before the first full backfill**, not after. The
schema already supports one — `fetched_at` to age on, `processed_at` to know what
is safe to drop.

The size is no longer a guess: **~58 KB per client per full sync** (receipts are
42 KB of it), so **57 MB** per pass at 1,000 clients and **~20.3 GB** for a year
of daily syncs. Per-endpoint figures are in
[DATA-MODEL.md](DATA-MODEL.md). Task 023 sharpened this by re-fetching every
purchase item on every run instead of once.

**A re-parse path over stored payloads.** 6.3 justifies `raw_wl` on "revisit
decisions without re-pulling every client", and that half does not exist. On
24 Aug 2026, 73 receipts stored on 21 Aug — complete, `status: ok`, `a_price`
intact — could not be re-read to fill in money the writer had not yet been able
to parse, so all 73 were re-fetched from WL. `processed_at` /
`processed_by_run_id` / `process_error` / `parser_version` exist for this and are
unused. Worth its own task.

**Portal identity mapping.** `person.auth_user_id` links a Supabase auth user to a
WL uid, but nothing populates it. How does a student's signup find their `uid`?

**Rate limits.** We removed our invented 5 req/s. Before raising throughput
materially, ask WL what the real limits are rather than discovering them.

## Housekeeping

- **Rotate the prod Supabase service role key.** It was shared in a chat during
  setup, bypasses RLS, and is valid to 2036.
- **AWS Secrets Manager is unused.** The provider works; nothing is uploaded. Fine
  for local, but deployed environments should not read credentials from a file.
- **Prod WL and GHL credentials are placeholders.** `config/settings.prod.json`
  currently holds UAT values copied across as a stopgap, clearly marked. Prod cannot
  run a real sync until they are replaced.

## Reference numbers

These are the **pre-build estimates**, kept because they are what the design was
sized against. They are no longer the best source for how the sync behaves: it now
runs in production, and RUNBOOK.md section 7 carries per-pass medians, p90s and
observed maxima measured over 26,516 `sync_run` rows. Prefer those when sizing
anything new.

|                                        |                       |
| -------------------------------------- | --------------------- |
| WL staff                               | 20                    |
| …of which have a teaching flag         | 14                    |
| WL clients with "Staff Client Profile" | 47                    |
| Purchases for one sampled client       | 27                    |
| Receipt calls for 47 clients           | ~1,270                |
| Estimated calls for one full pass      | ~1,780                |
| GHL contacts                           | 22,865                |
| Vercel function cap                    | 60s (step budget 50s) |
| Sequential cost of 20 staff + detail   | 21 calls, 14.6s       |

### Lesson sign-off goes to the parent — code complete, `0075` not yet applied (2 Dec 2026)

Task 042. Until now every Jotform link went to the single `SIGNOFF_TO` address
and the admin forwarded it by hand — the last manual step in the flow.

**What changed.** `app.student_parent` records which WL client is a student's
parent, mapped by an admin in the portal (migration 0075, with
`app.identity.is_admin` and admin-only RLS). The sync resolves the recipient per
lesson through `public.signoff_parent_recipient()`, sends the form and every
reminder to that parent, and **holds** a lesson whose student is unmapped or
whose relationship may not sign — new skip reason `no-parent`, released on the
next pass by mapping them. The email was rewritten for a parent reading it cold.

**Decided by the studio, 2 Dec 2026:** Parent and Guardian may sign; the form goes
to the parent only, not copied to the admin; an unmapped student is held rather
than falling back to `SIGNOFF_TO`.

**Verified:** 20 new tests; 9 mutations each turned the suite red (sending to
`SIGNOFF_TO` again, dropping the wrong-direction guard, ignoring `can_sign`,
accepting a blank address, never holding, reminding anyway when unmapped, putting
the WL visit id back into a parent's email, dropping the report wording,
reminding to the admin address). 1,172 tests pass.

**Not done / blocked:**

- `0075` must be applied before deploying; **not yet applied anywhere**, so none
  of this is live.
- The portal side — the admin guard and the mapping page — **is now built**, in
  `spin-dj-pathways` (its task 001, branch `features/HRRAFEBAV-178`). It needs
  `0076`, added here: the portal cannot read the WellnessLiving mirror at all
  (0047), so the roster, the FI groups and the parent search are exposed as three
  admin-gated `security definer` functions. **Both repositories deploy together** —
  the sync alone would hold every lesson, and the page alone reads functions that
  do not exist.
- 217 SDC students need mapping by hand once that page exists.
- Not run against live data, and no form has yet been sent to a real parent. One
  mapped student should be verified end to end before the backfill.

### An administrator who is not in WellnessLiving — `0077`, not yet applied (2 Dec 2026)

`0075` and `0076` are **applied in dev** (confirmed by probe, 2 Dec 2026).
`0077` is not, and no identity anywhere has `is_admin` set yet, so nobody can
open `/admin`.

The gap `0077` closes: an admin had to be in WellnessLiving first, because
every identity comes from the projection. The studio says that is not
compulsory. Adds `identity.admin_email` / `admin_name`, a third branch in
`identity_for_email()`, and — in the portal — `landingFor()`, so a role-less
admin lands on `/admin` instead of being told they are not linked to anybody.

**Adding an admin is a manual SQL statement, on purpose.** There is no screen
for it: the capability reads every SDC student's parent's name and address, and
a page that mints admins turns one compromised account into all of them. RUNBOOK
has both forms — flipping `is_admin` on an existing identity, and creating a
WL-less one outright.

**Not done:** `0077` unapplied; the portal page has still never been opened in
a browser; no form has been sent to a real parent.

### The admin roster is paged — `0078`, not yet applied (2 Dec 2026)

The page listed all 216 SDC students at once. `0078` pages it (25 a page,
the page number in the URL so a refresh and the back button both behave)
and moves the per-row `state` into SQL, because the summary counts now have
to come from the database and counting what needs attention means defining
it. One definition, in one place, instead of a CASE here and a `rowState()`
in the portal.

**Applied in dev:** `0075`, and `0076` **in its original form**. `0076` was
edited afterwards to let the parent search match an email address, so the
database copy is stale until it is re-run. `0077` and `0078` have never been
applied.

**Order to apply:** `0076` (again), `0077`, `0078`.

### The mapping page could not save — `0079`, must be applied (2 Dec 2026)

Found by a user, not by a test: an administrator pressed Save and was told
they were not an administrator. `app.student_parent` had RLS and four
policies but **no table GRANT**, so `authenticated` was refused at the table
and never reached a policy. Every read on that page goes through a SECURITY
DEFINER function, which runs as the owner — so the roster, the counts and the
badges were all correct and only the write failed.

`supabase/checks/student_parent_isolation.sql` now asserts the grants as well
as the policies; it would not have caught this before.

**Apply `0079`.** Without it the page reads perfectly and saves nothing.

### The admin roster can be filtered — `0080`, not yet applied (2 Dec 2026)

With one parent linked, the linked student was row 216 of 216 — page 9, while
the admin was working on page 2. Linking someone made their row disappear.
`0080` adds **All / Needs attention / Linked** tabs, each labelled with its
size counted over the whole roster.

**Applied in dev:** `0075`, `0076` (the original form, before the email
search was added to it), `0077`, `0078`, and `0079`. **`0080` is not
applied, and `0076` still needs re-running.**

### `anon` could read a parent’s email — fixed in `0080`, NOT YET APPLIED (2 Dec 2026)

`public.signoff_parent_recipient(uid)` was executable by `anon` and returned
the mapped parent's address for any student uid. Reproduced against dev with
the public anon key. Cause: `revoke ... from public` does not remove
Supabase's default-privilege grant to `anon` on functions in `public`.

**This is live in dev until `0080` is applied.** Only one mapping exists, so
one parent's address is exposed, but the shape is an enumerable harvest.

`0080` revokes `anon` from all four sign-off functions and asserts it.

### Roster search — `0081`, not yet applied (2 Dec 2026)

Find a student by name or uid. The search narrows the roster, the tab counts
describe what it left, and the view filter splits that.

Also in the portal, no migration needed: the link form is one row of two
columns sharing the full width 2:1 - the name field (with Search inside it,
beside the thing it searches) and the relationship dropdown - instead of a
full-width field with the dropdown underneath, and instead of both huddled
at fixed widths on the left with half the card empty. Both collapse to full
width under ~620px. The student search sits at the right-hand end of the tabs
line - the two ways of narrowing one list, on one line - and drops below the
tabs on a narrow window.

The panel's "Done" button was removed (2 Dec 2026): it only collapsed the
panel, which the row's own Close already does, and sitting beside "Save link"
its name implied it saved - a click meaning "I am finished" would have
discarded an unsaved selection silently. Closing lives on the row, opposite
the "Link parent" that opened it.

And **saving no longer
closes the panel** — it shows a receipt and refreshes the roster behind it,
so the admin can see what they did and keep working. Closing is now an
explicit "Done".

**Migrations outstanding, in order: `0076` (re-run, for the email search),
`0080` (the `anon` leak — apply this one first if you apply only one),
`0081`.**

### The roster reported an empty studio — fixed in `0082` (2 Dec 2026)

Removing the only parent link while on the "Linked" tab showed *0 SDC
students, 0 still need attention, All 0, Linked 0*. The real figures were
216, 216, 216, 0. Cause: the counts rode on the roster rows, and an empty
view has no row to carry them.

Counts now come from `signoff_admin_roster_counts`, which always returns one
row. Both read in parallel with the roster, so it stays one round trip.

**Migrations outstanding, in order: `0076` (re-run, for the email search),
`0080` (the `anon` leak — apply first if you apply only one), `0081`,
`0082`.**

### A saved row no longer vanishes from under the admin (2 Dec 2026)

Saving from "Needs attention" moved the student to "Linked" and the row left
the list immediately, taking the open panel and its receipt with it. The row
now holds its position, showing the saved parent and its new state, and
leaves when the panel is closed or another student is opened.

`PUT`/`DELETE /api/v1/admin/parent-mapping` now return the student’s roster
row as SQL reports it, so the portal shows the result without deciding what
the result is.

**Still one parent per student** — several relationships with one receiving
the sign-off is task 043, not built.

### No State column on the Linked tab (2 Dec 2026)

Every row in that view is ready — it is what the tab selects for — so the
column restated the tab down the whole page. The column goes, not just the
badge: a "State" header over empty cells reads as data that failed to load.

The cell is tied to the header rather than to the row, so the one row there
that is not ready — a link just removed, pinned until the panel closes — shows
no badge either. Giving that row a cell the header lacks would shift every
cell after it under the wrong column. It still reads plainly: the Parent
column falls back to an em dash and the panel says the link was removed.

### Search results sit under the field that produced them (2 Dec 2026)

The candidate list spanned the whole panel, which put a list of people
underneath the relationship dropdown as though the two were related — the
dropdown applies to whichever person is picked, not to the list. It now sits
inside the name column and ends where the Search button ends.

The row top-aligns rather than bottom-aligns as a result: `items-end` would
drop the relationship dropdown to the bottom of a column grown tall by the
results. Both columns open with a label, so their tops line up on their own.

The warning and the saved receipt stay full width — they are about the
mapping, not about the search.

### The relationship dropdown matches the name field (2 Dec 2026)

It already carried the input’s classes, but a browser draws a `<select>`
with its own chrome on top — its own arrow and metrics — so the two sat side
by side looking like controls from different forms. `appearance-none` takes
that off and the chevron is drawn in the markup, which is the only way to
make a select and an input agree. Tailwind v4’s preflight gives both
`font: inherit`, so their heights match without pinning a line-height.

**The open option list is still the operating system’s** and cannot be
styled. Changing that means replacing the select with a custom listbox and
giving up the keyboard behaviour, type-to-select and screen-reader support
the real element provides — not worth it for a list of ten words.

### The relationship picker is a listbox, not a `<select>` (2 Dec 2026)

Stripping the native chrome matched the CLOSED control to the name field,
but the OPEN list is drawn by the browser itself — the operating system’s
highlight, corners and font — and no CSS reaches it. Beside a panel of
rounded borders and brand purple it read as a control from another
application.

`app/admin/RelationshipSelect.tsx` implements the listbox pattern rather
than an approximation of it, because replacing a native select means owning
what it gave away for free: Enter/Space/arrows to open, arrows and
Home/End to move, Escape to close without choosing, type-to-select,
click-outside and Tab to close, focus returning to the button, and
`role="listbox"` with `aria-activedescendant` and `aria-selected`.

**Deliberately not copied:** a native select on a phone opens the
platform’s own wheel or sheet, which is better than anything hand-built.
This is an admin screen used beside WellnessLiving on a desktop, so that
trade is worth making — if it ever has to work on a phone, the honest
answer is a native select and a different-looking dropdown there.

Type-to-select matching is `optionStartingWith` in `signoff-mapping.ts`, so
the subtle part is pure and tested: matched on the LABEL the admin is
reading rather than the stored value (`care_receiver` shows as "Care
receiver"), at the START of it rather than anywhere — a mutation proved
the latter, since "Parent" contains "are" and a substring match would jump
the selection to a word nobody had begun typing.

Options that cannot sign stay visible and selectable. Recording one is a
real thing an admin may need to do; the row then reads "held" rather than
pretending a form will go out, so hiding them would hide the truth about a
student.

### Several relationships per student, one receiving (3 Dec 2026)

Task 043, on `features/HRRAFEBAV-181` in both repos. `0083` re-keys
`app.student_parent` on a surrogate id so a student may hold several
relationships, with exactly one flagged `is_recipient` under a partial unique
index and a check that only a type `signoff_can_sign()` accepts may hold it.
0075’s guarantee is not weakened but moved: a primary key said "one row", this
says "one row may receive, and only an eligible one".

The portal lists every relationship in the panel with Remove on each row, and
the roster row shows **the recipient** plus `+N`. `signoff_parent_recipient()`
keeps its exact shape, asserted by a guard, so the sync is untouched.

**Applied to dev, 3 Dec 2026**, along with the four before it (`0076` re-run,
`0080`, `0081`, `0082`). The guards inside `0083` run on apply, so the primary
key moving, the one-recipient index, the can-sign check and the `anon` revokes
are all now proven rather than asserted on paper.

Observed working on `/admin`: a student holding two relationships, the roster
row showing the recipient with `+1`, and the panel listing both. What has
**not** been watched end to end is a lesson sign-off actually emailing the
flagged recipient — `signoff_parent_recipient()` keeps its shape and the sync
was not touched, but that is an argument, not an observation.

### Panel corrections from first real use (3 Dec 2026)

Three things the studio hit within minutes of using the list:

- **A Close button beside Save link**, reversing the removal of the old
  "Done". The name was the problem, not the position — Done read as "save
  and finish" beside a Save button. With several people listed the panel is
  tall enough to push the row’s own Close off the screen.
- **The badges are gone.** "cannot sign" repeated the relationship already
  printed beside the name. The recipient is still named, as quiet text in the
  row rather than a pill — without it, the row that receives and a row that
  cannot sign look identical, both showing nothing but Remove.
- **The warning no longer outlives its save.** It is computed from the
  dropdown alone, so saving a spouse left "this student’s lessons will be
  held" under a green "Tara Deegan saved as Spouse" — two messages about one
  save, contradicting each other.

### Blocker: `no-parent` is not in the `lesson_signoff` check constraint (3 Dec 2026)

Found while grounding task 044. `chooseRecipient` returns `{ skip: 'no-parent' }`
and `processLessonSignoff` writes it straight into `skip_reason`
(`src/sync/lesson-signoff.ts:630`), but `lesson_signoff_skip_reason_check` is
defined once in `0070` as `check (skip_reason in ('no-fi', 'multiple-fi',
'missing-detail'))` and **no later migration alters it**.

So the first lesson processed for a student with no parent mapping fails the
upsert on a check violation (23514) — and that is 215 of 216 SDC students
today. It is not a held lesson, it is a failed write: the row does not land at
all, so the lesson is neither sent nor recorded as skipped, and the hourly pass
retries it forever.

Not yet seen in the wild because the sign-off job has not run at full tilt
since 042 landed and the mapping table was empty until the admin page shipped.

**Fixed in code the same day, unapplied.** `0085` replaces the constraint.
`SKIP_REASONS` in `src/sync/lesson-signoff.ts` is now a runtime array with
`SkipReason` derived from it — a union type vanishes at compile time, so nothing
could compare it with the SQL — and
`tests/lesson-signoff-skip-reasons.test.ts` holds the two together. That test
reads the **last** migration to define the check, not the first: reading `0070`
alone would have it agreeing with the bug. Proven by mutation, including
deleting `0085` outright, which reproduces the original defect and goes red.
