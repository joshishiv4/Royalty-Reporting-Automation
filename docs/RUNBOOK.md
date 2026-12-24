# Runbook — environment configuration and credential rotation

Project `HRRAFEBAV`. Covers the sync service foundation layer: what secrets exist, where
they live, how the app reads them, and how to rotate each one.

Reference: `2026-08-06_HRRAFEBAV_Sync-Architecture_v1.md` §2a · PRD module M01.

---

## 1. The secret inventory

Ten keys per environment. `dev` and `prod` values are **all** different — assume nothing
carries over.

| Key                         | Kind                   | Rotatable | Owner / source                                  |
| --------------------------- | ---------------------- | --------- | ----------------------------------------------- |
| `WL_API_HOST`               | environment coordinate | no        | WellnessLiving (data host)                      |
| `WL_AUTH_HOST`              | environment coordinate | no        | WellnessLiving (token host — NOT the data host) |
| `WL_ID_REGION`              | environment coordinate | no        | WellnessLiving (docs use 2, production uses 1)  |
| `WL_K_BUSINESS`             | environment coordinate | no        | WellnessLiving business record                  |
| `WL_CLIENT_ID`              | credential             | yes       | WL Integrations team                            |
| `WL_CLIENT_SECRET`          | credential             | yes       | WL Integrations team                            |
| `SUPABASE_URL`              | environment coordinate | no        | Supabase project settings → API                 |
| `SUPABASE_SERVICE_ROLE_KEY` | credential             | yes       | Supabase project settings → API keys            |
| `GHL_API_TOKEN`             | credential             | yes       | GoHighLevel private integration                 |
| `GHL_LOCATION_ID`           | environment coordinate | no        | GoHighLevel location                            |

### Route tokens (separate from the ten above)

The deployed HTTP routes are guarded by their own bearer tokens, read straight from the
process environment rather than the secrets bundle - they protect _our_ endpoints and are not
credentials for anyone else's API.

| Variable             | Accepted on               | Notes                                                   |
| -------------------- | ------------------------- | ------------------------------------------------------- |
| `HEALTHCHECK_TOKEN`  | the read-only routes only | `/api/health`, `/api/sync-status`. Cannot start a sync. |
| `SYNC_TRIGGER_TOKEN` | every route               | The manual trigger.                                     |
| `CRON_SECRET`        | every route               | Vercel Cron sends this as the bearer automatically.     |

Each route accepts **any** of the tokens listed for it, compared in constant time and with
every candidate compared even after a match, so the timing does not reveal which one matched
([`src/http/bearer.ts`](../src/http/bearer.ts)). The split is deliberate: a token handed out
so somebody can poll a status page must not also be able to start a backfill.

An unset variable never opens anything - it is skipped as a candidate, and a route whose
every candidate is unset answers 401 to everyone. There is no "no token configured, so allow
it" path.

Rotate by generating a new random string, setting it in Vercel's environment variables, and
redeploying. There is no third party to coordinate with, so rotation is immediate and safe to
do at any time.

### SMTP (separate again, and optional)

The dead-letter notifier reads its own variables straight from the process environment, not
from the secrets bundle. All six are optional. `SMTP_HOST` is the switch: leave it unset and
the digest still builds and is returned in the sync response, but no mail is sent.

| Variable        | Kind       | Rotatable | Owner / source                                                |
| --------------- | ---------- | --------- | ------------------------------------------------------------- |
| `SMTP_HOST`     | coordinate | no        | the mail provider (`smtp.gmail.com` today)                    |
| `SMTP_PORT`     | coordinate | no        | 587 for STARTTLS, 465 for implicit TLS                        |
| `SMTP_USER`     | coordinate | no        | the mailbox that authenticates                                |
| `SMTP_PASSWORD` | credential | yes       | Google App Password — see §4e                                 |
| `SMTP_FROM`     | coordinate | no        | must equal `SMTP_USER` on Gmail; it rewrites any other sender |
| `SMTP_TO`       | coordinate | no        | recipient; defaults in `schema.ts`, no env needed             |
| `STUDIO_SMTP_HOST`     | coordinate | no  | the studio mailbox's provider — see §4k                 |
| `STUDIO_SMTP_PORT`     | coordinate | no  | 587 for STARTTLS, 465 for implicit TLS                  |
| `STUDIO_SMTP_USER`     | coordinate | no  | the studio mailbox that authenticates                   |
| `STUDIO_SMTP_PASSWORD` | credential | yes | the studio account's App Password — see §4k             |
| `STUDIO_SMTP_FROM`     | coordinate | no  | must equal `STUDIO_SMTP_USER`; Google rewrites any other |

**Which mail comes from which mailbox** (4 Dec 2026). Two mailboxes, because Google sends
only as an address the authenticated account owns — and on a mismatch it **rewrites** the
`From` to the authenticated user rather than refusing, so a wrong sender never shows up as
an error.

| Mailbox            | Sends                                                                  |
| ------------------ | ---------------------------------------------------------------------- |
| `STUDIO_SMTP_*`    | the sign-off form, its reminders, the month-end report, the missing-PDF notice — everything a family or the studio reads |
| `SMTP_*`           | the alert sweep only: failed runs, overdue jobs, parked work           |

**All five `STUDIO_SMTP_*` or none.** Unset, those sends fall back to `SMTP_*`, which is
what every deployment did before this existed. **Partially set and the process refuses to
start**, naming what is missing — because falling back while believing itself configured is
exactly the failure Google makes invisible: a parent's sign-off arrives from the operator's
personal address and nothing anywhere reports a problem.

> `SMTP_PASSWORD` and `STUDIO_SMTP_PASSWORD` are credentials but are **not** in
> `CREDENTIAL_KEYS`, because that list is typed against the secrets bundle and these values
> do not come from there. They are now in `credentialValues()`, so a log payload containing
> either is scrubbed before the logger fans out (added 4 Dec 2026 — before that the only
> protection was that [`src/notify/smtp.ts`](../src/notify/smtp.ts) reports `error.name` and
> never the message, a choice in one file that the next caller to log a mailer error in full
> would have undone).

The four marked **credential** are also the four in `CREDENTIAL_KEYS` — they are redacted
from every log line and are the ones the rotation procedures below apply to.

> `WL_AUTH_HOST` and `WL_API_HOST` are **different hosts**. WellnessLiving serves
> `/oauth2/token` from the auth host only — sending the token request to the data host
> returns an HTTP 403 challenge page, not a token (verified 18 Aug 2026). Both values come
> from the WL Integrations team; the Postman collection they ship carries them as `auth_url`
> and `proxy_url` respectively.

> `SUPABASE_SERVICE_ROLE_KEY` bypasses row-level security. Sync workers only. It must never
> reach the portal, a browser bundle, or any client-side code.

---

### Lesson sign-off (task 038, optional)

Read straight from the process environment, like SMTP. `lesson_signoff_sync` does nothing
until **all** of `SIGNOFF_TO`, `SIGNOFF_START_DATE`, `JOTFORM_FORM_HOST`, `JOTFORM_FORM_ID` and
`SMTP_HOST` are set; until then its summary is `skipped` and names the missing ones. It sends
through the SMTP settings above.

