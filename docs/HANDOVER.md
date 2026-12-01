# Handover — pick the work up from here

Written **30 Nov 2026**, at the end of a long session, so the next session (or a
different account) can carry on without re-deriving any of it. Keep the date honest:
if you change the state below, change this file in the same commit, or delete it when
it has served its purpose.

For what the system IS, read [ARCHITECTURE.md](ARCHITECTURE.md) and
[STATUS.md](STATUS.md). This file is only **where the work stopped and what is next**.

---

## 1. The one thing to do next

**Task 041 — stage 1 WORKING since 30 Nov 2026; stage 2 WRITTEN on 1 Dec, not deployed.**

Stage 2 is on `features/HRRAFEBAV-175` with the signature narrowing
(`src/sync/wl-appointment-event.ts`; ARCHITECTURE has the flow, RUNBOOK the log lines).
**Next for stage 2:**

1. Put the sign-off and SMTP settings on the royalty Vercel project (RUNBOOK lists them).
   Without them every delivery logs `wl_webhook_not_acted` and nothing else happens.
2. Merge and deploy. Then mark ONE SDC appointment attended in WL and read the log:
   `wl_webhook_acted` with `result.result.kind: "sent"` and the email in `SIGNOFF_TO`'s
   inbox within a minute is the acceptance test. No delivery at all means WL does not
   fire on attendance, and stage 2 cannot help; record that in WL-API-NOTES.
3. Record what was measured in WL-API-NOTES and task 041, and tick its criteria.

The stage 1 notes below are from the same day.

Update, 1 Dec: real deliveries pass (`wl_webhook_received`, `business: "ours"`). WL signs
the **V1** way, not as its V2 guide says: base64 of the hex text of HMAC-SHA256, over the
body without `meta_data`, PHP-encoded (WL-API-NOTES has the measurement and the one risk
it leaves). Branch `features/HRRAFEBAV-175` narrows the check to that scheme plus the
guide's V2. Appointments fire (`client.appointment.schedule.updated`).

**Next:**

1. Merge and deploy `features/HRRAFEBAV-175`. For a day, watch the logs for any
   `wl_webhook_rejected` with `userAgentIsWl: true`: that would be the V1 rebuild risk.
2. Optional, removes that risk: ask WL to move the subscription to V2. No code change
   needed; `scheme` would then read `sha256/whole`.
3. **Stage 2** (act on a delivery). Read the task's "Traps for stage 2" first and agree
   the plan with the user before writing code.

The notes below are from earlier the same day, before deployment.
[`Tasks/backlog/041-wellnessliving-webhook/`](../Tasks/backlog/041-wellnessliving-webhook/)
has the full plan and progress. Updated 30 Nov 2026 (later the same day):

- This service: `api/wellnessliving-webhook.ts` + `src/http/wl-webhook.ts`, committed
  on `features/HRRAFEBAV-174`, not pushed.
