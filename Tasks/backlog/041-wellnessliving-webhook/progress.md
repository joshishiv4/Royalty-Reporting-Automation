# Progress: WellnessLiving webhook — a sign-off form the moment attendance is marked

## Checklist

- [x] 1. How the event gets in: **A** - the portal catches `POST /` and relays here; the URL WellnessLiving holds does not change (user's choice, 30 Nov 2026).
- [x] 1b. STAGE 1, listen: portal `proxy.ts` relay (no separate route needed) in `D:\spin-dj-pathways` (its own repo, its own PR), forwarding the raw bytes and headers unchanged.
- [ ] 2. STAGE 1: mark one SDC **appointment** and one **class** attended, read the log, and record in WL-API-NOTES what really arrives - topic, ids, whether appointments fire at all.
- [x] 3. `api/wellnessliving-webhook.ts`: raw body, HMAC-SHA256 signature check, 200 at once + `waitUntil`, plus route tests.
- [ ] 4. `WL_WEBHOOK_KEY`: read from the environment in the route (as `JOTFORM_WEBHOOK_KEY` is) and redacted there; `.env.example` and RUNBOOK done. **Still to do: set it on Vercel (user).** Not needed as a GitHub secret - only Vercel runs the route.
- [ ] 5. `GET /v1/visit/status` on the WL client + tests.
- [ ] 6. STAGE 2 per-event path: eligibility check shared with the hourly pass → job lock → `processLessonSignoff`, + tests (see "Traps for stage 2" in task.md).
- [ ] 7. Docs: ARCHITECTURE, RUNBOOK, WL-API-NOTES, STATUS.
- [ ] 8. `npm run verify` green; mutation-check each guarantee.
- [ ] 9. End to end against the live test business: mark a lesson attended, time the email.

## Last step

**30 Nov evening:** live in production (royalty #51/#52, portal #26/#27). Hand-signed
test through the portal: 200, logged. About 30 real deliveries 17:44–17:51 IST: all
401, cause unseen. `features/HRRAFEBAV-174-V2` adds a `wl_webhook_rejected` line with a
diagnosis. Next: deploy it, read the next refusal's `wouldMatch`.

Earlier:

Stage 1 (listen) built in both repos, not deployed: this service's route on
`features/HRRAFEBAV-174`, the portal relay on its own branch. Next: set
`WL_WEBHOOK_KEY` (this Vercel project) and `WL_WEBHOOK_RELAY_URL` (the portal's),
merge and deploy both, then mark one SDC appointment and one class attended and read
`wl_webhook_received` in Vercel's log.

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
- Go-ahead for stage 1. Handover and task files committed; `origin/dev` merged
  in (index kept to one row each for 040 and 041).
- Built `api/wellnessliving-webhook.ts` + `src/http/wl-webhook.ts`. The key is read
  from `process.env.WL_WEBHOOK_KEY` in the route, as the Jotform key is, not through
  config: stage 1 must log even when config cannot be read, and config is used only
  to say ours/other business and to redact. The body is HMAC'd as BYTES
  (`arrayBuffer`), not `text()`, so no decoding sits between WL's bytes and the check.
  The key is trimmed (WL's "trailing newline" pitfall). The business id is logged as
  ours/other/unknown only, and `k_business` is dropped from the ids.
- 16 tests; 10 mutations each turned the suite red (listed in STATUS). Docs:
  ARCHITECTURE, RUNBOOK (setup + 4j rotation), WL-API-NOTES (the V2 document's facts,
  marked not measured), STATUS, `.env.example`.
- Portal (`D:\spin-dj-pathways`, branch `features/HRRAFEBAV-174` from its
  `origin/dev`; its PRs go feature → dev → main): `app/lib/wl-webhook-relay.ts`, called
  first in `proxy.ts`. An explicit `fetch` with the body as an ArrayBuffer, not
  `NextResponse.rewrite` (untested with the signature). User-Agent matched as a
  case-insensitive prefix, so a version suffix would not stop the relay; the
  signature downstream is the real check. Forwards only WL's seven headers. Unset
  `WL_WEBHOOK_RELAY_URL` → 503; no answer in 4 s → 504; unreachable → 502.
- Measured locally (`next dev` + an echo server standing in for this service): the
  body arrived byte-identical (same SHA-256, with `\/`, `\u00e9`, raw UTF-8 and a
  trailing newline in it); all seven headers arrived, `X-Business_Id` included; the
  cookie did not; downstream 202 and 401 came back as 202 and 401; a 6 s upstream gave
  504 in 4.16 s; a visitor's `GET /` still answered 307 → `/login`; a POST to `/`
  with another User-Agent and the WL User-Agent on `/login` both took the old path.
  The portal has no test framework, so this run is its verification.
- Deployed to production (both `main`). Probed: unsigned POST to the route 401, the
  same through the portal 401 (relay works, `WL_WEBHOOK_RELAY_URL` set), `GET /` 307 →
  `/login`. The user's hand-signed test at 17:52 IST: 200 and `wl_webhook_received`
  (`manual.test`), wrong signature 401. So the key on Vercel is right.
- Found in the portal log: ~30 relayed deliveries 17:44–17:51 IST, every one 401. Not
  ours. Most likely WL's retries of the days answered 405. The route did not log a
  refusal, so "key not in effect yet" could not be told from "WL signs differently".
- Added `diagnoseWlRejection` + `wl_webhook_rejected` (branch
  `features/HRRAFEBAV-174-V2`): reason (no-key / no-signature / mismatch), the
  signature header's length and character class, and whether V1 (no `meta_data`),
  V1 PHP-encoded (`\/`, `\uXXXX`), hex, base64- or hex-decoded key, or a trimmed body
  would have matched. Booleans only. Still 401. 8 new tests; 11 mutations caught.
  Dropped a redaction of the presented signature: nothing writes it, so no test could
  prove it mattered.

- Deployed the diagnosis (#53 → dev, #54 → main). 18:39–18:43 IST: nine real WL
  retries refused, `client.appointment.schedule.updated`, `business: "ours"`,
  `meta_data.version "1"`, every `wouldMatch` false, signature **88** base64 chars
  (the guide's scheme makes 44). WL's guide is wrong about what WL sends.
- Added `wlSignatureScheme`: the documented scheme, then base64 of the hex text of
  HMAC-SHA256 and HMAC-SHA512, each over the whole body and the V1 bodies. Accepted
  deliveries log `scheme`; refusals log `signature.decoded` (byte length, is it hex
  text) - decided without the key. 12 new tests; 8 mutations caught. Next: deploy,
  read the first `scheme`, narrow the check to it.
- 30 Nov 13:49 UTC, after #55/#56 deployed: real deliveries ACCEPTED,
  `scheme: "sha256-hex-text/without-meta-php"`, `business: "ours"`, topic
  `client.appointment.schedule.updated`. So the subscription is V1: base64 of the hex
  text of HMAC-SHA256 over the body without `meta_data`, PHP-encoded. Appointments
  fire - the open question for stage 2 is answered yes.
- 1 Dec (`features/HRRAFEBAV-175`): narrowed `wlSignatureScheme` to that scheme plus
  the guide's V2 (kept so a V2 switch needs no code); the five other candidates
  removed, each now pinned as refused. Known gap pinned by a test: a float PHP writes
  as `1.0` cannot be rebuilt, so such a delivery is refused; V2 removes the gap.
  9 mutations caught. **Stage 1 done once deployed. Next: stage 2.**
- 1 Dec, STAGE 2 written (`features/HRRAFEBAV-175`, approved plan): new
  `src/sync/wl-appointment-event.ts`. A `client.appointment.schedule.updated`
  delivery for our business: attendance found by `k_period = k_appointment` + `uid`
  (deliveries carry no `k_visit`; for an appointment the period key IS the
  appointment key, which settles trap 3 without `/v1/visit/status`); the visit
  re-read by `/v1/schedule/page/element` and written by `writeClientSession`, the
  hourly writer, because the body can be days stale (the first deliveries were
  generated 27 Nov, received 30 Nov); attended + `isSignoffCandidate` →
  `processLessonSignoff` under the `lesson_signoff_sync` job lock (60 s lease).
- Trap 1: eligibility extracted in `lesson-signoff.ts` (`sessionQualifies`,
  `eligibleGroupKey`), used by both `lessonSignoffCandidates` and the new
  per-visit `isSignoffCandidate`. Trap 2: the job lock. Trap 3: see above.
- Tests: 13 in `tests/wl-appointment-event.test.ts` (in-memory database, the real
  code path end to end) + 5 route tests. 14 deliberate breakages caught.
- NOT yet measured: whether marking an appointment attended fires a delivery. The
  live acceptance test (RUNBOOK) answers it. Needs the sign-off + SMTP settings on
  Vercel first.
- 1 Dec, LIVE END TO END (#57/#58): an SDC appointment marked attended in WL fired a
  delivery within the minute, the webhook sent the sign-off, it was signed and filed to
  Drive. Open question 2 answered: attendance changes DO fire. Bookings fire the same
  topic (re-read as Booked → `not-attended`).
- 1 Dec (`features/HRRAFEBAV-176`): a lesson WL un-attends after its form went out.
  Nothing undone; reminders stop (`not-attended`, count kept); sheet and month-end email
  flag it ("Not attended", not counted as unsigned). Shared check `noLongerAttended`
  (flags only when a row exists and none is attended). 8 tests; 11 mutations caught.
- 21 Dec (`features/HRRAFEBAV-197`): an appointment not stored yet is looked up in WL
  (`findVisitInWl`) instead of being left to the sync. Trap 3's "unless a probe finds a
  way to get its period" is answered: `page/list` by `uid`, then `page/element`. 11 new
  processing tests and 1 for the body's time; not deployed. Open: how soon WL's list shows a new visit.
