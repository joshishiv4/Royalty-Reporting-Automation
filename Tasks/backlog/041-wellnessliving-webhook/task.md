---
id: 041
title: WellnessLiving webhook — a sign-off form the moment attendance is marked
status: backlog
priority: medium
depends_on: [038]
created: 2026-11-30
---

# WellnessLiving webhook — a sign-off form the moment attendance is marked

## Goal

A sign-off form reaches `SIGNOFF_TO` **seconds** after a teacher marks a lesson
attended in WellnessLiving, instead of waiting for the hourly sync (today: up to an
hour, and longer when runs back up — on 26 Nov 2026 they started at 03:49, 10:21
and 17:23).

The hourly sync stays the backstop, so a missed or unverifiable delivery costs
freshness, never a sign-off.

## What WellnessLiving has already given us

A **V2 webhook subscription** is activated and the **`webhook_key` has been
received** (30 Nov 2026), with their "Validating Webhooks (V2)" document:

| Fact | Detail |
|---|---|
| Signature | `base64( HMAC-SHA256( key = webhook_key, message = RAW request body ) )` |
| Header | `X-Signature-256` |
| Signed over | the **entire** JSON body, `meta_data` block included (V2; V1 excluded it) |
| Other headers | `X-Topic` (e.g. `client.create`), `X-Business_Id`, `X-Generated_At`, `X-Sent_At`, `User-Agent: Wellnessliving.Webhook` |
| Timeout | **5 seconds** — acknowledge, then process asynchronously |
| Retries | `429` retries after a short delay; other non-2xx retried with backoff **for up to 3 days** |
| Not signed | `X-Sent_At`, which changes on every retry |

From WL Support earlier (WL-API-NOTES, Nov 2026): the **`Schedule`** group fires on
a client visit status change, check-in included, and **payloads carry ids only**.

## The registered URL is our OWN portal, not a stranger's website