| Variable             | Kind       | Rotatable | Owner / source                                                                                                                                                                                |
| -------------------- | ---------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SIGNOFF_TO`         | coordinate | no        | the **admin** address: the month-end report, the missing-PDF alert and the no-longer-attended flag. Since task 042 it receives **no sign-off links and no reminders** — those go to the student’s mapped parent |
| `SIGNOFF_START_DATE` | coordinate | no        | `YYYY-MM-DD`, local lesson date; earlier lessons never get a sign-off. 2026-11-24 at go-live                                                                                                  |
| `SIGNOFF_CLASSES`    | coordinate | no        | comma list; default: the seven families on the reimbursement price sheet - Music, DJ, Music Production, Media, Podcasting and Video Production For Everyone, and A Joyful Noise (30 Nov 2026) |
| `SIGNOFF_GROUP`      | coordinate | no        | the WL client group that needs sign-offs; default `SDC Clients`                                                                                                                               |
| `SIGNOFF_OPTION_ALIASES` | coordinate | no    | extra **WL name → form dropdown option** pairs, `WL name=Form option` separated by `\|` (HRRAFEBAV-190). **Adds to** the four built-in, studio-confirmed aliases and can override one; empty means those four alone; a pair missing a half is a **config error**. Only for names that differ by more than capitals, spaces and hyphens — those match on their own. Set it in GitHub secrets **and** Vercel (the approval route and the WL webhook build links too) |
| `JOTFORM_FORM_HOST`  | coordinate | no        | `form.jotform.com`; a HIPAA or EU Jotform account serves forms from a different host                                                                                                          |
| `JOTFORM_FORM_ID`    | coordinate | no        | the number in the master form's URL                                                                                                                                                           |
| `JOTFORM_API_KEY`    | credential | yes       | Jotform → Settings → API. Phase 2 reads submissions with it (read-only use; a Read Access key is enough). Redacted from logs. Without it, signature detection and reminders report `skipped`  |
| `JOTFORM_API_HOST`   | coordinate | no        | `api.jotform.com`; `eu-api.jotform.com` / `hipaa-api.jotform.com` for accounts on those servers                                                                                               |
| `SIGNOFF_TIMEZONE`   | coordinate | no        | the studio's IANA timezone for month-end reminders; default `America/New_York` (empty means the default)                                                                                      |
| `SIGNOFF_REQUIRE_APPROVAL` | coordinate | no | **the approval gate (task 044). ON unless explicitly `false` or `0`** — a deployment that has not been told about this setting holds rather than emails a family. While it is on, the sync writes the lesson and stops: nothing reaches a parent until an admin presses Send in the portal's approval queue. Setting it to `false` is the **only** thing needed to end the testing phase — no migration, because approval is a column and not a status value (`0086`). Empty means the default (an unset GitHub secret arrives as `""`), and a misspelling such as `no` or `off` is a **config error** rather than a quiet `false` |
| `SIGNOFF_ALLOW_TEST_RECIPIENT` | coordinate | no | **the chosen recipient (task 045). OFF unless explicitly `true` or `1`** — the opposite default from the gate above, and deliberately so: each flag defaults to its safer side. For a gate, safe means *hold*; for an override that points a child's lesson details away from their parent, safe means *not available*. While it is on, the approvals page shows an address field: fill it in and that send goes there instead of to the mapped parent — the **real** flow, approval and all, so the row still becomes `sent` and the parent will not receive that lesson afterwards. `sent_to` records where it went (`0087`), and the reminder ladder follows it. The address is stored **with the approval** (`0087`), not passed to the send, so the hourly release pass honours the same choice — an address living only in the HTTP call would be outside the backstop, and a timed-out call would release the lesson to the parent an hour later. The **service** enforces the flag on every path: a stored address with the flag off is **refused**, never quietly sent to the parent instead. Empty means the default; a misspelling such as `yes` or `on` is a **config error**. Testing scaffolding — delete it with the gate when the phase ends |
| `SIGNOFF_PAUSE_REMINDERS` | coordinate | no | **reminders off entirely (10 Dec 2026). OFF unless explicitly `true` or `1`** — while it is on, `lesson_signoff_remind` sends **no reminder to anybody** and reports `skipped` naming this flag, so a paused pass never reads like a quiet one. Nothing else changes: lessons are still created, still queued for approval, and an admin can still release one. The approval gate holds the **first** email only — reminders follow a `sent` row automatically and never consult `approved_at` — so this is the flag that makes a testing deployment safe. **It pauses, it does not cancel:** `reminder_count` does not advance, so every step that falls due meanwhile goes out on the first pass after the flag comes down. Turning it **off** is the dangerous move; §7 says what to count first. Default-off is the opposite reasoning from the two flags above — reminders are the intended behaviour, so an environment that has not heard of this setting must keep sending them. Testing scaffolding |
| `SIGNOFF_DIGEST_TO` | coordinate | no | where the end-of-day sign-off report goes (task 049): every lesson of the studio day just gone, and whether each parent's form was sent, held or failed. **Unset = no digest**, and the command still exits 0 saying so. **Deliberately not `SMTP_TO`:** the alert channel mails only when something is wrong, because one that mails on healthy days stops being read; this one mails every day there were lessons, because "all 23 went out" is the answer it exists to give. One inbox for both teaches the reader to skim both |
| `PORTAL_SERVICE_TOKEN` | credential | yes | **the shared secret between the portal and this service** (task 044). The portal reads the approval queue and asks for an immediate send over `/api/signoff-approval` with it; it is the portal's `SIGNOFF_SERVICE_TOKEN`. Server-side only at both ends and never in a browser. Unset = that route answers 401 and the portal's approvals page says it is not configured — the gate still holds, and approved lessons still go out on the hourly release pass, because the approval is recorded in the database and not over HTTP. Rotate by setting the new value **here first**, then in the portal: this route also accepts `SYNC_TRIGGER_TOKEN`, so an overlap is not needed |

**The master form's field unique names and types are code, not config**
(`JOTFORM_FIELDS` in [`src/sync/lesson-signoff.ts`](../src/sync/lesson-signoff.ts); the types
since HRRAFEBAV-190, 16 Dec 2026). Set each in the form builder: the field's ⚙ → Advanced →
Field Details → **Unique Name**.

| Field | Jotform type | Unique name | Prefilled as | Required settings |
| --- | --- | --- | --- | --- |
| Student | Full Name | `student` | `student[first]`, `student[last]` | Required, Read-only; no prefix/middle/suffix |
| Date | Date Picker | `date` | `date[month]`, `date[day]`, `date[year]` | Required, Read-only, format MM/DD/YYYY, **Default Date none**, past dates **allowed** |
| Teacher Name | Dropdown | `teacherName` | the option's text | Required, Read-only, **no default option** |
| Course Code | Dropdown | `courseCode` | the option's text | Required, Read-only, no default option |
| FI | Dropdown | `fi` | the option's text | Required, Read-only, no default option |
| Lesson Time | Time | `lessonTime` | `lessonTime[timeInput]` (`03:30`), `lessonTime[ampm]` | Required, Read-only, 12-hour, **typed input** (not 15-minute dropdowns), Default Time none |
| (Lesson ID) | Short Text | `lessonId` | the lesson_signoff id | **Advanced → Hidden**, not required |
| Signature | Signature | any | — | Required |

Jotform ignores an unknown prefill parameter silently, so a wrong unique name shows up only as
an empty field on the parent's screen — and, with every field required, as a form they cannot
submit. For `lessonId` it shows up nowhere: the field is hidden, so a missing one is invisible
until phase 2 cannot match a signature.

**A dropdown is prefilled only by an EXACT, case-sensitive match with one of its options**
(verified on the studio's form, 16 Dec 2026: `fi=Self Pay` left an FI dropdown whose option is
`SELF PAY` on "Please Select"; `teacherName=kenyon smith` did not select "Kenyon Smith"). **The
form's dropdown lists are therefore the studio's to edit and the code's to follow** (HRRAFEBAV-190,
[`lesson-signoff-options.ts`](../src/sync/lesson-signoff-options.ts)): each pass that builds a link
reads the three option lists from the form once (`GET /form/{id}/questions`, so it needs
`JOTFORM_API_HOST` / `JOTFORM_API_KEY` from **the account that owns the form**), and names each WL
value as the form's option — through an alias first, then ignoring capitals, spaces and hyphens
(`Self Pay` → `SELF PAY`, `… - IN-HOME - …` → `… - IN HOME - …`). The signature check reads both
sides the same way. WL's spelling stays in `lesson_signoff`, the sheet and the email.

- **Aliases** cover names that differ by more than spelling: four built in, confirmed by the
  studio 16 Dec 2026 — `Robert Sewall` → `Rob Sewall`, `METROPOLITAN` → `METDEV`,
  `Brightway Living & Learning` → `BLL`, `Music Lee Inclided Guy` → `Music Lee Inclined Guy`.
  Add more with `SIGNOFF_OPTION_ALIASES` (above) rather than a code change.
- **A value the form has no option for HOLDS the lesson** as `missing-detail` (and the approval
  queue shows it with no link) instead of sending a parent a required dropdown on "Please Select".
  The fix is to add the option to the form, or an alias; the next hourly run sends it.
- **If the option lists cannot be read** (no API settings, Jotform down, a key from another
  account), nothing is held: links carry WL's text as before, and a missing option shows up as a
  blank dropdown and a `mismatch` in the check. A key that answers `401` for the form is the usual
  cause — the form must belong to the key's account.

A dropdown with a **default option** is worse than an empty one: when the prefill misses, the
default is submitted. The studio form's Teacher Name had defaulted to `Jared Feldman`; keep every
dropdown's default empty. **Hidden on the form is not hidden on the PDF**: Jotform's
default submission PDF prints a "Lesson ID" row. Once per form, create the PDF layout
(Settings → Documents → Add a New Document → Start with Default → Next) and delete the
Lesson ID row from the document only — the field must stay on the form. Done on the test
form 25 Nov 2026; the real form needs it too. The test form is on
Jotform's **Free plan (100 submissions a month)**; the studio's volume is about 500.

**For the hourly run, these are GitHub repository secrets**, passed by
[`sync-run.yml`](../.github/workflows/sync-run.yml) like the SMTP ones. A secret that is not
created arrives as an empty string, which the config reads as unset: the pass reports
`skipped` and the rest of the sync runs on. `SIGNOFF_CLASSES`, `SIGNOFF_GROUP` and `SIGNOFF_TIMEZONE` fall back
to their defaults when empty. **Reminders need detection:** `lesson_signoff_remind` stays
`skipped` until `JOTFORM_API_HOST` and `JOTFORM_API_KEY` are set, so it can never remind
for a lesson that is already signed.

#### Phase 3: Google Drive filing

`lesson_signoff_file` moves each **signed** lesson's PDF out of the folder Jotform's Google
Drive integration drops it in, into `Full Year <YYYY> / <MONTH> / <MONTH> - UNMERGED / <FI> - <MONTH>`, renamed
`First-Last-MM-DD-YYYY.pdf` (two lessons on one day share that name; both are kept). It is `skipped` until phase 1's settings **and** all seven
below are set.

| Variable                       | Kind       | Rotatable | Owner / source                                                                                          |
| ------------------------------ | ---------- | --------- | ------------------------------------------------------------------------------------------------------- |
| `GOOGLE_OAUTH_HOST`            | coordinate | no        | `oauth2.googleapis.com`                                                                                 |
| `GOOGLE_DRIVE_API_HOST`        | coordinate | no        | `www.googleapis.com`                                                                                    |
| `GOOGLE_CLIENT_ID`             | credential | yes       | Google Cloud → the OAuth client below. Redacted from logs                                               |
| `GOOGLE_CLIENT_SECRET`         | credential | yes       | the same client. Redacted                                                                               |
| `GOOGLE_REFRESH_TOKEN`         | credential | yes       | made once, signed in as the folder owner (steps below). **Full Drive access to that account.** Redacted |
| `GOOGLE_DRIVE_INBOX_FOLDER_ID` | coordinate | no        | the folder the Jotform integration sends to — the part of its URL after `/folders/`                     |
| `GOOGLE_DRIVE_ROOT_FOLDER_ID`  | coordinate | no        | the folder that holds the `Full Year <YYYY>` folders                                                    |

**Jotform side, once per form:** Settings → Integrations → Google Drive → "Send submission
PDFs", to the inbox folder, **no subfolder per submission**, using the PDF document without
the Lesson ID row (above). **The PDF's name must end with the Submission ID**:
`<Name>-<MM-DD-YYYY>-<submission id>.pdf` (the studio's form) or `<submission id>.pdf`. A PDF
named without it — `<Name>-<MM-DD-YYYY>.pdf`, as the studio's form first sent them — is never
filed: the lesson waits, and after 24 hours the admin is emailed. Phase 3 never touches a
PDF whose submission did not sign a lesson — tests, edited links and duplicates stay in the
inbox, and the month-end list names them.

**Making the Google credentials** (about 10 minutes, all signed in as the Google account that
owns or can edit both folders — the studio's, eventually):

1. console.cloud.google.com → New project.
2. APIs & Services → Library → **Google Drive API** → Enable. For the monthly report sheet
   (task 040, below) enable **Google Sheets API** the same way. The refresh token's full
   `drive` scope covers Sheets, so no new token is needed.
3. Google Auth Platform (older UI: OAuth consent screen): app name, support email. Audience:
   **Internal** on a Workspace account; on a plain Gmail account **External**, add the account
   as a test user, then **Publish app** ("In production"). **An app left in "Testing" issues
   refresh tokens that die after 7 days** — the pass then fails with
   `Google token refresh failed: invalid_grant`.
4. Data access → Add scope `https://www.googleapis.com/auth/drive`. Full Drive is required:
   `drive.file` covers only files this app created, and Jotform created these.
5. Clients → Create client → **Web application**, authorized redirect URI
   `https://developers.google.com/oauthplayground`. Keep the client id and secret.
6. developers.google.com/oauthplayground → ⚙ → "Use your own OAuth credentials" → paste
   them; Step 1: scope `https://www.googleapis.com/auth/drive` → Authorize APIs → sign in as
   the folder owner ("Google hasn't verified this app" is expected for your own app:
   Advanced → continue) → Step 2: Exchange authorization code for tokens → copy the
   **refresh token**.
7. Put all seven values in `.env` and as GitHub repository secrets (`sync-run.yml` passes them).

**Why a user and not a service account:** a service account has no storage quota, so it cannot
create files in a My Drive folder — phase 4's merged PDFs need exactly that. **Moving from a
test setup to the studio's account** is step 6 only, signed in as the studio account, plus the
two folder ids; the project and client stay.

**When a PDF does not arrive:** a signed lesson with no PDF 24 hours after signing is emailed
to `SIGNOFF_TO`, once per lesson. The usual cause is the Jotform integration switched off or
pointed elsewhere. Nothing needs re-running once it is fixed — the pass looks for every
unfiled signed lesson's PDF every hour.

#### Monthly report sheet (task 040, optional)

`lesson_signoff_report` keeps a Google Sheet, **"Lesson sign-offs"**, in the root folder
(beside the month folders): one tab per lesson month ("NOVEMBER 2026", newest first). Each
tab opens with a title, the month's counts and when it was last updated; then a table with a
frozen blue header row and filter buttons, one row per lesson: Status coloured green (Signed),
amber (Unsigned), red (Not sent) or grey (**Not attended**), the reason, when the form was
emailed, reminders sent, when it was signed, an **Open PDF** link to the filed PDF and, for
unsigned lessons, an **Open form** link.

**"Not attended" / "no longer attended in WL - check"** (1 Dec 2026): the form went out, but
WellnessLiving's status for the lesson has since gone back from Attended (to Booked,
Confirmed, cancelled...). Reminders for it have stopped and it is not counted as unsigned.
A signed one stays "Signed" with a warning in Reason. **Nothing is undone automatically** —
the form, the signature and the Drive PDF stay. The studio decides: if the lesson did
happen, mark it attended again in WL (reminders resume, the flag clears at the next hourly
sync); if it did not, deal with the signed form by hand. Submissions that did not sign a lesson are listed in their own section below. This month's and last month's tabs are **rewritten every hourly sync**, so anything
typed into the sheet is overwritten; add notes in a tab of your own instead, which the sync
never touches. The sync creates the sheet the first time and finds it again by a tag, so do
not delete it; renaming or moving it inside the root folder is fine.

The month-end email (09:00 studio time the day before the last day, once per month) is then
short: the counts and a link to that month's tab. When the sheet is not set up, or cannot be
written that run, the email carries the full list as before, and a sheet failure marks the
run `failed` after the email has gone.

| Variable                 | Kind       | Rotatable | Owner / source                                                                             |
| ------------------------ | ---------- | --------- | ------------------------------------------------------------------------------------------ |
| `GOOGLE_SHEETS_API_HOST` | coordinate | no        | `sheets.googleapis.com`. Plus the phase 3 Google settings above and the Sheets API enabled |

Set it as a GitHub secret (`sync-run.yml` passes it). A first run failing with
`Sheets error 403: Google Sheets API has not been used in project …` means step 2's Sheets
API is not enabled yet.

#### Jotform webhook: filed within a minute (task 039, optional)

Without it a signature is filed at the next hourly run. With it, Jotform calls
`/api/jotform-webhook` on Vercel on every submission, and the route checks and files that
one submission at once (polling up to 45 s for the PDF). The hourly passes stay on as the
backstop, so the webhook can be switched off at any time by removing it from the form.

| Variable              | Kind       | Rotatable | Owner / source                                                                                                  |
| --------------------- | ---------- | --------- | --------------------------------------------------------------------------------------------------------------- |
| `JOTFORM_WEBHOOK_KEY` | credential | yes       | ours: a long random string (`openssl rand -hex 32`). **Vercel only.** Unset = the route answers 401 to everyone |

