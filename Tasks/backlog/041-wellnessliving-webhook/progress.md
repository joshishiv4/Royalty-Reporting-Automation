# Progress: WellnessLiving webhook — a sign-off form the moment attendance is marked

## Checklist

- [x] 1. How the event gets in: **A** - the portal catches `POST /` and relays here; the URL WellnessLiving holds does not change (user's choice, 30 Nov 2026).
- [ ] 1b. STAGE 1, listen: portal middleware + relay route in `D:\spin-dj-pathways` (its own repo, its own PR), forwarding the raw bytes and headers unchanged.
- [ ] 2. STAGE 1: mark one SDC **appointment** and one **class** attended, read the log, and record in WL-API-NOTES what really arrives - topic, ids, whether appointments fire at all.
- [ ] 3. `api/wellnessliving-webhook.ts`: raw body, HMAC-SHA256 signature check, 200 at once + `waitUntil`, plus route tests.
- [ ] 4. `WL_WEBHOOK_KEY` through config, `.env.example`, `credentialValues()`, Vercel env, GitHub secret.
- [ ] 5. `GET /v1/visit/status` on the WL client + tests.
- [ ] 6. STAGE 2 per-event path: eligibility check shared with the hourly pass → job lock → `processLessonSignoff`, + tests (see "Traps for stage 2" in task.md).
- [ ] 7. Docs: ARCHITECTURE, RUNBOOK, WL-API-NOTES, STATUS.
- [ ] 8. `npm run verify` green; mutation-check each guarantee.
- [ ] 9. End to end against the live test business: mark a lesson attended, time the email.

## Last step

Task written, and the way in decided: option A, the URL stays as it is. Nothing
built yet - waiting on the go-ahead for stage 1 (listen).

## Blockers

None for stage 1. Stage 2 waits on stage 1's answer: do `Schedule` events fire for
**appointments**? 4,412 of 4,423 sessions here are appointments.

## Log

### 2026-11-30

- The user asked how to test the webhook key WellnessLiving sent, and supplied
  WL's "Validating Webhooks (V2)" document and the URL given to WL.
- Found: there is **no** WellnessLiving receiver in this service. The only webhook
  route is `api/jotform-webhook.ts` (task 039), which would answer WL 401 (its
  `?key=` check) or 400 (no `submissionID`).
- Found: the URL registered with WL, `https://www.spindjevents.com/`, is the
  **student portal we control** - measured 30 Nov 2026: `Server: Vercel`, Next.js
  headers, `/` redirects to `/login`, title "Spin DJ Pathways", matching the
  `spin-dj-pathways` repo. So the URL need not change at all; the portal can take
  the POST and relay the raw bytes here (option A, below; the other options
  were dropped once it was chosen).
- Note for whichever option: today a POST to `/` gets the portal's redirect or
  page, and any 2xx tells WellnessLiving the event was delivered, so nothing is
  retried - events are being lost silently right now.
- Read from WL's document: V2 signs the **raw body including `meta_data`** with
  HMAC-SHA256, base64, in `X-Signature-256`; 5-second timeout; non-2xx retried with
  backoff for up to 3 days; `X-Topic` names the event.
- Decided with the user: option A. The portal keeps the URL and relays; this
  service holds the key and does the work. Build in two stages - listen first,
  because the receiver is the only way to learn whether appointments fire and what
  the body carries, and no matching should be written against a guessed payload.
- Confirmed we can reuse what task 039 built: the Web-standard `POST(request)`
  handler is the shape that can read the raw body (`request.text()`), and
  `secretMatches` in `src/http/bearer.ts` is already a constant-time compare, which
  the document requires. `GET /v1/visit/status` is in the v1 index and not yet
  called by this project.
- Task written; waiting on the user for step 1 before any code.
- Checked the task against the code and the portal, and corrected it:
  `processLessonSignoff` has no class / SDC group / start-date check; `k_visit`
  uniqueness does not prevent two emails; `/v1/visit/status` has no `k_period`;
  the portal is Next 16.3.5 with an existing `proxy.ts`, not middleware.
- **Correction:** the earlier note "events are being lost silently" was wrong and
  untested. A POST to `/` answered **405**, so WL retries for up to 3 days.