- Portal: the relay in `proxy.ts` + `app/lib/wl-webhook-relay.ts`, committed on its
  own `features/HRRAFEBAV-174` (branched from the portal's `origin/dev`), not pushed.
  Proved locally with `next dev` against an echo server: identical body bytes,
  WL's headers intact (`X-Business_Id` included), no cookies forwarded, 202/401
  passed back, 504 after 4 s, a visitor's `GET /` unchanged. The portal has no test
  framework, so that run is its only verification.
- **Next:** the user sets `WL_WEBHOOK_KEY` (this Vercel project) and
  `WL_WEBHOOK_RELAY_URL` (the portal's Vercel project) — RUNBOOK "WellnessLiving
  webhook"; push, PR and deploy both; then mark one appointment and one class
  attended and read `wl_webhook_received` in Vercel's log.

WellnessLiving has activated a **V2 webhook subscription** and sent the
`webhook_key`. Their own validation guide is saved at
`Tasks/backlog/041-wellnessliving-webhook/resources/Validating-Webhooks-V2.md`.

Decided with the user (30 Nov):

- The URL registered with WellnessLiving, `https://www.spindjevents.com/`, is **our
  own student portal** (`D:\spin-dj-pathways`). **It is NOT changing.**
- The portal catches `POST /` from `User-Agent: Wellnessliving.Webhook` and relays
  the **raw bytes and headers, unchanged**, to this service, which holds the key and
  does the work. It must **return this service's status code**, so failures retry.
- This service's address:
  `https://royalty-reporting-psi.vercel.app/api/wellnessliving-webhook`.
- The portal is **Next 16.3.5 and already has `proxy.ts`** (not `middleware.ts`);
  the relay goes at the top of it.
- Build in two stages. **Stage 1 listens and logs only** - no database writes.

**The question that decides whether stage 2 is worth building:** does a `Schedule`
event fire for **appointments**? 4,412 of 4,423 sessions at this studio are
appointments. Stage 1 answers it: mark one appointment and one class attended and
read the log. Also open: whether automatic statuses fire, which ids the body
carries, and the exact `X-Topic`.

**Before stage 2, read "Traps for stage 2" in task.md.** In short:
`processLessonSignoff` does not check class, SDC membership or start date;
`k_visit` uniqueness does not prevent two emails (needs the job lock); and
`/v1/visit/status` returns no `k_period`.

Today a POST to `/` answers **405** (measured 30 Nov), so WellnessLiving treats
events as failed and retries them for up to 3 days; older ones are gone, and the
hourly sync covers those lessons.

---

## 2. Where the code is

Checked 30 Nov 2026:

- `main` and `dev` carry everything through **PR #49**, task 040 included.
- These handover and task 041 files are committed on `features/HRRAFEBAV-174`, with
  `origin/dev` merged in (30 Nov). Check `git log` for whether it has been pushed
  and merged since.

**Live on `main`:** lesson sign-off email, signature detection and Drive filing; the
Jotform webhook (task 039, measured 26 Nov: filed 2 seconds after signing); all
seven price-sheet class families; sign-off email in the same run as the attendance;
and the monthly report Google Sheet (task 040).

**Not yet verified:** task 040 has **never been seen running against Google**. After
the next sync, check that "Lesson sign-offs" exists in the root Drive folder and
that `lesson_signoff_report` is `ok` in the log.

---

## 3. Waiting on the user - nothing below is a code problem

1. **Google Sheets API** must be enabled in the same Google Cloud project as the
   Drive API. The GitHub secret `GOOGLE_SHEETS_API_HOST` is already set. Without
   the API, the run is marked failed with a `Sheets error 403` and the month-end
   email still goes out with the full list.
2. **Vercel environment variables.** The webhook routes run on Vercel, so Vercel
   needs the sign-off settings too. `JOTFORM_WEBHOOK_KEY` is there; check the rest.
3. **WellnessLiving**: the open questions above, appointments first.
4. **The WellnessLiving webhook key** is held by the user and is in no file. It
   goes into this project's Vercel environment as `WL_WEBHOOK_KEY` (Production, no
   trailing newline, then redeploy). Not needed as a GitHub secret: only Vercel runs
   the route. Never in the repo, a log line or a chat. The portal's Vercel project
   needs `WL_WEBHOOK_RELAY_URL` (not a secret).

---

## 4. This machine — read before running anything

- **The `C:` drive is FULL (0 GB free).** This is why `npm run verify` dies with
  `FATAL ERROR: Zone Allocation failed - process out of memory` during ESLint, and
  why Excel automation failed. The user has NOT given permission to clear anything,
  and [memory] says not to touch their caches without asking.
- **Workaround that works**, used for every check in this session:

  ```bash
  export TMP='D:\claude-tmp' TEMP='D:\claude-tmp' TMPDIR='D:\claude-tmp'
  npx prettier --check "src/**/*.ts" "api/**/*.ts" "tests/**/*.ts"
  npx eslint src api      # lint in two halves; one run over everything still dies
  npx eslint tests
  npx tsc --noEmit -p .
  npx vitest run
  ```

  All green on 30 Nov: **1,088 tests, 86 files**.

- **No Python** is installed (the `python` on PATH is the Microsoft Store stub).
- **Excel COM automation is unreliable here** — it fails after a handful of property
  writes, almost certainly the same memory pressure.
- **npm 11 is installed, but the project targets Node 22 / npm 10.** A lockfile
  written by npm 11 made `npm ci` fail in CI and on Vercel once already (fixed in
  `6d946c6`). Install packages with `npx npm@10 install …`.

---

## 5. House rules that are easy to miss

- **No `Co-Authored-By` trailer** on commits. The user has asked for this repeatedly.
- **Update the doc in the SAME commit as the change** — see CLAUDE.md. Every file
  under `src/` and `api/` must appear in ARCHITECTURE.md; a test enforces it.
- **Mutation-test every new guarantee**: break it deliberately, watch the suite go
  red, restore. This session added 29 + 3 such checks for task 040.
- **Explain the plan and wait for a go-ahead before writing code** (CLAUDE.md).
- Anything bigger than a small fix goes through the task system in `Tasks/` first.

---

## 6. Loose ends worth knowing

- **The sample workbook is gone.** A `Lesson-sign-offs-SAMPLE.xlsx` was generated to
  show the client what the monthly report sheet will look like, and delivered to
  them. It was dropped when the last commit was remade, and is no longer on disk; the
  script that generated it was in a temporary folder and is gone with the session. If
  the client needs it again it has to be written again (the layout is fully described
  in `src/sync/lesson-signoff-sheet.ts` and task 040).
- **Client-facing documents** were produced as Claude Artifacts (the sign-off
  explainer and the class list), not files in this repo. The user has the links.
- **Two repositories are in play**: this service, and the portal at
  `D:\spin-dj-pathways` (`github.com/TravelCatAlex/spin-dj-pathways`, deployed at
  `www.spindjevents.com`). Task 041 stage 1 touches both, so the portal part needs
  its own commit and PR there.