**The webhook runs on Vercel, not GitHub Actions**, so Vercel needs its own copy of every
setting it reads: `JOTFORM_WEBHOOK_KEY`, phase 1's (`SIGNOFF_TO`, `SIGNOFF_START_DATE`,
`JOTFORM_FORM_HOST`, `JOTFORM_FORM_ID`, `SMTP_HOST`), phase 2's (`JOTFORM_API_HOST`,
`JOTFORM_API_KEY`) and phase 3's seven `GOOGLE_*`. One missing → the route answers 503
naming it, and the hourly sync carries on as before.

**Jotform side, once per form:** Settings → Integrations → **Webhooks** → paste
`https://<vercel app>/api/jotform-webhook?key=<JOTFORM_WEBHOOK_KEY>` → Add → Complete
integration. Submit one test lesson; the Vercel function log shows one
`jotform_webhook` line with its result (`filing` / `checked` / `left-for-hourly`).

**Why the key is in the URL:** Jotform's webhook cannot send an Authorization header, so
the bearer check the other routes use is impossible here. The URL may therefore appear in
Vercel's request log. That is accepted because the key is worth little: the route takes
only the submission id from the call and re-reads the submission from the Jotform API, so
anyone holding the key can at most make it re-check a real submission — never sign or
file one. The key is still redacted from every line the route itself logs.

**First run on a fresh database:** the webhook files under the `lesson_signoff_file` job
lock, whose row the hourly pass creates on its first run. Until that has run once, the
webhook signs but leaves the filing to the hourly pass.

#### WellnessLiving webhook (task 041)

WellnessLiving posts to the URL it holds, the student portal's root. The portal's
`proxy.ts` relays that POST, raw and unchanged, to `/api/wellnessliving-webhook` here, which
checks the signature and writes one log line. **Stage 2:** an appointment delivery
(`client.appointment.schedule.updated` or `client.appointment.schedule.status_updated`) for
our business re-reads that visit from WL, stores it, and if it is an attended sign-off lesson
sends the sign-off email at once. The hourly sync stays the backstop for anything the webhook
does not finish.

**Both topics, and `status_updated` is the one that matters** (3 Dec 2026). WL fires
`...status_updated` when a lesson is marked attended. The gate listed only `...updated`, so
attendance changes were answered 200, logged `wl_webhook_received`, and dropped without a
word. If a lesson is marked attended and no form arrives, look for
`wl_webhook_not_acted` with `reason: "other-topic"` in this project's runtime log: it names
the topic, and a topic named there needs adding to `WL_APPOINTMENT_TOPICS`.

**Stage 2 needs the sign-off settings on THIS Vercel project:** `SIGNOFF_TO`,
`SIGNOFF_START_DATE`, `SIGNOFF_CLASSES` (or its default), `JOTFORM_FORM_HOST`,
`JOTFORM_FORM_ID` and the `SMTP_*` settings, plus the WL API credentials it already uses.
Without them a delivery is logged `wl_webhook_not_acted` with
`reason: "signoff-not-configured"` and the **names** of what is missing; nothing breaks,
the hourly sync sends the lesson as before.

**Reading stage 2's log lines:**