The URL given to WellnessLiving is `https://www.spindjevents.com/`. Measured
30 Nov 2026: it answers `Server: Vercel` with Next.js headers, redirects `/` to
`/login`, and its title is "Spin DJ Pathways" - it is the **student portal**, the
`spin-dj-pathways` Next.js app (task 028's portal), which we control.

**The user chose (30 Nov 2026): the URL stays exactly as it is.** The portal takes
the POST and relays it to this service.

| | |
|---|---|
| Royalty service (receives the relay) | `https://royalty-reporting-psi.vercel.app/api/wellnessliving-webhook` |
| Portal repo | `D:\spin-dj-pathways` (`github.com/TravelCatAlex/spin-dj-pathways`) |

**A POST to `/` today answers 405** (measured 30 Nov 2026, empty body, ordinary
User-Agent). That is non-2xx, so by WellnessLiving's own rules the events are
**retried for up to 3 days, not lost**. Deliveries older than that are gone; the
hourly sync collects those lessons anyway.

### The portal side, as the repo really is

- **Next 16.3.5. It uses `proxy.ts`, NOT `middleware.ts`** (Next renamed it), and a
  `proxy.ts` already exists: session refresh and the `/student` guard. Its matcher
  already covers `/`. The relay is a small branch at the **top** of that function,
  before any Supabase session work: `method === 'POST'`, `pathname === '/'` and
  `User-Agent` equal to `Wellnessliving.Webhook`.
- The target URL comes from a portal environment variable, never written in source.
- The relay passes the **raw bytes and WL's headers** unchanged and **returns the
  royalty service's status code**. A relay that always answers 200 turns every
  failure into a silent loss, because WL stops retrying.
- `NextResponse.rewrite` to the external URL may do all of this by itself. Not
  tested: prove the body and `X-Signature-256` arrive intact before relying on it.
- Read the portal's `CLAUDE.md` / `AGENTS.md` first. It was on branch
  `features/HRRAFEBAV-162` when checked: branch from its default, not from that.

## Build it in two stages

The receiver is also the only instrument that can answer the open questions below:
WL Support has not confirmed whether appointments fire, and only a real delivery
shows what the body carries. So:

**Stage 1 - listen.** The portal relay, this service's route, the signature check
and a redacted log line of what arrived (topic, which ids, `meta_data.version`).
Nothing is written to the database. Then mark one SDC appointment attended and one
class attended, and read the log. That settles all four open questions and proves
the signature check against a real signature.

**Stage 2 - act.** Only if stage 1 shows the events we need: the visit lookup, the
attendance/session write and the sign-off send.

Splitting this way means no matching logic is written against a guessed payload,
and nothing touches the database until we have seen what really arrives.

## Scope

- **One new Vercel route, `api/wellnessliving-webhook.ts`** (plus the
  thin relay in the portal repo, `D:\spin-dj-pathways`). A Web-standard
  `POST(request: Request)` handler, as `api/jotform-webhook.ts` is, because that is
  the only shape on Vercel that can read the **raw body**; a parsed body
  re-serialised would break the signature (the document's first listed pitfall).
  - Read `await request.text()` ONCE, verify, and only then `JSON.parse` it.
  - Verify `base64(HMAC-SHA256(rawBody, WL_WEBHOOK_KEY))` against `X-Signature-256`
    with the constant-time compare already in `src/http/bearer.ts`
    (`secretMatches`). No match → 401, nothing processed.
  - Answer **200 at once**, then do the work under Vercel's `waitUntil`, as the
    Jotform route does, because of the 5-second timeout.
- **New setting `WL_WEBHOOK_KEY`** (a credential: config, `.env.example`, Vercel
  env, `credentialValues()` so it is redacted from logs, RUNBOOK rotation). Unset =
  the route refuses everything, as an unset key does on the Jotform route.
- **Act on a `Schedule` event** (stage 2): take the visit id from the payload, call
  `GET /v1/visit/status?k_visit=…` (in the v1 index, **not called by this project
  yet**), bring the stored `attendance` row up to date, and only then send - with
  the three rules below. See "Traps for stage 2".
- **Ignore every other topic** with a 200, so WellnessLiving does not retry for
  three days over an event we do not want.
- Tests with mutation checks; docs in the same commit: ARCHITECTURE (route and
  module tables, the sync flow), RUNBOOK (setup, `WL_WEBHOOK_KEY` rotation),
  WL-API-NOTES (what the webhook actually sends, as measured), STATUS.

## Traps for stage 2 (read before writing any of it)

1. **`processLessonSignoff` does NOT decide eligibility. Do not call it alone.** It
   checks only that the row is not already sent, the visit is attended, and the FI.
   It does **not** check the sign-off class (`SIGNOFF_CLASSES`), SDC Clients
   membership, or `SIGNOFF_START_DATE` - those live in `lessonSignoffCandidates`
   (`src/sync/lesson-signoff.ts`). Called directly, it would email a form for a
   non-SDC student, an excluded class or an old lesson. The webhook must apply the
   same three rules first: extract them into one per-visit check that both paths
   use, so they cannot drift apart.
2. **The unique `k_visit` does not stop a double email.** It stops a second row. Two
   runs (webhook and hourly pass, or two deliveries) can both see `pending` and
   both send. Take the `lesson_signoff_sync` job lock around the send, as the
   Jotform webhook takes the filing lock (`src/sync/lesson-signoff-webhook.ts`).
3. **`/v1/visit/status` returns no `k_period`.** It gives `id_visit`, `dtl_date`,
   `dt_date`, `text_title`, `text_staff`, `i_duration`, `uid`, `k_service`,
   `k_staff`, `k_location` (WL-API-NOTES), while `session` and `attendance` are keyed
   on `(k_period, dt_start_utc)`. Likely way round, **unverified**: the visit is
   already stored from when it was booked, so look the `attendance` row up by
   `k_visit` and update it. A visit not stored yet (booked and attended between two
   syncs) is left to the hourly sync unless a probe finds a way to get its period.

## Out of scope

- Replacing the hourly sync. It stays exactly as it is.
- Other topics (Client, Purchase, Service, Staff, Location, Business, Asset).
- Back-filling events missed while the URL pointed elsewhere; the hourly sync
  collects those anyway.

## Open questions — settle before building the matching

1. **Do `Schedule` events cover APPOINTMENTS?** Unconfirmed with WL Support, and it
   decides whether this is worth building: **4,412 of 4,423 sessions here are
   appointments**, and staff book most of them in the back office. If classes only,
   the webhook fires for almost nothing at this studio.
2. **Does a status the system sets automatically fire at all**, or only one a person
   changes? (WL-API-NOTES records this as unconfirmed.)
3. **What is in the body?** "Ids only" is all we have. Which id — `k_visit`,
   `uid`, `k_class_period`? The first captured delivery answers this, and
   `meta_data.version` confirms V2.
4. **What is the exact `X-Topic`** for a visit status change? The document's only
   example is `client.create`.

## Acceptance criteria

- [ ] A request with a valid `X-Signature-256` is accepted; one with a wrong or
      missing signature gets 401 and changes nothing.
- [ ] The signature is verified against the **raw** body: a test proves a body that
      is parsed and re-serialised (key order or `\/` escaping changed) still
      verifies, because the raw bytes are what is checked.
- [ ] The route answers within the 5-second limit regardless of how long the work
      takes.
- [ ] A `Schedule` event for an attended SDC lesson in a sign-off class produces the
      sign-off email within a minute, without a sync run.
- [ ] An event for anything else is acknowledged 200 and does nothing.
- [ ] The same event delivered twice, and a delivery that overlaps the hourly pass,
      produce ONE email (job lock) and one `lesson_signoff` row.
- [ ] A non-SDC student, an excluded class and a lesson before the start date each
      produce NO email through the webhook, with a test for each.
- [ ] The portal relay returns the royalty service's status code, and a visitor's
      GET of `/` behaves exactly as before.
- [ ] `WL_WEBHOOK_KEY` never appears in a log line.
- [ ] `npm run verify` green; each new guarantee mutation-checked.
- [ ] Measured end to end against the live test business, and what the webhook
      really sends recorded in WL-API-NOTES.

## Constraints & notes

- **The key is a credential.** It goes in Vercel's environment and the GitHub
  secrets, never in the repo, never in a log line, never in chat.
- The key itself is held by the user (from WellnessLiving); it is in no file here.
- An event for another business (`X-Business_Id` not ours) is acknowledged and
  ignored.
- Vercel must carry the sign-off settings too (`SIGNOFF_*`, `JOTFORM_*`,
  `GOOGLE_*`), as task 039 needed: the webhook runs there, not in GitHub Actions.
- The retry window is **3 days**, far kinder than Jotform's (which does not retry at
  all), so a deploy or an outage does not lose events — as long as we answer
  non-2xx while broken rather than a misleading 200.

## Resources

- `resources/Validating-Webhooks-V2.md` — WellnessLiving's own validation guide, as
  they sent it (30 Nov 2026).