| Line                                                                       | Meaning                                                                                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `wl_webhook_acted`, `result.kind: "signoff"`, `result.result.kind: "sent"` | The sign-off email went out from the webhook.                                                                      |
| `… "signoff"`, `result.result.kind: "skipped"`                             | Recorded as skipped (no FI, two FIs, missing detail) — the same as the hourly pass would.                          |
| `wl_webhook_acted`, `result.kind: "not-attended"`                          | WL does not say attended now (`idVisit` is WL's code). Normal for bookings, reschedules and cancellations.         |
| `wl_webhook_acted`, `result.kind: "not-eligible"`                          | Attended, but not a sign-off lesson (not SDC, excluded class, before the start date) or its form was already sent. |
| `wl_webhook_acted`, `result.kind: "not-stored-yet"`                        | Not in our database, and WL's list could not supply it. The hourly sync stores it. `reason` says why, below.       |
| `… "not-stored-yet"`, `reason: "not-eligible-member"`                     | Not in SDC Clients as last synced. Normal: no sign-off is due.                                                     |
| `… "not-stored-yet"`, `reason: "student-not-stored"`                      | A brand-new student: the sync has to store the person first.                                                       |
| `… "not-stored-yet"`, `reason: "not-in-wl-list"`                          | WL did not list it. Normal for a cancellation; for an ATTENDED lesson it means WL's list lags its webhook.         |
| `wl_webhook_acted`, `result.kind: "lock-busy"`                             | The hourly sign-off pass was running; it sends this lesson itself.                                                 |
| `wl_webhook_not_acted`                                                     | Settings missing, config unreadable, or no ids in the body. Left to the hourly sync.                               |
| `wl_webhook_act_failed`                                                    | A WL or database call failed. Left to the hourly sync; look at `error` if it repeats.                              |

| Variable               | Where                           | Kind          | Owner / source                                                                                         |
| ---------------------- | ------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------ |
| `WL_WEBHOOK_KEY`       | **this** Vercel project         | credential    | **WellnessLiving's** `webhook_key`, issued with the V2 subscription. Not ours to generate. Unset = 401 |
| `WL_WEBHOOK_RELAY_URL` | the **portal's** Vercel project | configuration | `https://<this Vercel app>/api/wellnessliving-webhook`. Unset = the portal answers WL 503              |

**Setting the key:** Vercel → this project → Settings → Environment Variables → add
`WL_WEBHOOK_KEY` for Production, pasting the key with **no trailing space or newline**
(WL's own guide names that as the cause of "everything fails"; the route trims it anyway)
→ redeploy. It is not needed in GitHub Actions: only Vercel runs this route. It goes in no
file, log line or chat.

**Which lessons did WL tell us about?** `wl_webhook_delivery` (0092) has one row per verified
delivery for our business, and the end-of-day digest reports them: how many arrived, for
which lessons, and which attended lessons had none. `outcome` null means the work started
and never finished. **Apply 0092 before deploying**: without it each delivery logs
`wl_webhook_record_failed`, sign-offs still work, and the digest says "not available".

**Checking it:** mark a lesson attended in WellnessLiving, then Vercel → this project →
Logs → filter `wl_webhook_received`. One line per delivery with `topic`, `business`
(`ours` / `other` / `unknown` — the id itself is never logged), `version`, the body's field
names and its id values. WL keeps retrying anything answered non-2xx for up to 3 days,
so fixing a refusal recovers the deliveries it refused.

**A refused delivery** (401) writes a `wl_webhook_rejected` warning. Read it like this:

| Field                                                        | Meaning                                                                                    |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `reason: "no-key"`                                           | `WL_WEBHOOK_KEY` is not set on this deployment. Set it and redeploy.                       |
| `reason: "no-signature"`                                     | No `X-Signature-256` header. Not from WL (check `userAgentIsWl`), or the relay dropped it. |
| `reason: "mismatch"`, every `wouldMatch` false               | The key is wrong (or not WL). Check the value on Vercel; ask WL to confirm it.             |
| `wouldMatch.v1WithoutMetaData` / `v1WithoutMetaDataPhp` true | The subscription signs as **V1**. Ask WL to switch it to V2, or change the check.          |
| `wouldMatch.hexDigest` true                                  | WL sends hex, not base64. Change the check.                                                |
| `wouldMatch.keyBase64Decoded` / `keyHexDecoded` true         | The key must be decoded before use. Change the check.                                      |
| `wouldMatch.trimmedBody` true                                | Something between WL and here added whitespace to the body. Look at the relay.             |

| `signature.length: 88`, `signature.decoded.isHexText: true`, `userAgentIsWl: true` | WL's V1 scheme, refused. Either the key is wrong, or this body holds a value the PHP rebuild cannot reproduce (a float like `1.0`, numeric keys; see WL-API-NOTES). If other deliveries are accepted, it is the second: ask WL to switch the subscription to V2. |
| `signature.length: 88`, `isHexText: false` | Not WL's measured scheme (perhaps HMAC-SHA512). WL has changed how it signs; this is not accepted. |

Nothing in the line is the key or a signature: only booleans, lengths and the header's
character class (`signature.shape`). The route still answers 401 in every case above.

**An accepted delivery's `scheme`** says how WL signed it. Exactly two are accepted:
`sha256-hex-text/without-meta-php` is the V1 scheme WL really uses (measured 30 Nov 2026);
`sha256/whole` is the guide's V2 scheme, and seeing it means the subscription has moved
to V2.

## 2. Where they live

| Environment       | Storage                                     | How the app reads it                   |
| ----------------- | ------------------------------------------- | -------------------------------------- |
| Local development | `config/settings.<env>.json` (git-ignored)  | `SECRETS_PROVIDER=file`                |
| Local (alt)       | `.env` in the repo root (git-ignored)       | `SECRETS_PROVIDER=env`                 |
| CI                | nothing — CI makes no live calls            | n/a                                    |
| Vercel            | Project Settings → Environment Variables    | `SECRETS_PROVIDER=env`                 |
| Deployed dev      | secrets manager, `royalty-sync/dev/config`  | `SECRETS_PROVIDER=aws-secrets-manager` |
| Deployed prod     | secrets manager, `royalty-sync/prod/config` | `SECRETS_PROVIDER=aws-secrets-manager` |

One JSON object per environment, in the same shape everywhere — the local settings file and
the stored secret are byte-identical documents:

```json
{
  "environment": "prod",
  "wellnessliving": {
    "host": "...",
    "authHost": "...",
    "idRegion": 1,
    "kBusiness": "...",
    "clientId": "...",
    "clientSecret": "..."
  },
  "supabase": { "url": "https://...", "serviceRoleKey": "..." },
  "gohighlevel": { "apiToken": "...", "locationId": "..." }
}
```

A flat object keyed by the §1 names is also accepted, so an already-stored flat secret keeps
working.

### Creating the bundles

Every provider reads the **same** JSON shape, so the settings file you already filled in
uploads verbatim — no conversion, and therefore no chance of a hand-conversion dropping a key:

```bash
aws secretsmanager create-secret \
  --name royalty-sync/dev/config \
  --description "royalty-sync dev configuration" \
  --secret-string file://config/settings.dev.json

aws secretsmanager create-secret \
  --name royalty-sync/prod/config \
  --description "royalty-sync prod configuration" \
  --secret-string file://config/settings.prod.json
```

Updating later is the same command with `put-secret-value --secret-id`.

The settings files are git-ignored, so they are safe where they sit; there is no temporary
copy to shred. The IAM policy for the sync service needs `secretsmanager:GetSecretValue` on
`royalty-sync/<env>/config` and nothing else.

### If you are not using AWS

The application does not care which manager holds the values — it only needs one of the three
providers to resolve them. Pick whichever you already operate:

| Manager                      | Store the values as                                                       | App reads them via                                          |
| ---------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------- |
| AWS Secrets Manager          | one secret per env, `royalty-sync/<env>/config`, body = the settings JSON | `SECRETS_PROVIDER=aws-secrets-manager`                      |
| GitHub Actions secrets       | one repository secret per key (`WL_CLIENT_SECRET`, …)                     | `SECRETS_PROVIDER=env`, injected into the job               |
| Vercel environment variables | one variable per key, per environment                                     | `SECRETS_PROVIDER=env`                                      |
| Doppler / Vault / GCP        | one bundle per env                                                        | add a provider class — one `case` in `src/secrets/index.ts` |

GitHub and Vercel are the two you already have, and both satisfy "credentials live outside the
repository and are injected at runtime". Neither gives you central rotation across
environments, which is the reason to prefer a real manager once the project has one.

---

## 3. Verifying a configuration

```bash
# no network calls; proves every key is present and well-formed
APP_ENV=dev npm start -- config:check

# what the app resolved, with credentials fingerprinted
APP_ENV=dev npm start -- config:show

# proves the Supabase project answers and accepts the service role key
APP_ENV=dev npm start -- healthcheck
```

`config:show` prints credentials as `abc...yz (len 219)`. Use the length and the first three
characters to confirm a rotation took effect without ever printing the value.

`config:show` also reports `smtpHost` as `set`/`missing` and `smtpPassword` as a fingerprint,
so "are failure emails switched on in this environment, and is it the password I just
rotated" is answerable without opening the dashboard.

Exit codes: `0` all good · `1` a check failed or startup failed · `2` bad CLI usage.

---

## 4. Rotation procedures

General rules, in order of importance:

1. **Rotate `prod` and `dev` separately.** Never reuse a value across environments.
2. **Write the new value to the secrets manager first, then restart the service.** The app
   reads secrets once at startup, so a running process keeps the old value until restarted.
3. **Verify with `healthcheck` before deleting the old credential.**
4. **Record the rotation** (date, key, who) in the operations log.

### 4a. `SUPABASE_SERVICE_ROLE_KEY`

Supabase does not support two simultaneous service role keys, so this one has a brief
window where the old key stops working.

1. Supabase dashboard → the project → Settings → API keys.
2. Roll the `service_role` key. Copy the new value immediately.
3. Update `royalty-sync/<env>/config`:
   ```bash
   aws secretsmanager put-secret-value \
     --secret-id royalty-sync/prod/config \
     --secret-string file://config/settings.prod.json
   ```
4. Restart the sync service.
5. `APP_ENV=prod npm start -- healthcheck` → expect `"ok": true`.
6. If it reports _"reachable, but the service role key was rejected"_, the new key was not
   copied correctly. Re-copy from the dashboard; do not roll again.

Schedule: every 90 days, and immediately on any suspected exposure.

### 4b. `GHL_API_TOKEN`

1. GoHighLevel → Settings → Private Integrations.
2. Create a **new** integration with the same scopes rather than editing the existing one —
   this gives an overlap window with no downtime.
3. Update the secret bundle, restart, verify.
4. Delete the old integration once traffic is confirmed on the new token.

Schedule: every 90 days, and immediately if a token appeared in a log, a ticket or a screen
share.

### 4c. `WL_CLIENT_ID` / `WL_CLIENT_SECRET`

WellnessLiving issues these; they cannot be self-rotated.

1. Email the WL Integrations team requesting new OAuth2 credentials for the affected
   environment, stating the reason (routine rotation or suspected exposure).
2. On receipt: update the secret bundle, restart, verify with `healthcheck`.
3. Ask WL to revoke the previous pair once the new pair is confirmed working.

Schedule: annually, or immediately on suspected exposure. Because rotation depends on a
third party, treat exposure as an incident — see §5.

### 4d. Environment coordinates (`WL_API_HOST`, `WL_AUTH_HOST`, `WL_ID_REGION`, `WL_K_BUSINESS`, `SUPABASE_URL`, `GHL_LOCATION_ID`)

Not rotatable, but they do change — a new WL region, a rebuilt Supabase project, a moved GHL
location. Update the bundle and restart. No code change is required or permitted; the
environment-switch test in `tests/config.test.ts` exists to keep it that way.

### 4e. `SMTP_PASSWORD`

A Google App Password, not the account password — the account password will not authenticate
against `smtp.gmail.com` at all once 2-Step Verification is on, and 2-Step Verification is a
precondition for App Passwords existing.

1. https://myaccount.google.com/apppasswords — the page is reachable only by direct URL; no
   link to it appears in the account settings tree.
2. Create a new password (name it for the service, e.g. `royalty-sync`). Copy it out of the
   dialog immediately — it is shown once and cannot be retrieved afterwards.
3. Set it in **both** places, stripped of the spaces the dialog inserts: Vercel
   (`vercel env add SMTP_PASSWORD production,preview`) and any local `.env`.
4. Verify before deleting the old one — `transporter.verify()` authenticates without sending
   mail, so the check costs nobody an inbox item.
5. Revoke the previous entry on the same page.

An App Password grants **full access to the Google account**, not merely SMTP. Treat an
exposed one exactly as §5 describes, and note that revoking is instant and free — when in
doubt, revoke and re-issue rather than reasoning about whether the exposure mattered.
### 4f. Supabase Auth SMTP — a separate credential from §4e, and portal sign-in needs it

**This is not the sync service's SMTP.** §4e is the dead-letter notifier, which this repo
sends itself through nodemailer. The one below is configured **inside the Supabase
dashboard** (Authentication → Emails → SMTP Settings) and is what delivers a student's
one-time code. Nothing in this repository reads it, and nothing here will fail if it is
wrong — the only symptom is that students do not receive codes.

**Why it cannot be skipped.** Supabase's built-in sender delivers only to members of the
project and only a handful of messages an hour. It is enough to test a sign-in with your own
address and not enough for one real student.

Also set, on the same screens:

- **Authentication → Emails → Magic Link template:** `{{ .Token }}` in place of
  `{{ .ConfirmationURL }}`. This is the whole difference between a link and a 6-digit code;
  the API call is identical either way.
- **OTP expiry:** the default is one hour. Shorten it — ten minutes is ample for a code
  typed from an inbox.

Rotation: whatever the sending provider requires. Verify by requesting a code for an address
you control and watching it arrive, because `transporter.verify()` does not apply — the
sending is Supabase's, not ours.

**Configured and proven 9 Oct 2026.** A student requested a code through the portal's own
form, it arrived, and the sign-in completed. Before that date every sign-in failed and the
uniform 202 made the cause unreadable from the outside — see STATUS.md. The sending
provider and the account it sends from are **not recorded here yet**; fill them in, because
§10a tells an operator to check "the sending provider's log" and does not say whose.

---

### 4g. `JOTFORM_API_KEY`

Read by `lesson_signoff_check` only, to list the sign-off form's submissions (task 038,
phase 2). It is in `credentialValues()`, so it is scrubbed from every log line.

1. Jotform → Settings → **API** → Create New Key. Read Access is enough — the client
   only lists submissions.
2. Set it in the GitHub repository secret `JOTFORM_API_KEY` and any local `.env`.
3. Verify: the next hourly run's `lesson_signoff_check` is `ok`, not `failed` with
   `Jotform error 401`.
4. Delete the old key on the same page.

A key reads **every form and submission on the Jotform account**, signatures and
student names included. Treat an exposed one as §5 describes.

### 4h. `GOOGLE_REFRESH_TOKEN` / `GOOGLE_CLIENT_SECRET`

Read by `lesson_signoff_file` only (task 038, phase 3). All three Google credentials are in
`credentialValues()`, so they are scrubbed from every log line.

- **Refresh token:** repeat step 6 of "Making the Google credentials" (§1, phase 3), then
  revoke the old one at myaccount.google.com → Security → Third-party connections (removing
  the app there revokes **every** token it holds — make the new one afterwards).
- **Client secret:** Google Cloud → Clients → the client → add a secret, update
  `GOOGLE_CLIENT_SECRET`, verify, then delete the old secret. A refresh token survives a
  secret change.
- Verify: the next hourly run's `lesson_signoff_file` is `ok`, not `failed` with
  `Google token refresh failed`.

A refresh token is **full read/write on that account's Drive**. Treat an exposed one as §5
describes: revoke first.

### 4i. `JOTFORM_WEBHOOK_KEY`

Read by `api/jotform-webhook.ts` only (task 039), from Vercel's environment. Redacted from
every line the route logs. It is in the webhook URL on the form, so rotating it is two edits
that must happen together; a submission that arrives in between is refused (401) and filed
by the hourly passes instead, so nothing is lost.

1. Make a new value: `openssl rand -hex 32`.
2. Vercel → the project → Settings → Environment Variables → `JOTFORM_WEBHOOK_KEY` → the new
   value → redeploy.
3. Jotform → the form → Settings → Integrations → Webhooks → remove the old URL, add it again
   with `?key=<new value>`.
4. Verify: submit a test lesson; Vercel's log shows a `jotform_webhook` line, not a 401.

### 4j. `WL_WEBHOOK_KEY`

Read by `api/wellnessliving-webhook.ts` only (task 041), from Vercel's environment.
Redacted from every line the route logs. **WellnessLiving issues it**, so a rotation starts
with them: ask WL Support for a new `webhook_key` on the V2 subscription. Between WL
switching and Vercel being updated every delivery gets a 401 — that is safe, because WL
retries non-2xx for up to 3 days and the hourly sync covers the lessons regardless.

1. Ask WL Support to issue a new key for the subscription.
2. Vercel → this project → Settings → Environment Variables → `WL_WEBHOOK_KEY` → the new
   value, no trailing newline → redeploy.
3. Verify: mark a lesson attended; Vercel's log shows `wl_webhook_received`, and
   `/api/wellnessliving-webhook` answers 200, not 401.

### 4k. `STUDIO_SMTP_PASSWORD`

The same kind of credential as §4e, on a **different Google account** — the studio's mailbox,
not the operator's. Follow §4e's five steps against that account, with two differences:

- The variable goes in **three** places, not two: Vercel
  (`vercel env add STUDIO_SMTP_PASSWORD production,preview`), **GitHub Actions secrets**, and
  any local `.env`. Vercel runs the instant send; the workflow runs the reminder ladder and
  both reports. A split between them sends one lesson's form and its +3-day reminder from
  **different addresses, to the same parent**.
- Rotating it is not optional-at-leisure. While it is wrong, Google authenticates as nobody
  and the send fails — unlike a wrong `STUDIO_SMTP_FROM`, which succeeds with the wrong
  sender. A failed send is the better failure; do not "fix" it by clearing the block, because
  that silently reverts every parent email to the operator's address.

**Setting the block up for the first time:** add all five variables in one go. Adding them
one at a time means every deployment in between refuses to start, which is the guard working
and not a fault — but it is a self-inflicted outage if done on a live project.

Schedule: every 90 days, and immediately if it appeared in a log, a ticket, a screen share
or a screenshot.

## 5. If a credential leaks

1. **Rotate first, investigate second.** Follow the procedure above for that key.
2. **Determine the blast radius.** A leaked `service_role` key means full read/write on the
   Supabase project with RLS bypassed — assume the data was readable.
3. **If it was committed to git**, rotating is mandatory and not optional: the value stays
   in the history of every clone and fork. After rotating, purge it with
   `git filter-repo --replace-text` (or BFG) and force-push, then tell every clone holder to
   re-clone. CI runs gitleaks over full history on every push, so a leak should be caught
   before it spreads.
4. **Record it** in the operations log with the date, the key, how it leaked and what changed
   to stop a recurrence.

---

## 6. Pre-commit check (recommended)

CI scans on push, but catching a secret before it enters history is much cheaper:

```bash
# install gitleaks once: https://github.com/gitleaks/gitleaks/releases
gitleaks protect --staged --config .gitleaks.toml --redact
```

Wire it into `.git/hooks/pre-commit` if you want it automatic. The hook is local and
intentionally not committed — CI is the enforcement point.

---

## 7. The scheduled jobs

The schedule lives in **one place, GitHub Actions**, and that it is one place is a
plan limit rather than a preference.

| Where                                                                         | What                            | Why there                                               |
| ----------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------- |
| [`.github/workflows/sync.yml`](../.github/workflows/sync.yml)                 | Hourly at :17, the whole sync   | A runner has no 60-second cap                           |
| [`.github/workflows/sync-monthly.yml`](../.github/workflows/sync-monthly.yml) | Monthly re-read                 | Same cap, and this is the pass that needs the time most |
| [`.github/workflows/alerts.yml`](../.github/workflows/alerts.yml)             | Daily 06:00, the watchdog sweep | Moved off Vercel — see the warning below                |
| [`.github/workflows/signoff-digest.yml`](../.github/workflows/signoff-digest.yml) | Daily 05:15 (just after midnight in New York), the end-of-day sign-off report | Mails on healthy days too, so it is NOT the alert channel |
| [`.github/workflows/sync-range.yml`](../.github/workflows/sync-range.yml)     | An arbitrary range, by hand     | No cadence — it runs when somebody asks                 |
| [`.github/workflows/sync-run.yml`](../.github/workflows/sync-run.yml)         | Not a schedule                  | The environment the four above share, written once      |
| [`vercel.json`](../vercel.json)                                               | **No cron at all**              | It held the watchdog until 21 Sep 2026 — see below      |

**A `schedule:` only fires from the default branch.** A cron added on a feature
branch does not run, and GitHub reports nothing about it: the workflow simply does
not appear. A schedule that has never fired looks exactly like one that is merged
and quiet.

**`sync-run.yml` is a `workflow_call`, not a schedule.** Four workflows need the
same nineteen secrets. Four copies is four places to edit when a setting is
added, and the copy that gets forgotten does not fail — the variable arrives
**empty** and the job runs on a default nobody chose. Adding a secret now means
editing one file.

**Why the sync left Vercel on 18 Sep 2026, and what the 60 seconds cost.** The
deployment is on the Hobby plan: two cron entries, fired once a day, and a hard
**60-second** function cap. Every pass is written around that cap — it budgets
itself to 50s, stops _starting_ work, and leaves the rest queued. That is correct,
and it is also why draining the `client_visits` queue that day took **six
invocations** at roughly 400 items each, each ending in a 504.

A GitHub Actions runner has no cap; a job may run six hours. So the work moved to
where the clock is not the constraint, and it runs as **`sync:full-parallel`**,
which runs the passes concurrently rather than walking them one behind another —
spaced 2 s apart, with at most three queue-heavy passes at once, since 17 Dec 2026
(`SCHEDULED_PACING`). It runs hourly at **:17**, not :00: GitHub delays and drops
schedules at the top of the hour, and between 11 and 17 Dec the "hourly" run
started only every 8–20 hours. It must stay at least hourly: three jobs resume a
WellnessLiving report across runs, and the handle lives 3 hours
(`REPORT_HARD_TIMEOUT_MS`, held by `tests/report-handle-ttl.test.ts`).
A backlog that needed one invocation per 400 items now goes in a single run.
**Nothing about the Vercel account changed.**

**The monthly re-read left Vercel too, 18 Sep 2026, and it was the worst fit of
all.** It used to `curl` `/api/wellness-sync-historical`, which meant the one pass
that re-reads **two whole calendar months** was the one pass held to the tightest
clock in the system. It stopped early every time and left the rest queued. It now
runs `sync:historical` on a runner, with no cap and no budget: it drains, however
long that takes.

**The 50-second default went with it.** `runPass` used to fall back to
`DEFAULT_BUDGET_MS` — 50 seconds, which was never a general default but the Vercel
cap with a margin. Anything invoked off-platform inherited a serverless deadline,
stopped early, and **reported a clean finish**. There is now no default: no budget
means no deadline, and the three Vercel routes pass `FUNCTION_BUDGET_MS`
explicitly, which is where a platform limit belongs — with the platform, not with
the work.

**Nothing is scheduled on Vercel any more, as of 21 Sep 2026.**

The watchdog was the last one, and it was kept back on purpose: a watchdog on the
same platform as the thing it watches is not a watchdog. It is now
[`alerts.yml`](../.github/workflows/alerts.yml), and `vercel.json` has no `crons`
block at all.

**So the watchdog now shares a failure with what it watches.** One Actions outage
takes the sync **and** the alert that would have said the sync had stopped, and
the first anyone hears of it is a stale report. That is a real loss, taken
knowingly, and it is written here rather than left to be rediscovered — which is
how the 14–18 Sep outage went unnoticed for four days.

**`CRON_SECRET` is no longer load-bearing.** It existed because Vercel Cron sent
it as the bearer. With no Vercel cron, nothing sends it; the token that still
matters is `SYNC_TRIGGER_TOKEN`, which every route accepts and which is what a
human calling `/api/sync-job` by hand uses. `isAuthorizedByAny` takes either, so
leaving `CRON_SECRET` set costs nothing and removing it breaks nothing.

**`/api/wellness-sync-all` is not scheduled either**, only callable by hand. It
was the safety net for "Actions is unavailable". That net is now thinner: if
Actions is down, the watchdog is down with it, and somebody has to notice
unprompted.

**What nothing covers.** If Actions is disabled, out of minutes, or simply drops
the scheduled run — GitHub treats `schedule:` as best-effort and skips it under
load — nothing runs and nobody is told. No internal check can cover that;
something outside the platform has to notice the platform. **An external uptime
monitor is the other half, and it is not set up.** It is not in this repository
because it is not code.

**The named jobs did not go away.** `/api/sync-job?job=<name>` is still the route
for all seven, still callable by hand, and still what to reach for when one group
needs re-running on its own. Only the routine driver changed.

| Job                | What it covers                                                       |
| ------------------ | -------------------------------------------------------------------- |
| `schedule-window`  | The class/appointment schedule, −7 / +30 days                        |
| `catalogue`        | Locations, shop categories, promotions, service categories, services |
| `clients`          | Every client WL lists, plus the GoHighLevel match                    |
| `teachers`         | Staff, their teaching flags and services                             |
| `attendance-close` | Who actually turned up, for sessions that have ended                 |
| `purchases`        | Purchases, receipts, per-item detail                                 |
| `transactions`     | WL's two transaction reports — every payment and every paid item     |

**The workflow needs the sync's own environment as repository secrets** — the WL
credentials, the Supabase service role key, the GoHighLevel token and the SMTP
settings, the same set [`.env.example`](../.env.example) lists. They are secrets
and never literals in the workflow file, for the reason hosts are never literals
in `src/` and `api/`. `sync-monthly.yml` needs only `SYNC_BASE_URL` and
`SYNC_TRIGGER_TOKEN`, because it calls the route rather than running the sync.

**Overlap is safe, and the workflow serialises anyway.** Each pass takes a
5-minute database lease, extended by heartbeat, and the durable queue is the
cursor — so a run that is cancelled or times out loses nothing and the next one
resumes. The `concurrency` group still queues runs rather than overlapping them,
because a second runner would spend its time discovering every job is locked.

**`transactions` behaves differently from the other six, and that is expected.**
It reads an asynchronous WellnessLiving report, and since 8 Oct 2026 a single
run requests the build, waits for it (sleeping between polls, inside the pass
budget) and reads it, so a normal run ends `ok`. `partial` now means the build
outlasted the budget or a poll was deferred more than a minute. A run that
reports `partial` with `pay_transaction.synced_at` not moving is NOT the pass
working — before 8 Oct that pattern hid six days of nothing (STATUS.md). What is NOT expected is
`sync_job_state.report_handle` staying set with `page_number` unchanged across
several runs — that means the build is being restarted rather than read, and the
first thing to check is whether `last_key` (the frozen window) is being rewritten
between invocations.

Vercel Cron sends `CRON_SECRET` as the bearer automatically. No route can be
reached without a token. `/api/alerts` accepts `SYNC_TRIGGER_TOKEN` or
`CRON_SECRET` but deliberately **not** `HEALTHCHECK_TOKEN` — a token handed out
for polling a status page should not be able to mail anybody.

**If `CRON_SECRET` is unset, Vercel sends no `Authorization` header at all**, and
every cron gets a 401 in about 5ms having reached nothing. This cost four days in
September 2026 and it is silent by construction: the routes answer a wrong token
and an unconfigured one identically, so the endpoint reveals nothing about its own
setup — and the log line says `401`, not "your secret is missing". The tell is in
Vercel's own logs: `User Agent: vercel-cron/1.0`, status `401`, `External APIs: no
outgoing requests`. Setting the variable is not enough on its own; Vercel hands
environment variables to **new deployments only**, so a redeploy has to follow.

**The alert sweep 401s with everything else**, which is the part that turns a
broken secret into a silent outage. See "What it still cannot catch" below.

**Why the alert sweep is its own cron and not part of a sync.** The sync routes
already mail a digest of what died during their own run, which covers failures.
It cannot cover the failure this one exists for: if the thing that stops running
_is_ the sync, an alert hosted inside the sync never executes — the one check
designed to notice that nothing happened is the check that does not happen. Its
own function on its own schedule is what breaks that circle. A condition it
reports is still true the next time it looks, so a missed sweep is not a gap.

**And it is now the only sync-adjacent thing still on Vercel's clock**, which is
deliberate: the driver and the watchdog should not share a failure. If Actions is
disabled, out of minutes or looking at a broken branch, this still runs and still
mails that the jobs have gone overdue.

**What it still cannot catch.** If the deployment itself is gone, paused, or
never received these crons, this function does not run either and nobody is
told. No internal check can cover that — something outside the platform has to
notice the platform. An external uptime monitor against `/api/health` is the
other half, and it is not in this repository because it is not code. **Open —
see section 9.**

**The clock is the dependency order.** `schedule-window` runs at 01:00 and
`catalogue` at 02:00 so sessions reference services that are already current;
that hour is the whole reason they are two jobs and not one. Inside a group the
listed order is also dependency order — the catalogue ends with `service_sync`
because that pass writes authoritative titles over the stubs the purchase writer
left, and running it first would put the stub over the real thing.

**A job that overlaps itself stands down.** Every pass takes its job's lease
(migration 0035), so a run still going when the next one fires does not double
up — the second one reports `skipped` for those passes and carries on. Two jobs
that share a pass behave the same way. `skipped` in a cron log is therefore not
a failure.

To see the jobs the deployment actually knows about, ask it — the list comes
from `JOB_GROUPS`, not from this table:

```bash
curl https://<deployment>/api/sync-job -H "Authorization: Bearer $SYNC_TRIGGER_TOKEN"
```

Running one by hand is the same call with `?job=`:

```bash
curl -X POST "https://<deployment>/api/sync-job?job=purchases" -H "Authorization: Bearer $SYNC_TRIGGER_TOKEN"
```

### What each pass does, and how long it takes

Measured over 26,516 `sync_run` rows, 31 Aug – 1 Sep 2026. These are steady-state
durations against an already-populated database — a first backfill is very much
longer, and the `max` column is where those show up.

Grouped by the job that owns each pass, in the order that job runs them.

| Job                | Pass                    | Reads                                             | median    | p90   | observed max |
| ------------------ | ----------------------- | ------------------------------------------------- | --------- | ----- | ------------ |
| `schedule-window`  | `schedule_sync`         | class schedule, −7 / +30 days                     | 2.8s      | 3.1s  | 8.3s         |
| `catalogue`        | `location_sync`         | locations                                         | 2.5s      | 2.8s  | 7.3s         |
| `catalogue`        | `shop_category_sync`    | shop categories                                   | 2.5s      | 2.9s  | 6.9s         |
| `catalogue`        | `promotion_sync`        | promotions, per location                          | 2.8s      | 3.1s  | 16.9s        |
| `catalogue`        | `service_category_sync` | bookable service categories                       | 2.8s      | 3.1s  | 8.7s         |
| `catalogue`        | `service_sync`          | bookable service catalogue — **last, on purpose** | 2.8s      | 3.1s  | 8.3s         |
| `clients`          | `login_type_sync`       | membership/login types — **first, on purpose**    | 2.5s      | 2.9s  | 8.7s         |
| `clients`          | `client_list_sync`      | every activated client                            | 2.5s      | 2.8s  | 41.2s        |
| `clients`          | `profile_sync`          | contact detail, per person                        | 3.4s      | 3.8s  | 6.0m         |
| `clients`          | `ghl_match_sync`        | GoHighLevel contact matching                      | 2.0s      | 2.2s  | 7.3m         |
| `teachers`         | `staff_sync`            | staff → `person`                                  | 2.5s      | 2.8s  | 7.8s         |
| `attendance-close` | `client_session_sync`   | appointments                                      | 3.4s      | 3.8s  | **80.3m**    |
| `attendance-close` | `attendance_sync`       | attendance, **every** session                     | **31.1s** | 33.6s | 58.7m        |
| `purchases`        | `purchase_sync`         | purchases, per person                             | 3.4s      | 3.8s  | 7.3m         |
| `purchases`        | `receipt_sync`          | the money on each purchase                        | 2.0s      | 2.4s  | **90.4m**    |
| `purchases`        | `purchase_element_sync` | item detail, recipient, membership state          | **17.3s** | 18.9s | 17.4m        |

`login_type_sync` runs before the client list because the teacher view joins on
`is_teacher_type` — without it nobody is a teacher, however well everything else
synced.

`historical_schedule_sync` belongs to no group — it has its own cron and its own
route. One month chunk measured at 9.3s.

### What "expected runtime" means here

`FUNCTION_BUDGET_MS` stops a run **starting** new passes at 50s, under Vercel's
60s ceiling. So the number that matters per job is the sum of its medians:

| Job                      | Median sum | Fits one invocation?      |
| ------------------------ | ---------- | ------------------------- |
| `schedule-window`        | ~3s        | Yes                       |
| `catalogue`              | ~13s       | Yes                       |
| `clients`                | ~10s       | Yes                       |
| `teachers`               | ~3s        | Yes                       |
| `attendance-close`       | ~35s       | Yes, with little room     |
| `purchases`              | ~23s       | Yes                       |
| `/api/wellness-sync-all` | ~85s       | **No — always `partial`** |

That table is the point of splitting the schedule into named jobs. The full sweep
at 04:00 sums to roughly 85 seconds against a 50-second budget, so it reports
`partial` with its trailing passes marked `ran: false` — which is safe, because
the queue is the cursor, but on its own it meant the trailing passes fell a day
behind every time a run was full. Each named job now fits inside one invocation,
and `/api/wellness-sync-all` is kept as the safety net that catches anything a
named job missed rather than the thing the system depends on.

A job taking materially longer than its median sum, repeatedly, is the signal
worth acting on — not a single `partial`. `attendance-close` is the one to watch:
`attendance_sync` re-seeds from **every** session row rather than a recent
window, so its cost grows with the schedule's history, not with what changed, and
it is the first job that will outgrow the budget.

Each group also declares `expectedEveryHours` in
[`src/sync/jobs.ts`](../src/sync/jobs.ts) — 24 for all six — and the overdue
alert compares that against `last_clean_completion_at`. If you change a cron in
`vercel.json`, change that number in the same commit; nothing at runtime can read
the schedule, so the two are kept in step by a test, not by inference.

### Why the alert sweep has its own cron

The sync routes already mail a digest of what died during their own run, and
that covers failures. It cannot cover the failure the sweep exists for: if the
thing that stops running IS the sync, an alert hosted inside the sync never
executes. The check designed to notice that nothing happened would be the check
that does not happen. Its own function on its own schedule breaks that circle.

It is scoped differently from the sync's own call, deliberately. The sync passes
`since` so it mails about items that died in that run and does not re-mail
yesterday's news. The sweep passes none, because it reports **conditions** and
not events - a job overdue against its cadence, a parked backlog past the
threshold, a record flagged for review beyond 48 hours - and a condition is
still true the next time somebody looks.

`HEALTHCHECK_TOKEN` is **not** accepted here, though it is accepted by
`/api/health` and `/api/sync-status`. Sending mail is an action, and a token
handed out so somebody can poll a status page should not be able to mail people.

> **What no internal check can catch.** If the deployment is gone, paused, or
> never received these crons, the sweep does not run either and nobody is told.
> Something outside the platform has to notice the platform. An external uptime
> monitor against `/api/health` is the other half of this, and it is not in the
> repository because it is not code. **It is not set up yet — see section 9.**

Prove the channel works, on demand, without waiting for something to break:

```bash
APP_ENV=prod npm start -- alert:test
```

That sends the real digest built from the real database, so it exercises reads,
wording and SMTP together. It exits 1 if nothing was sent.

### Is it healthy right now

```bash
node scripts/queue-status.mjs
```

or, with only a browser and the database:

```sql
select * from sync_queue_progress where k_business = '<k_business>' order by work_type;
select job_name, state, last_seen_at, last_clean_completion_at
  from sync_job_state where k_business = '<k_business>' order by job_name;
```

`pct_done = 100` on every row with `pending = 0` and `in_progress = 0` means the
queue has drained. `last_clean_completion_at` moves **only** on a clean drain, so
a stale value there with a recent `last_seen_at` means the job is running but has
not finished cleanly in a while.

---

### The approval queue: what an admin does each day, and how the phase ends

While `SIGNOFF_REQUIRE_APPROVAL` is on (§1, and it is ON unless explicitly
`false`), **no sign-off form reaches a parent until a human releases it.** The
sync still does everything else — it reads attendance, writes the lesson row,
snapshots the names — and then stops. That is deliberate for the testing phase:
the first emails to go to a family are ones somebody has read.

**Each day, in the portal:**

1. Sign in as an admin and open **Admin → Approvals**.
2. Each row is one lesson: date and time in studio time, student, teacher, FI,
   and the parent it would be emailed to. **Open the form link** — it is the
   same prefilled link the parent will receive, not an approximation of it.
3. If it looks right, press **Send**. The email goes out immediately and the row
   leaves the queue.
4. If it does not, fix the cause in WellnessLiving or the portal mapping and
   leave it. It will be offered again on the next pass with the corrected
   details; nothing has been emailed, so there is nothing to retract.

Pressing Send records the approval in the database **and then** asks the sync
service to deliver. If that second step fails — cold start, network blip — the
lesson stays approved and the hourly `lesson_signoff_release` pass sends it.
Nobody has to click twice, and no click is ever lost.

**A backlog is visible, not silent.** The month-end email and the report sheet
both carry an `Awaiting approval` count, shown even at zero while the gate is on,
and the email's subject names it first when it is non-zero. If nobody has opened
the queue for a week, the month-end email says so.

**If the queue page says it is not configured**, `PORTAL_SERVICE_TOKEN` (here) or
`SIGNOFF_SERVICE_URL` / `SIGNOFF_SERVICE_TOKEN` (portal) is unset — see §1. The
gate still holds, and approvals already recorded still go out on the hourly pass:
only the queue page and the immediate send are affected.

**Verifying one lesson end to end without emailing a family.** Pressing Send
emails a real household, which is an awkward place to discover a broken link. So
for the testing phase the approvals page can point one send at an address of your
own. Turn it on (`SIGNOFF_ALLOW_TEST_RECIPIENT=true`, §1) and an address field
appears beside each row.

This runs the **real** flow — same approval, same re-checks, same builder, same
SMTP — and changes only where the email goes. That is the point: a test that took
a different path through the code would prove that path works, not this one.

Two consequences, both deliberate:

- **The lesson is consumed.** The row becomes `sent`, and a sent row is never
  offered again, so the mapped parent will not receive that lesson's form. Use a
  test student or a lesson you do not need signed.
- **Reminders follow the address you typed**, not the mapping (`sent_to`,
  `0087`). Otherwise the form would go to you and the +3-day reminder to the real
  parent, chasing a signature for something they never received.

The three re-checks still apply. A lesson WellnessLiving no longer marks attended
is not sent anywhere, your own inbox included, and a student with nobody mapped
who may sign is still refused — the override says where a form goes, never
whether it may go.

Turn it off again when the run is done:

```bash
vercel env rm SIGNOFF_ALLOW_TEST_RECIPIENT <env>
```

With it off, the field disappears, and a lesson already approved to a chosen
address is **refused** by the release pass rather than quietly emailed to the
parent instead.

**Ending the phase is one setting, and nothing else:**

```bash
vercel env rm SIGNOFF_REQUIRE_APPROVAL <env>
vercel env add SIGNOFF_REQUIRE_APPROVAL <env>   # value: false
```

Then redeploy. From the next pass, lessons are emailed as they are read, which is
exactly what task 042 did. **No migration is needed** — approval is a column and
not a status value (`0086`), so held rows are already `pending` and the old path
picks them up untouched. The approval columns stay, and keep their record of who
released what during the phase.

Two things to know before you flip it:

- **Drain the queue first.** A lesson that is `pending` when the flag goes off is
  sent on the next pass without anybody approving it. That is the intended
  behaviour, not a bug — but it means the switch can send a batch, so clear the
  queue (or accept the batch knowingly) rather than discovering it afterwards.
- **An empty value is the default, which is ON.** `vercel env add` with a blank
  prompt stores `""`, and `""` means "on" here. A misspelling (`no`, `off`) is a
  config error that fails the run rather than a quiet `false`.

To put the gate back, set it to `true` or remove the variable.

### Stopping reminders entirely: `SIGNOFF_PAUSE_REMINDERS` (10 Dec 2026)

The approval gate holds the **first** email only. Once a lesson is `sent`, its
reminders are automatic — `lesson_signoff_remind` selects on `status = 'sent'`
and never looks at `approved_at`, because the decision to email that family was
already taken. So a deployment being used for testing can still be chasing real
parents on a schedule nobody is watching, which is what happened on 9 Dec 2026.

**Where to set it, and it is not Vercel first.** The reminder pass runs on a
schedule in **GitHub Actions**, not on Vercel — `sync.yml` → `sync-run.yml` →
`sync:full-parallel`. So the setting that matters is a repository secret:

1. **GitHub → Settings → Secrets and variables → Actions → New repository secret**,
   name `SIGNOFF_PAUSE_REMINDERS`, value `true`. **The `env:` block in
   `sync-run.yml` must also forward it** — a secret no line forwards is a setting
   the operator believes they have set and the runner never sees. It is forwarded
   as of 10 Dec 2026; check the file if reminders keep arriving.
2. **Vercel → Project Settings → Environment Variables**, same name and value, then
   redeploy. Nothing on Vercel sends a reminder on a schedule, but
   `POST /api/sync-job?job=lesson-signoff` runs the reminder pass on demand, and
   that route is the one way to reach it without Actions.
3. **`.env`** in the repository root, for a CLI run from a clone. Local only.

The scheduled workflow reads the workflow file from the **default branch**, so a
change to `sync-run.yml` has to be merged before the secret has any effect.

Then redeploy. The pass reports `skipped — lesson sign-off reminders is paused:
SIGNOFF_PAUSE_REMINDERS is on`, which is deliberately different from "nothing was
due": a paused pass must not read like a quiet one, or a flag set in one month is
still holding back every reminder in the next.

**Nothing else changes.** Lessons are still created from attendance, still listed
in the approval queue, and an admin can still release one — to a typed address if
`SIGNOFF_ALLOW_TEST_RECIPIENT` is on. While the flag is up, the only sign-off mail
that can leave is one a human chose to send. Detection, Drive filing and the
month-end report are untouched.

**IT PAUSES, IT DOES NOT CANCEL — turning it OFF is the dangerous move.**
`reminder_count` does not advance while it is on, so every step that falls due
meanwhile is still due and goes out on the first pass after it comes down. Before
removing it, count what is waiting:

```sql
select count(*) from lesson_signoff
 where k_business = '<id>' and status = 'sent' and signed_at is null
   and reminder_count < 3;
```

That is an upper bound on the emails the next pass may send — roughly one per
lesson, because overdue steps are collapsed into a single reminder, not sent one
after another. If that number is not one you are willing to send, the flag is not
the tool: a reminder that must never be sent has to be stopped in the row, by
advancing `reminder_count` or by moving the lesson out of `sent`.

To resume, set it to `false` or remove the variable. An empty value is the
default, which is **off** (reminders send) — the opposite default from the
approval gate, because reminders are the intended behaviour and pausing them is
the exception. A misspelling (`yes`, `on`) is a config error, not a quiet off.

---

## 8. Applying the app-schema split (0047-0049)

The portal's thirteen tables live in a schema of their own, `app`. Two things
outside the migrations have to be true for that to work, and **both are silent
when they are not**.

**Order matters, and there is a window.** Between step 2 and step 3 the portal
reads nothing.

1. **Expose the schema to PostgREST.** Supabase Dashboard -> Settings -> API ->
   **Exposed schemas**: add `app`. Until this is done every portal query returns
   **PGRST106**, not an empty result - PostgREST does not know the schema is
   there. The `grant usage` in `0047` is necessary and not sufficient; this
   setting is a second, separate switch.

2. **Run the migrations, in order.** `0047` moves the tables and re-points the
   fourteen projection functions. `0048` creates `organization` in `app`. `0049`
   is the reconcile.

   `0047` must not be split. A database that has had the move without the
   re-point raises nothing until the next sync, and then fails a trigger on
   `public.session` with `relation "public.cohort_link" does not exist` - which
   fails the sync's own INSERT.

3. **Deploy the portal** with `db: { schema: 'app' }` in its Supabase client.

### Verifying it took

```
supabase/checks/portal_projection_verify.sql   every table and trigger, and no
                                               WL column on an owned table
supabase/checks/identity_trigger_cases.sql     the triggers by DOING - insert,
                                               observe, ROLLBACK
```

Run **both**. The first proves the shape, the second proves the triggers still
fire across the schema boundary, and only the second can tell you the projection
is alive rather than merely present.

`npm run verify` covers the static half: `tests/app-schema.test.ts` fails the
build if any migration from `0047` on still addresses an owned table as
`public.`, or if a check script's catalogue lookup still says `table_schema =
'public'` - which would make that check report PASS by matching nothing.

### If the sync starts failing after the move

Look for `relation "public.<table>" does not exist` in the `sync_run.error`
column. That is a projection function that was not re-pointed. It is not
recoverable by retrying; re-run `0047`, which is safe to re-run, and then `0049`
to fill whatever was missed while it was broken.

## 9. Recovery procedures

Read section 7 first: most of what looks like a failure is a budgeted run doing
exactly what it was built to do. In particular, `partial` from
`/api/wellness-sync-all` is expected every night, and `skipped` means a lease
was held by a run still going — neither is an incident.

### 8a. A run reported `partial`, or the queue has items outstanding

**Usually: do nothing.** `partial` is the normal way a long run ends. The queue is
durable, the next invocation resumes from exactly what was left, and no work is
lost. Act only if `pending` has not fallen across several consecutive runs.

To push it along without waiting for the schedule:

```bash
curl -X POST https://<deployment>/api/wellness-sync-all -H "Authorization: Bearer $SYNC_TRIGGER_TOKEN"
```

Or push just the job that is behind, which is cheaper and does not re-touch
everything else:

```bash
curl -X POST "https://<deployment>/api/sync-job?job=<name>" -H "Authorization: Bearer $SYNC_TRIGGER_TOKEN"
```

Repeat until `/api/sync-status` reports `"complete": true`. Each call does one
budget's worth. For a large backfill, run it locally instead — there is no
50-second ceiling outside the platform:

```bash
APP_ENV=prod npm start -- sync:full-parallel
```

### 8b. Triggering the historical load

The monthly route re-reads the last two months on its own. To load a **specific**
range — a year of history, or one month that needs re-checking — ask for it, and
that request takes priority over the routine re-read.

```bash
curl -X POST https://<deployment>/api/wellness-sync-historical -H "Authorization: Bearer $SYNC_TRIGGER_TOKEN" -H "Content-Type: application/json" -d '{"start":"2024-01-01","end":"2024-12-31"}'
```

or set the window and let the next run pick it up:

```bash
node scripts/window.mjs --job=historical_schedule_sync --start=2024-01-01 --end=2024-12-31 --apply
```

The range is cut into calendar months, one queue item each, so an interrupted run
resumes at the month it reached rather than restarting. The request clears itself
once the job drains cleanly — it is an instruction, not a setting.

To do the same for **appointments** rather than classes, point at
`client_session_sync`. A start with no end means "from there to now":

```bash
node scripts/window.mjs --job=client_session_sync --start=2024-01-01 --apply
```

### 8c. Reading the parked queue

An item that exhausted its three attempts (1, 5 and 25 minutes apart) is parked in
state `dead` and will not be retried by anything.

```bash
node scripts/dead-items.mjs
```

Add `--work-type=purchase_receipt` to narrow it, or `--verbose` for the full error
text. Without a clone:

```sql
select work_type, last_error_sid, last_http_status, count(*)
  from sync_queue
 where k_business = '<k_business>' and state = 'dead'
 group by 1, 2, 3 order by 4 desc;
```

Read `last_error_sid` before deciding anything. `id-nx` means WellnessLiving says
the record does not exist — almost always an upstream deletion, and re-queueing it
just burns three more attempts every run.

### 8d. Re-queueing

```bash
node scripts/requeue.mjs --work-type=user_profile
```

That is a dry run: it prints what it would change and exits. Add `--apply` to make
it happen. `--sid=id-nx --invert` re-queues everything except the deletions.

Without a clone:

```sql
update sync_queue
   set state = 'pending', attempt_count = 0, next_attempt_at = now()
 where k_business = '<k_business>'
   and state = 'dead'
   and work_type = 'user_profile'
   and coalesce(last_error_sid, '') <> 'id-nx';
```

The error columns are deliberately left in place: if the item dies again, the old
error still on the row is what shows it is the same failure and not a new one.

### 8e. A run died and left its items claimed

A process killed mid-item leaves rows in `in_progress` holding a lease. This
recovers on its own — `sync_run.heartbeat_at` and the `abandoned` state (migration
`0033`) retire a run whose process died, and the lease expires. Wait one run cycle
before intervening.

If it is genuinely stuck, release the claims:

```sql
update sync_queue
   set state = 'pending', next_attempt_at = now()
 where k_business = '<k_business>'
   and state = 'in_progress'
   and updated_at < now() - interval '1 hour';
```

Do this only when no run is active — check `sync_job_state.state` first. Releasing
a lease a live run still holds means two workers on the same item; the writes are
upserts so the data survives, but the work is done twice.

### 8f. Forcing a full re-read from the beginning

The appointment pass decides between "full history" and "last three days" by
whether it has ever drained cleanly. Clearing the watermark sends it back to a
full backfill:

```sql
update sync_job_state
   set last_clean_completion_at = null
 where k_business = '<k_business>' and job_name = 'client_session_sync';
```

Expect hours, not minutes — the observed first backfill was 80 minutes. Run it
locally rather than through the deployed route.

### 8g. Nothing works and the credentials are suspect

```bash
APP_ENV=prod npm start -- config:check
```

That makes no network calls and proves every key is present and well-formed. Then
`config:show` for what actually resolved, credentials fingerprinted, and
`healthcheck` for whether every dependency answers.

A 401 or 403 in `last_http_status` across many items at once is a credential
problem, not a data problem. Go to section 4.

---

### 8h. `57014: canceling statement due to statement timeout` — the queue is too big

`sync_queue` keeps every `done` row until something deletes it, and past about a
million rows ordinary statements start crossing the timeout. The symptom moves
around — the fresh-done dedupe read (30 Sep, killed 16 of 18 passes), the
post-drain count (9 Oct), `enqueue_sync_items` itself (13 Oct, `attendance_sync`,
3,500 items left unqueued) — so treat the table size as the cause whichever
statement is named. **Size means two things: rows, and the space dead rows left
behind.** If the count below is small and statements are still slow, skip to "it
is bloat" at the end of this section.

Check it first. If a plain count will not finish, that is your answer:

```bash
node scripts/queue-status.mjs
```

The `queue-prune` workflow runs **hourly at :50** (since 26 Nov 2026; it was
daily at 05:30) and, in order:

1. deletes `dead` rows over **2 days** old whose target has a later `done` row
   (resolved; an unresolved dead row is never touched);
2. deletes `done` rows over **3 days** old (was 20 — which held ~1.16M rows);
3. if the table is still over **300,000** rows (`sync_queue_estimated_rows()`,
   never `count(*)`), deletes the oldest `done` rows until it is not, **never
   inside the last 24 hours**.

It writes a `queue_prune` row to `sync_run` each run. `failed` there — or a red
`queue-prune` run in Actions — means it threw, or the table is over the cap with
only the last day's rows left; the morning sweep mails it. `partial` means a step
stopped at `--max-batches` and the next hour carries on. **Needs `0073`**, which
is applied (since 26 Nov 2026).

To run it by hand — dry run first, which is the default and prints what the age
rule would delete:

```bash
APP_ENV=prod npm start -- queue:prune
```

Then, to actually delete:

```bash
APP_ENV=prod npm start -- queue:prune --apply
```

`--days=N` overrides the window, `--cap=N` the row cap, `--batch=N` the rows per
statement, and `--max-batches=N` bounds each step of one run. `state: partial` in
the output means the backlog did not clear in this run — expected while it is
still large; run it again. Exit 1 means `failed`: read `error` in the output.

**If it fails with "over the cap"**, a single day's volume is over 300,000 rows.
Nothing is deleted to fix that, on purpose. Find what queued so much (a backfill,
a re-seed) and raise `--cap` in `queue-prune.yml` only if the volume is expected.

**Never take `--days` below 2.** `enqueue()`'s dedupe reads the last 24 hours of
`done` rows to decide a target was already refreshed today; prune inside that
window and it re-queues the same work the same day. The command refuses anything
at or under 1 day, but it cannot stop you editing the cron.

**Run a large clear while the sync is idle.** Competing with a live pass for the
same table is how a cleanup becomes an incident. The schedule is :50 for that
reason: `sync` runs hourly on the hour, so ten minutes before leaves it a clear
run, and hourly batches are small once the backlog is gone.

**If the row count is fine and it is still slow, it is bloat.** This happened:
on 27 Nov 2026 the table was down to ~172,000 rows and a whole-table count was
still cancelled at ~9 s, and `attendance_sync` had failed the night before inside
`enqueue_sync_items`. Deleting rows makes their space reusable; it does not give
it back, and every index keeps its old size. The prune cannot fix this and
running it again will not help.

1. **Confirm it.** Run [`supabase/checks/sync_queue_bloat.sql`](../supabase/checks/sync_queue_bloat.sql)
   in the SQL editor and keep the output. `heap_bytes_per_live_row` in the
   thousands (a queue row is a few hundred bytes) is the answer. PostgREST cannot
   read any of this, which is why it was only ever inferred.
2. **Make sure no `sync` run is in progress** in GitHub Actions, and that the
   next one is not about to start (hourly on the hour; `queue-prune` at :50).
3. **Reclaim the space:**

   ```sql
   vacuum (full, analyze) public.sync_queue;
   ```

   It rewrites the table and all its indexes under an **exclusive lock** — every
   read and write of `sync_queue` waits until it finishes. A pass that starts
   meanwhile will time out, not corrupt anything: the queue is the cursor.

4. **Apply `0074`** if it is not already (the check prints `none - 0074 not
applied` when it is missing). It sets autovacuum on this table to start at
   `2000 + 0.02 × rows` dead rows instead of the stock `50 + 0.2 × rows`, so the
   bloat does not build back. It takes no blocking lock and can run at any time.
5. **Run the check again**, then once more a day later. Total size should have
   fallen to roughly live rows × a few hundred bytes plus indexes, and
   `dead_rows` should sit in the low thousands. Tens of thousands a day later
   means `0074`'s settings are not holding — they were chosen by arithmetic, not
   measured.

`enqueue()` also defends itself since 27 Nov: 200 rows a statement instead of
500, and a chunk that hits a statement timeout is sent again up to 3 times. That
keeps one slow statement from failing a pass; it does not make a bloated table
fast.

**Not every `57014` is the queue.** Read the `[table=…]` in the error first
(`sync_run.error`). `[table=purchase]` on `receipt_sync` and `[table=attendance]`
on `lesson_signoff_sync` were missing indexes, not bloat — Actions runs #337 and
#339, 14 and 16 Dec 2026. `0091` adds both. **Apply it while no `sync` run is in
progress** (plain index builds block writes on those two tables for the seconds
they take), and deploy the `receipt_sync` change with it: the new seed pages by
key, and without `0091` that is still a scan of `purchase`.

---

## 10. Data traps and open questions

What is unresolved, and which numbers are provisional. Anyone inheriting this
needs this section more than any other.

### Traps that will bite

| Trap                                                | What happens                                                                                                                                                | Where                              |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| WL answers **HTTP 200 for errors**                  | The failure is inside the body. Every call must assert `status === "ok"` — a structural test fails the build if any module outside the client calls `fetch` | [WL-API-NOTES.md](WL-API-NOTES.md) |
| `dt_date` needs a time component                    | `2026-08-19` is rejected; `2026-08-19 00:00:00` works. Silent                                                                                               | [WL-API-NOTES.md](WL-API-NOTES.md) |
| …except where it must **not** have one              | The class-schedule endpoint wants bare dates. The two are not interchangeable                                                                               | `src/sync/pass.ts`                 |
| WL keys are **text**, never integers                | A leading zero is lost as an integer, and the record is then unfindable                                                                                     | [DATA-MODEL.md](DATA-MODEL.md)     |
| Money is `numeric(12,2)`, never float               | WL sends `"280.00"` as a string. Float drift in a royalty figure is not recoverable                                                                         | [DATA-MODEL.md](DATA-MODEL.md)     |
| List endpoints return **keyed objects**, not arrays | Iterate with `Object.values()`. Two endpoints — promotions and shop categories — return real arrays instead                                                 | [WL-API-NOTES.md](WL-API-NOTES.md) |
| Hosts never appear in source, logs or records       | Enforced by `tests/no-hardcoded-config.test.ts`                                                                                                             | [CLAUDE.md](../CLAUDE.md)          |

### Open with WellnessLiving

| Question                           | Status                                                                                                                    | What it blocks                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| A way to enumerate **all clients** | **Open.** No list endpoint; search requires a term. People are discovered through staff records, purchases and attendance | Coverage is everyone who has transacted, **not** the full client base. Any client count is a floor, not a total |
| **Staff pay amounts**              | **Open.** WL returns which pay rate applies, never the amount, and no documented endpoint resolves it                     | Revenue per class is available. **Profit per class is not.** Any margin figure is unavailable, not zero         |

Before recording a new WL blocker, check the parameter names first. Two of the
four originally recorded turned out to be our own mistakes — `dt_date` versus
`dt_date_local`, and `k_class_period` versus `k_appointment`.

### Open with the client

| Question                                        | Status                                                                                                                                                                            |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which GoHighLevel custom fields may be reported | **Open.** `ghl_custom_field.is_reported` defaults to false, so nothing reaches a client record until somebody says it should. Confirming the list is an `UPDATE`, not a migration |
| Raw payload retention                           | **Open.** Every response is kept indefinitely. No retention period has been agreed                                                                                                |

### Open on our side

| Question                              | Status                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One cron per day against an ~85s pass | **Closed**, migration 0035 / named jobs. The schedule is now seven jobs that each fit one 50s invocation, with `/api/wellness-sync-all` kept as the safety net. `attendance-close` (~35s of median) is the one with least headroom and will need splitting next — see section 7                                                                               |
| No external uptime monitor            | **Open.** `/api/alerts` notices a job that stopped running, but nothing notices the deployment itself being paused, deleted or never given these crons — in that case the alert sweep does not run either and nobody is told. Needs a monitor outside the platform polling `/api/health`; it is configuration, not code, so it cannot live in this repository |
| No external uptime monitor            | **Open.** Every alert in this system runs inside the system. If the deployment is paused or the crons never registered, nothing runs and nothing is sent. An external monitor pinging `/api/health` is the only thing that catches that                                                                                                                       |
| `sync_job_state` page cursor          | Built, unused. Waits on a paginated WL endpoint                                                                                                                                                                                                                                                                                                               |
| Royalty calculation itself            | Not started. The inputs are being collected; the calculation is the next piece of work                                                                                                                                                                                                                                                                        |

### Numbers that are provisional

Say so when reporting these:

- **Any client count** — bounded by who we can enumerate, not by who exists
- **Any margin or profit figure** — staff pay amounts are unavailable
- **Service names** — 9 services are in the bookable catalogue against ~200 referenced by transactions. The rest are stubs named from the purchase that referenced them, and are countable via the `unresolved_service` view
- **Anything older than the loaded history** — the daily run covers a recent window; older periods exist only if they were deliberately loaded

---

## 10. Portal sign-in

Applies once `0053` is applied. Sign-in is **closed**: a code goes only to an address already
in the database, and signing in never creates an account.

### 10a. A student says they get no code

Three different faults wear the same face, because the portal reports them identically on
purpose — a form that answers differently is an oracle for who has an account. Tell them
apart here, never in the UI.

Run as `service_role` / the SQL editor, with the address they gave you:

```sql
select i.id as identity_id, i.auth_user_id, s.id as student_id, s.first_name, s.last_name
from app.identity i
join app.student s on s.id = i.student_id
where lower(trim(s.email)) = lower(trim('THE ADDRESS'));
```

| Rows                       | What it means                        | What to do                                                                                      |
| -------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------- |
| **1**, `auth_user_id` null | Normal. They have never signed in    | The fault is delivery, not identity — check §4f, then the sending provider's log                |
| **1**, `auth_user_id` set  | They are already linked              | If it is not their account, this is 10c                                                         |
| **0**                      | We hold no student with that address | Ask which address the studio has for them. Do **not** add it to make the sign-in work — see 10b |
| **2 or more**              | Ambiguous, and refused on purpose    | 10b                                                                                             |

**Then check that Supabase Auth has an account at all.** This is the fault that
wore the delivery disguise for a whole day, 8 Oct 2026: `auth.users` was empty,
`shouldCreateUser: false` refused everyone, and the uniform 202 made it look like
unconfigured SMTP. Authentication → Users in the dashboard, or:

```sql
select id, email, email_confirmed_at, last_sign_in_at
from auth.users
where lower(email) = lower(trim('THE ADDRESS'));
```

|                                                            | What it means                                                          | What to do                                                                                                                                                                            |
| ---------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1 row**                                                  | Normal. The portal provisioned them on their first request for a code  | The fault is delivery — §4f, then the sending provider's log                                                                                                                          |
| **0 rows**, and the student query above returned exactly 1 | Provisioning did not happen                                            | Confirm `0054` is applied (`select app.identity_for_email('THE ADDRESS')` should return a uuid, not an error), then look for `[auth] provisioning refused` in the portal's server log |
| **0 rows**, and the student query returned 0 or 2+         | Correct. The roll refused the address before any account could be made | 10b                                                                                                                                                                                   |

An account here is **not** a sign-in: it is created with `email_confirm: true` and
no password, against a student row the studio already had, and it is reachable
only by a code mailed to that address.

### 10b. The address is shared, or missing

Measured 8 Oct 2026: **51 addresses sit on more than one student row** (123 rows; the worst
is shared by **16**), and **17 students have no address at all**. Together that is roughly
138 of 1,250 student identities who cannot sign in, and it is a data question rather than a
bug.

The fix is in WellnessLiving, not here. A shared address is usually a parent's, used for
several children; the studio gives each student their own, the sync carries it through, and
the sign-in starts working. **Do not edit `app.student.email` directly** — the sync owns it
for any student WL knows about and will put the old value back.

Never resolve ambiguity by picking. `link_signed_in_identity()` refuses two matches
deliberately: choosing would admit one human to another's data, and the mistake is invisible
afterwards because the dashboard would look perfectly normal.

### 10c. A sign-in resolves to no identity, or to the wrong one

The portal calls `app.link_signed_in_identity()` once, immediately after Supabase Auth
verifies the code. It raises rather than guessing. The errors, all `28000`:

| Error                          | Meaning                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `no_email_claim`               | The JWT carried no email. An auth provider other than email OTP, or a misconfigured template           |
| `no_single_identity_for_email` | Zero or several students hold that address — 10a, 10b                                                  |
| `identity_already_linked`      | Two first sign-ins raced, and this one lost. Harmless: the winner is linked. Ask them to sign in again |

To **unlink** a human — they were linked to the wrong identity, or an auth account is being
re-issued:

```sql
update app.identity set auth_user_id = null where id = 'THE IDENTITY ID';
```

Then delete the auth user in Authentication → Users, or the next sign-in re-links to the same
wrong row. Unlinking destroys nothing: every portal row hangs off `student_id`, not off the
auth user.

### 10d. Checking the whole thing still isolates

`supabase/checks/portal_auth_isolation.sql`. Read-only in effect — it writes inside a
transaction and rolls back. Run it after any change to a policy, and after any migration that
touches `app`. It names the exact policy to drop if you want to confirm it can still fail.

### Mapping a student's parent (task 042)

The sign-off form is emailed to the student's parent, not to `SIGNOFF_TO`. Who
that parent is cannot be synced: **WellnessLiving has no relationships API** (WL
Support, Nov 2026 — the Relationships section is UI-only and seven candidate
paths 404), so an admin records it once in the portal.

**Per student, about a minute:**

1. Open the admin page in the portal. Students with no parent mapped are listed
   first.
2. Click the student's WL profile link in their row.
3. Read the **Relationships** section — "Parent(s) of <name>".
4. Back in the portal, search that parent by name and save, choosing the
   relationship type WL shows.

**No email address is ever typed.** The mapping points at the parent's own WL
client record and the address is read from `person.email`, which every clients
sync refreshes. A parent who has no WL profile at all is the one case where an
address is typed, and then the studio owns keeping it right.

**Only Parent and Guardian receive the form** (studio decision, 2 Dec 2026).
Any other relationship is recorded and the lesson is **held**. Three of WL's ten
types — Child, Dependent and Care receiver — describe someone who depends on the
*student*, and are refused in both the database and the sync.

**A held lesson is not lost.** It shows in the month-end sheet as **Not sent**,
with "no parent mapped in the portal" in the Reason column, and no form link —
the link is deliberately not offered, because forwarding it by hand is the step
this replaced. Mapping the parent releases every held lesson on the next hourly
pass, with nothing to re-run. A reminder ladder already underway pauses and
**resumes where it stopped** rather than restarting.

**Granting admin.** `app.identity.is_admin` is set by hand; nothing in the sync
writes it. It is a capability, not a role, so an admin keeps their teacher role.
Only an admin can read the mapping table — proven by
`supabase/checks/student_parent_isolation.sql`, which a student, a teacher and
an anonymous session each fail to read a single row through.

### Adding a studio administrator

There is no screen for this, deliberately: an admin can read every SDC
student's parent's name and email address, and a page that grants the
capability would turn one compromised account into all of them. It is a SQL
statement, run against the database.

**Note the schema.** These tables are in `app`, not `public`.

**Case 1 — they are in WellnessLiving.** They already have an identity, made
by the sync. Find it, and check the address is unique:

```sql
select i.id, i.uid, i.is_admin,
       coalesce(t.email, s.email) as email,
       coalesce(t.first_name || ' ' || t.last_name,
                s.first_name || ' ' || s.last_name) as name
  from app.identity i
  left join app.teacher t on t.id = i.teacher_id
  left join app.student s on s.id = i.student_id
 where lower(trim(coalesce(t.email, s.email))) = lower(trim('their@address'));
```

It must return **exactly one** row. More than one and they can never sign in:
`identity_for_email()` refuses an ambiguous address and the form will not say
why. 51 addresses in this database sit on more than one student row, the worst
shared by 16. Then grant it **by that id**, not by matching the email again:

```sql
update app.identity set is_admin = true where id = '<the id above>';
```

**Case 2 — they are not in WellnessLiving, and should not have to be** (0077).
One statement, no WL profile and no waiting for a sync:

```sql
insert into app.identity (uid, is_admin, admin_email, admin_name)
values (null, true, 'new@admin.example', 'Their Name');
```

They sign in at `/login` with that address like anybody else, and land on
`/admin`. Do **not** give them an `app.teacher` row instead — it works, and it
records a bookkeeper as a teacher (see DATA-MODEL, 0077).

**To remove one:**

```sql
update app.identity set is_admin = false, admin_email = null where id = '<id>';
```

`admin_email` is cleared in the same statement because the check constraint
refuses an address left on a non-admin row — which is the point of it.

**To list them:**

```sql
select i.id, coalesce(t.email, s.email, i.admin_email) as email
  from app.identity i
  left join app.teacher t on t.id = i.teacher_id
  left join app.student s on s.id = i.student_id
 where i.is_admin;
```

### A function in `public` is granted to `anon` the moment it is created

Supabase's bootstrap sets default privileges on schema `public` that grant
EXECUTE to `anon` and `authenticated` on **every** function created there.
`revoke execute ... from public` does **not** remove that: PUBLIC and a
named role are different grants.

Schema `app` has no such default privileges — 0047 set them for
`service_role` only — so the problem appears in `public` and not in `app`,
which is exactly how it goes unnoticed.

**So every new `public` function must revoke `anon` by name**, and say so in
a trailing check. Measured 2 Dec 2026: `signoff_parent_recipient` was
callable with the public anon key and returned a parent’s email address for
any student uid. It is SECURITY DEFINER with no admin gate, because its only
intended caller is the sync holding the service-role key — so nothing else
stood in the way. Fixed in `0080`.

```sql
-- what anon can reach in public. Expect NOTHING from the signoff family.
select p.proname,
       has_function_privilege('anon', p.oid, 'execute') as anon_can_execute
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname like 'signoff%'
 order by p.proname;
```

### A total must not travel on a row that a filter can remove

Returning `count(*) over ()` beside each row and reading it off the first
one looks like it saves a query. It does, until the filter matches nothing:
then there is no first row, the total reads as absent, and whatever default
the caller supplies gets rendered as fact.

Measured 2 Dec 2026: the admin roster reported **0 SDC students** to someone
who had just removed their only parent link, because the "Linked" view was
empty. The number describing the studio was being carried by a row from one
page of one view of it.

**A count that describes more than the returned page belongs in its own
query** — an aggregate with no `GROUP BY`, which returns exactly one row
even over an empty input. Fixed in `0082`.

A default in the caller is not the fix. `?? 216` would be a guess about data
the query had already discarded.

### A row that leaves the view it was saved from

Linking a parent from "Needs attention" makes the student ready, so the next
render of that view correctly does not contain them. The row vanishes from
under the admin mid-confirmation, taking the open panel and the scroll
position with it — reported 2 Dec 2026, during a backfill of 216 students.

**The row is pinned in place until the admin closes it** (`withPinnedRow`).
The pinned row is the one the SAVE ENDPOINT returned, read back through
`signoff_admin_roster` with the uid as the search — not one assembled in the
browser.

That matters: deciding client-side that a saved mapping means `ready` copies
the definition of `state` out of SQL (0078, 0082) into TypeScript, where it
is wrong for the case it exists for. A parent whose WellnessLiving profile
carries no email is `unreachable`, not `ready`, and the two look identical
from the portal. The endpoint returning the row costs one extra read and
keeps the definition in one place.

A failed read-back is not a failed write: the endpoint still answers `ok`
with a null row, and the portal falls back to refreshing. Reporting a saved
mapping as a failure would have the admin record it twice.
