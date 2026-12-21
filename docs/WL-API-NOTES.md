# WellnessLiving and GoHighLevel API notes

Everything here was measured against the live UAT host on **19 Aug 2026**, not read
from documentation. Where the docs and the API disagree, the API is recorded and the
disagreement is called out.

Keep this updated when something new is discovered — several of these cost hours to
find and none of them are written down anywhere else.

## WellnessLiving

### Auth

Two different hosts. This trips people up.

|                | Host           | Used for             |
| -------------- | -------------- | -------------------- |
| `WL_AUTH_HOST` | `access.api.…` | `/oauth2/token` only |
| `WL_API_HOST`  | `api.…`        | every data endpoint  |

`client_credentials`, form-encoded. Tokens last an hour; the client refreshes at 55
minutes. No `id_region` or `k_business` on the token call — business scoping is
meaningless before there is a token.

### Success is in the body, not the status code

**This is the single most important thing about this API.** WL answers HTTP 200 for
errors:

```json
{
  "status": "id-empty",
  "a_error": [
    { "sid": "id-empty", "s_message": "No ID is specified.", "s_field": "k_purchase_item" }
  ]
}
```

`status === "ok"` is the only success. Anything else is a failure carried on a 200.
Trusting the status code writes empty rows and reports success.

`a_error[].sid` classifies it. Bad-parameter errors never succeed and should not
burn retries.

### Dates need a time component

```
dt_date=2026-08-19             ->  dt-date-invalid
dt_date=2026-08-19 00:00:00    ->  ok
```

A silent trap: the short form looks reasonable and fails with a message that does
not say why.

### `dt_` is UTC, `dtl_` is local

Confirmed on one purchase — `dt_add` `"2023-07-03 17:12:31"` against
`dtl_purchase` `"2023-07-03 13:12:31"`, exactly four hours apart.

**But `text_timezone` is `"ET"`** — an abbreviation, not an IANA name. It does not
say whether EST or EDT applied, so a local time cannot be reconstructed from the UTC
value alone. Store `dtl_` where local wall time matters.

### List endpoints return KEYED OBJECTS, not arrays

```json
"a_staff": { "343509": { … }, "344486": { … } }
```

The object key is the record key. Iterate with `Object.values()`; `.length` is
`undefined` and `.map` does not exist.

### `k_log` — WL's trace id — is mostly absent

| Endpoint                    | `k_log`                      |
| --------------------------- | ---------------------------- |
| `/v1/business`              | absent                       |
| `/v1/location/list`         | absent                       |
| `/v1/staff/list`            | absent                       |
| `/v1/user`                  | absent                       |
| `/v1/profile/purchase/list` | absent                       |
| `/v1/lead/info`             | **present** — `"[31.77ldu]"` |
| a real error envelope       | `"0"` — a placeholder        |

WL's own Postman collection documents it on four endpoints with values like
`"[42.wiyy6]"`, so it is not switched off account-wide; it is per endpoint.

`"0"` is filtered out. Storing it is worse than storing nothing — it sends support
hunting a log entry that never existed. On errors it hides at
`a_error[0].a_message_source["[k_log]"]`, brackets included.

Because none of this can be relied on, the service generates its own trace id.

### Rate limits are undocumented and were never hit

Nothing in the Postman collection mentions a rate limit, throttling, 429 or quota.
Over 100 unthrottled probe calls in one session never triggered one.

The 5 req/s cap this project used to impose was **ours**, not WL's, and has been
removed. The backoff and requeue machinery remains for when WL does push back.

**Ask WL** what the real limits are before assuming a number.

### Working endpoints

| Data                     | Endpoint                                | Required params             |
| ------------------------ | --------------------------------------- | --------------------------- |
| Business                 | `/v1/business`                          | —                           |
| Locations                | `/v1/location/list`                     | —                           |
| Staff                    | `/v1/staff/list`                        | —                           |
| Client detail            | `/v1/user`                              | `uid`                       |
| Client search            | `/v1/login/search/staff-app/list`       | `text_search`               |
| Client types             | `/v1/login/type`                        | —                           |
| Purchases                | `/v1/profile/purchase/list`             | `uid`                       |
| **Money**                | `/v1/purchase/receipt`                  | `uid`, `k_purchase`         |
| Class definitions        | `/v1/classes/list`                      | `k_location`                |
| **Session + who taught** | `/v1/schedule/class/view`               | `k_class_period`, `dt_date` |
| Client visits            | `/v1/schedule/page/list`                | `uid`                       |
| Calendar days            | `/v1/schedule/class/list`               | `k_location`, `dt_date`     |
| Promotions               | `/v1/classes/promotion`                 | `k_location`                |
| Shop categories          | `/v1/shop/category`                     | —                           |
| Service catalogue        | `/v1/appointment/book/service/list`     | `k_location`                |
| Service categories       | `/v1/appointment/book/service/category` | `k_location`                |
| Lead form definition     | `/v1/lead/info`                         | —                           |

All GET unless noted. `id_region` and `k_business` are added by the client.

### Endpoints that do not work

| Endpoint                                                                     | Result                | Meaning                                                                                                 |
| ---------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------- |
| `/v1/collector/debt/list`                                                    | `subscription-access` | not on this plan                                                                                        |
| `/v1/collector/debt/transaction`                                             | `subscription-access` | not on this plan                                                                                        |
| `/v1/login/attendance/list` with an appointment key sent as `k_class_period` | `id-nx`               | **Our bug, not a limit.** Send it as `k_appointment` and it works — see §"Attendance is NOT class-only" |
| `/v1/report/query`                                                           | `method-nx` on GET    | POST only — it works, and three reports are read through it (689, 739, 799)                             |
| `/v1/report/data`                                                            | `report-nx`           | needs a report sid                                                                                      |
| `POST` on most read endpoints                                                | `method-nx`           | GET only                                                                                                |

### Three open questions for the WL integrations team

**1. Is there any endpoint that lists clients? — likely the report, but we need its CID.**
`/v1/login/search/staff-app/list` requires a search term — `{}` returns 6 rows,
`"a"` returns 17 — so it cannot enumerate. The candidate path is the **report**:
`/v1/report/query` (probed live 21 Aug 2026) is **POST** and requires a
`cid_report` — a specific positive integer naming which report. Guessed CIDs
(1/10/100/439) all return `cid-nx` ("does not exist"), so the CIDs are not
sequential and cannot be discovered by probing.
**What we need from WL / the WL admin UI:** the `cid_report` of the client report
(its export URL / config usually shows it). With that CID, `report/query` should
return the client list (paged, read via `/v1/report/data` by a handle) — the
foundation for P5 tasks 017–019. Until then `person` fills from the 20 staff only.
**This is the main blocker on a full sync.**

**2. How is a `k_staff_pay` resolved to an amount?**
`/v1/staff/list` returns `a_pay_rate` as keys only — `["310036","308721"]` — and
`a_staff_service` as `{"k_service":"142047","k_staff_pay":"310041"}`. None of the 75
endpoints in the collection resolves a key to a rate. Without this there is no
teacher cost and no margin.

**3. What are the correct parameters for `/v1/login/attendance/list`?** ✅ resolved
The parameters are `dt_date_local` (LOCAL time, `YYYY-MM-DD HH:MM:SS`) and
`k_class_period` — confirmed against the live Postman collection and
apidoc.wellnessliving.io. The earlier `date-incorrect` was a wrong-key test; the
key `dt_date` is not used — only `dt_date_local`.

### `/v1/schedule/page/list` is NOT future-only — `is_past` was never sent

Measured 27 Aug 2026. This corrects a claim that sat in the code for weeks and
blocked the historical load.

The sync sent only `{ uid }`, and in that shape the endpoint answers with
**upcoming** visits. It also accepts `is_past`, and date bounds named
**`dtu_start` / `dtu_end`** — not `dt_`, which is why an earlier probe concluded
the dates were ignored.

One uid, one endpoint, same session:

| Query                                         | Visits  | Range                                  |
| --------------------------------------------- | ------- | -------------------------------------- |
| `{ uid }`                                     | **0**   | —                                      |
| `{ uid, is_past: 1 }`                         | **402** | 2021-01-30 .. 2025-02-20               |
| `{ uid, dtu_start, dtu_end }` (2025)          | 0       | no `is_past`, so still the future list |
| `{ uid, is_past, dtu_start, dtu_end }` (2025) | 3       | the window **narrows**                 |
| `{ uid, is_past, 1990 .. 2030 }`              | **402** | identical — widening changes nothing   |

**`is_past=1` alone returns the client's complete past.** 402 is not a page and
not a cap; widening the window to 1990–2030 returned the same rows over the same
range, and the earliest visit did not move. So a historical backfill needs **no
date paging** — one call per client.

The list returns pointers only (`k_visit`, `dtu_date`, `id_visit`, `k_business`);
appointment-vs-class is decided by `/v1/schedule/page/element`, exactly as the
ongoing pass already does. So the existing two-step pipeline works unchanged.

**Scale, sampled over ten clients:** 10.6 past visits each and half with none —
about 13,600 element calls for all 1,285 clients, under an hour at 5 req/s.

### Q8 — a business-wide session list exists in the platform, path unknown

The OpenAPI spec (`openapi-20241224.yaml`, 208 paths) names
`Wl/Schedule/ScheduleList/StaffApp/ScheduleListModel`:

> "Gets information about sessions (both classes and appointments) at a business
> on a given day"

with `dl_start` / `dl_end` for a range, or `dt_date` for one day, plus
`k_business`. That is exactly what Q8 asks for, so the capability is real.

**But the REST path is not published.** The spec lists PHP model names, not `/v1`
paths, and four guesses all returned HTTP 404:
`/v1/schedule/schedule-list/staff-app/list`, `/v1/schedule/staff-app/list`,
`/v1/schedule/list/staff-app/list`, `/v1/schedule/schedule/staff-app/list`.

**What to ask WL:** the `/v1` path for `ScheduleList/StaffApp/ScheduleListModel`.
It would cut the per-client fan-out to one call per day. Lower priority than it
was, though — `is_past` already makes the per-client route cheap.

### `id_visit` is the outcome — and the docs hide it twice

Measured 27 Aug 2026. `/v1/schedule/page/element` returns `id_visit`, documented
as _"the status of the visit"_, one of the `WlVisitSid` constants:

| Code | Constant | Docs say                                                                             |
| ---- | -------- | ------------------------------------------------------------------------------------ |
| 1    | BOOK     | Active reservation — the client is going to attend                                   |
| 2    | WAIT     | On the wait list                                                                     |
| 3    | ATTEND   | Client has attended the session                                                      |
| 4    | PENALTY  | Client has cancelled his reservation **too late**                                    |
| 5    | TRUANCY  | Client has missed the session **without cancellation**                               |
| 6    | CANCEL   | Client has cancelled **in time and without penalty**                                 |
| 7    | PENDING  | Registered, but ATTEND/TRUANCY/PENALTY undecided — _"must be set manually by staff"_ |
| 8    | REMOVE   | Removed; hidden everywhere in WL but kept in their database                          |

**So a cancellation IS reported**, and a late one is told apart from a timely
one. Two doc defects hid it:

1. The enum is linked as `Wl/Visit/VisitSid.php`. **That file does not exist** —
   it is `Wl/Visit/WlVisitSid.php`. Every attempt to read the constants 404s, so
   the field list says "one of the VisitSid constants" and the constants are
   unreachable.
2. `id_visit` is documented at the **top level** of the response, and the first
   payloads read were parsed from `a_appointment_visit_info`, so the note here
   used to say the docs were wrong about the location. **They are not.** Measured
   over 200 stored `page/element` payloads on 27 Aug 2026, `id_visit` is present
   in **both** places, 200 of 200 each. The code reads nested first and falls
   back to top level, which is correct either way — but "the docs put it in the
   wrong place" was our error, not theirs.

**`is_checkin` is not attendance.** Docs: _"If true, then this visit is ready to
be checked in. If false, then this visit can't be checked in."_ It was true on
**0 of 4,423** sessions, so reading it as attendance left the royalty signal
empty.

**`dt_cancel` is the cancel-by deadline, and now the docs say so in words.**
_"The latest date and time for when the visit can be canceled without penalty."_
That matches the earlier measurement of 24h before start on 40 of 40 visits
exactly. Re-measured 27 Aug 2026 over 200 stored `page/element` payloads: the
only key matching `/cancel/i` with a date in it is `dt_cancel`, every value in
the future, one distinct value per occurrence. `is_enable_client_cancel` is true
on 200 of 200 and is a **permission**, not an event.

### A cancellation timestamp DOES exist — twice — just not where we looked

This section used to say _"no cancellation timestamp exists anywhere in the
208-path spec"_. **That was wrong**, and it was wrong because the search stopped
at the endpoints this project already calls. Reviewed against the published
OpenAPI spec on 27 Aug 2026:

**1. `dt_date_cancel`** — _"The date/time when the session was canceled in UTC.
Only used for appointments."_ It is on
`Schedule/ScheduleList/StaffApp/ScheduleList{,ByToken}Model` — the same StaffApp
endpoint recorded below as "the REST path is not published". So the field was
one unreachable endpoint away, not absent.

Read it carefully before trusting it: it is **session-level**, and the naming
trap applies. "The session was canceled" does not say whether the client dropped
their place or the studio pulled the appointment. For a 1:1 appointment those
collapse to the same row, which is exactly how a studio cancellation would end
up on a student's record. **Unmeasured — do not populate a client-cancellation
column from it without proving which event it records.**

**2. `Profile/Activity/{List,Element}Model`** — a per-client, timestamped event
log, and the one route that is unambiguous about who acted:

| Field                           | Meaning                                                          |
| ------------------------------- | ---------------------------------------------------------------- |
| `dt_date_gmt` / `dt_date_local` | when the activity happened                                       |
| `id_type`                       | one of `WlLoginActivityTypeSid`                                  |
| `k_id`                          | _"Object ID, for example, class period ID for books and visits"_ |
| `html_message` / `s_message`    | _"Description of the action, who and what did"_                  |

The constants say plainly what the visit statuses only imply:

| Constant                            | Value   | Docs say                             |
| ----------------------------------- | ------- | ------------------------------------ |
| `CLASS_CANCEL`                      | 3       | **"Client cancelled a class."**      |
| `APPOINTMENT_CANCEL`                | 28      | **"Client cancels an appointment."** |
| `ENROLLMENT_CANCEL`                 | 18      | Client cancels an enrolment          |
| `CLASS_VISIT` / `APPOINTMENT_VISIT` | 15 / 23 | Client attends                       |
| `CLASS_BOOK` / `APPOINTMENT_BOOK`   | 2 / 27  | Client books                         |

**The same file-name defect hides these too.** The spec links the enum as
`RsLoginActivityTypeSid` — **404**. It is `Wl/Login/WlLoginActivityTypeSid.php`.
That is the second time an unreadable link hid the field that answers the
question; `VisitSid` → `WlVisitSid` was the first. **When a constants link 404s,
try the `Wl`-prefixed name before concluding the data is not published.**

Three costs to weigh before building on route 2, none of them measured yet:

- **N+1.** The list returns _"each activity as an ID number"_ and nothing else,
  so every activity needs its own `element` call.
- **No date filter.** `List` takes only `k_business` and `uid`. There is no
  window to narrow, which is the shape `selectAll` exists to defend against.
- **`k_id` cannot identify an occurrence.** It is a class period, and a class
  period **repeats weekly** (see the `k_class_period` trap below). Two
  cancellations of the same weekly class produce two rows with the same `k_id`,
  and the timestamp on the row is when the client _cancelled_, not when the
  session _was_. Pinning an activity to one occurrence needs the booking, not
  just this log.

### The spec is a floor, not a contract

Two reasons to keep measuring rather than reading:

**It is dated.** The published file is `openapi-20241224.yaml` — December 2024,
roughly twenty months stale as of August 2026.

**It under-reports.** Live `attendance/list` records carry `is_visit`,
`is_truancy`, `is_penalty`, `is_pending`, `url-cancel` and `url-cancel-admin`;
**none of those appear in the spec at all**. So the spec listing a field is
weak evidence it exists, and the spec omitting one is no evidence it does not.

### Why four `/v1` path guesses all 404'd — the scheme was wrong, not the words

`WlModelAbstract::resource()` in the public SDK builds its URL from the class
name and nothing else:

```
namespace path after WellnessLiving\  +  class name minus the `Model` suffix  +  '.json'
```

PascalCase is **preserved**, and there is no `/v1`. So the SDK addresses
`Wl/Schedule/ScheduleList/StaffApp/ScheduleList.json`, while this project talks
to lowercase `/v1/...` paths that work fine. **Two addressing schemes exist for
the same models.** Every guess recorded below was a guess inside the scheme that
does not contain that endpoint, which is why all four failed the same way.

Worth trying before asking WL anything: the SDK scheme is derived, not guessed.

The StaffApp schedule list is worth reaching for three fields beyond
`dt_date_cancel`:

| Field                            | Docs say                                                                                     | Why it matters here                                                                                                |
| -------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `is_arrive`                      | _"For appointments: true if user has checked-in; false otherwise. For classes always null."_ | Makes Q9 — is check-in used consistently for private lessons — **measurable** instead of a question for the client |
| `a_staff_info[].is_staff_change` | _"true means staff is substituted"_                                                          | A royalty is paid to whoever taught. Nothing else in the API says a substitution happened                          |
| `dt_confirm`                     | _"Will be zero date + time in case appointment is not yet confirmed by client"_              | Confirmation is a client act with a time on it                                                                     |

### Attendance is NOT class-only — that was our parameter bug (settled live 31 Aug 2026)

`/v1/login/attendance/list` rejects an appointment key with sid `id-nx` — "The ID
value for `k_class_period` that you have specified does not exist". Measured
21 Aug → 31 Aug 2026: **681 dead attendance rows out of 1,018**, every one for an
appointment. That was recorded here as "the endpoint is class-only".

**It is not.** WL's spec summarises the endpoint as _"clients attending a class,
**appointment**, or event session"_ and documents two mutually exclusive
parameters:

| Parameter        | Docs say                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------- |
| `k_class_period` | _"The class period key. **Not used if requesting information for an appointment.**"_          |
| `k_appointment`  | _"The appointment key. **Not used if requesting information for a class or event session.**"_ |

`session.k_period` holds a `k_appointment` for appointment rows (see
`src/sync/client-sessions.ts:93`), and we only ever sent it **as
`k_class_period`**. So `id-nx` was a correct answer to a question asked wrongly —
the same shape of mistake as `dt_date` versus `dt_date_local`, which had this same
endpoint recorded as blocked for days.

**Probed live, one past and one upcoming appointment:**

| Sent as                                  | Result                                                                                             |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `k_class_period=<appointment key>`       | `id-nx`, both                                                                                      |
| **`k_appointment=<appointment key>`**    | **200, one attendee, both**                                                                        |
| `k_appointment=` with no `dt_date_local` | **also 200** — a `k_appointment` names one occurrence, unlike a class period, which repeats weekly |

And the outcome is real: `id_visit` **3 ATTEND** on the past appointment,
**1 BOOK** on the upcoming one.

**Why this mattered more than a tidy-up.** 4,412 of 4,423 sessions are
appointments, and their only outcome source was `page/element` — read once while a
visit is still upcoming, so it records BOOK indefinitely. That is why the table
held 4,425 BOOK against 3 ATTEND. Appointment outcomes were not merely awkward to
reach; they were not being read at all.

**THE APPOINTMENT RECORD IS A DIFFERENT SHAPE.** It is not the class record minus
a few fields:

|                                                        | class record                 | appointment record                            |
| ------------------------------------------------------ | ---------------------------- | --------------------------------------------- |
| `id_visit`                                             | yes                          | **yes**                                       |
| `k_visit`, `uid`                                       | yes                          | yes                                           |
| `is_attend` / `is_visit` / `is_truancy` / `is_penalty` | yes                          | **absent**                                    |
| **`dt_register`** (check-in time)                      | yes                          | **absent**                                    |
| `is_unpaid`, `is_free`, `is_deposit`                   | partly                       | yes                                           |
| names                                                  | `s_firstname` / `s_lastname` | `text_firstname` / `text_lastname` / `s_name` |

Two consequences worth stating plainly:

1. **`id_visit` is the only outcome field common to both**, which is another
   reason the derivation belongs in one place reading that field —
   `src/sync/visit-outcome.ts`.
2. **`dt_register` is class-only, so it does NOT answer Q9.** Counting check-in
   nulls tells you nothing about private lessons if the endpoint never sends the
   field for them. Q9 still needs `is_arrive` from the StaffApp schedule list
   ("For appointments: true if user has checked-in"), which remains unreached.

### `attendance/list` already carries the outcome — measured, not read off the spec

Sampled 29 stored payloads / 55 client records on 27 Aug 2026. **Every field is
present on 55 of 55:**

| Field                                      | What it is                                                                                                             |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `id_visit`                                 | WL's own visit status, and here the spec links the **correct** `WlVisitSid`                                            |
| `dt_register`                              | _"The date the client checked in for the visit, in UTC"_ — a real check-in **time**, which this project stores nowhere |
| `is_attend` / `is_visit`                   | attended                                                                                                               |
| `is_truancy` / `is_penalty` / `is_pending` | booleans mirroring TRUANCY 5, PENALTY 4, PENDING 7                                                                     |
| `dt_book`, `k_visit`, `uid_book`           | already read — **but see below: for appointments `dt_book` and `uid_book` are absent**                                 |
| `url-cancel`, `url-cancel-admin`           | note the **hyphens** — not the usual `_` convention                                                                    |

Observed `id_visit` distribution: **1 BOOK 45 (81.8%), 3 ATTEND 8 (14.5%),
7 PENDING 2 (3.6%)**. So real outcomes are arriving on a call this project
already makes, and [`src/sync/attendance.ts`](../src/sync/attendance.ts) reads
`is_visit`/`is_attend`/`is_truancy` but **not `id_visit`** — while migration 0029
makes `id_visit` the authoritative field the whole royalty rule turns on.

**Only `a_list_active` was ever populated** — 29 of 29 payloads; `a_list_confirm`
and `a_list_wait` were empty every time.

**There is no cancelled bucket, and that is a trap.** The spec defines
`a_list_active` as _"clients ... who haven't confirmed or **canceled**"_. A client
who cancels therefore **disappears from the response** rather than appearing with
a cancelled status. Absence from an attendance list is not evidence they never
booked, and a class cancellation cannot be counted from this endpoint at all —
only from `id_visit` on a visit we already know about.

### `/v1/purchase/receipt` shape — where the money is

Probed live 21 Aug 2026. `profile/purchase/list` carries NO money; the receipt does,
one call per `k_purchase`:

| Block                    | Holds                                                                                       | Maps to                           |
| ------------------------ | ------------------------------------------------------------------------------------------- | --------------------------------- |
| `a_price` (keyed object) | `m_sum`, `m_discount`, `m_tax`, `m_tip`, `m_total`, `text_currency`                         | `purchase` totals                 |
| `a_purchase_item[]`      | per item `m_price_total`, `text_currency`                                                   | `purchase_item` money             |
| `a_pay_method[]`         | `text_pay_method`, `m_amount`, `text_currency`                                              | `purchase_payment`                |
| `a_account_rest[]`       | `text_method`, `m_amount` (can be **negative** — a balance, not a payment), `text_currency` | `purchase_account_credit`         |
| `a_customer`             | `text_name`, `text_mail`, `text_phone` — the payer as printed, **without a uid**            | `purchase.payer_name/email/phone` |

`a_customer`'s shape comes from the WL Postman collection (bid-334942 v1.2026-07-22),
not a live probe — the 21 Aug probe recorded only the money blocks. Task 008 carries
the row to confirm it live. The receipt names only the **buyer**; the **recipient**
comes from the element endpoint below.

### `/v1/profile/purchase/list/element` — where the recipient is (probed live 24 Aug 2026)

One call per `k_purchase_item`; needs only `k_purchase_item` (no `uid`). It is the
ONLY endpoint found that says who a purchase was **for** — the purchase list is
per-payer by construction and the receipt's `a_customer` names only the buyer,
without a uid. Observed live at 244238 across five items:

- `uid_recipient` (string) + `s_recipient` (printed name) — present on **every**
  record sampled.
- `uid_payer` + `s_payer` — present on some, **null/`""` on others**, even where
  `uid_recipient` is set. Do not treat payer-absence as recipient-absence.
- The body does **NOT echo `k_purchase`** — the caller must already know which
  purchase the item belongs to (our `purchase_item` row carries it).
- Also carries per-item money (`m_cost_total`, `m_price`, discounts) and usage
  counters — not consumed; the receipt remains the money source.

Assumed but not yet seen live (task 008): a `uid` of `"0"` read as "nobody" (the
`k_location "0"` convention), and a parent-child purchase where recipient ≠ payer —
every dev sample so far is a self-purchase.

Trap: **`a_purchase_item[].k_purchase_item` comes back as a NUMBER here**, though the
list endpoint sends the same key as a string. Coerce to text or the item is lost.

### `/v1/profile/purchase/list` does NOT carry membership or refund detail (probed live 24 Aug 2026)

Board item 6.2 says the membership fields come from the purchase list. They do
not. Over 109 items the list returns EIGHTEEN fields, all of them identity:

```
a_active  a_sale  dt_add  id_purchase_item  id_sale  is_active  is_package
k_appointment  k_business  k_code  k_id  k_location  k_login_promotion
k_purchase  k_purchase_item  s_title  uid
```

No payment period, no period price, no hold, no cancellation, no renewal, no
refund. All of those are on the ELEMENT endpoint below — which is already fetched
once per purchase item, so the detail costs no extra call.

### `/v1/profile/purchase/list/element` also carries the MEMBERSHIP state (probed live 24 Aug 2026)

The same call that answers "who was this for" (above) returns 87 fields. Beyond
the recipient, these map to `purchase_item` (task 023, migration `0013`), with
live population over 109 dev items:

| Field                                       | → purchase_item | Live  | Notes                                                                                                                                       |
| ------------------------------------------- | --------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `sid_value`                                 | same            | 109   | `appointment` ×91, `service-membership` ×11, `service-limit` ×6, `class-period` ×1. The only field that says whether a row is a membership. |
| `i_payment_period`                          | same            | 11    | Always `1` so far.                                                                                                                          |
| `m_period_price`                            | same            | 11    | `96.00`, `230.00`, `329.00`, and `0.00` on eight.                                                                                           |
| `is_hold` / `dt_hold_start` / `dt_hold_end` | same            | **0** | Never observed — task 008.                                                                                                                  |
| `is_cancel_pending`                         | same            | **0** | Never observed — task 008.                                                                                                                  |
| `dt_cancel`                                 | same            | 10    | Real timestamps. `dl_cancel`, the local twin, was 0/109 and is not stored.                                                                  |
| `is_renew` / `i_renew`                      | same            | 9 / 3 | `can_renew` was 0/109 and is not stored.                                                                                                    |
| `m_refund`                                  | same            | 5     | **Negative**: `-280.00`, `-230.00`, `-70.00`, `-42.50`.                                                                                     |

**Trap: `m_refund` is the string `"0"` when nothing was refunded** — not `"0.00"`,
not `""`. A truthiness check stores a zero refund against every unrefunded item in
the business. Read `"0"` as absent.

**Trap: the empty marker is `""` and `0`, not null.** Same rule as `/v1/user` —
read them as null and OMIT the column, or a refresh blanks a stored value.

The body does not echo `k_purchase`, so the caller must already know which
purchase the item belongs to (our `purchase_item` row carries it).

### `/v1/user` — the profile, and the only place the PRIMARY email is (probed live 24 Aug 2026)

One call per `uid`. The body IS the record (not keyed). It is the enrichment the
staff list defers — staff arrive with names but no contact detail. Fields that map
to `person` columns:

| Field                                       | → person                              | Notes                                                                                                      |
| ------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `s_mail`                                    | `email`                               | **The primary email.** The client report exposes only a _secondary_ email, so GHL matching waits for this. |
| `s_first_name` / `s_last_name`              | `first_name` / `last_name`            |                                                                                                            |
| `s_phone` / `s_phone_home` / `s_phone_work` | `phone` / `phone_home` / `phone_work` | Already `+`-prefixed; `""` when unset.                                                                     |
| `dt_birth`                                  | `date_of_birth`                       | Bare date (`"1989-11-14"`) or `""` — never a datetime.                                                     |
| `k_login_type` / `text_login_type`          | same                                  | Label only — never used to decide who teaches.                                                             |

Trap: WL returns `""` (not null/absent) for an unset phone or `dt_birth`. Read `""`
as null and OMIT it from the upsert, or a refresh blanks a value another source set.
Also carried but **not stored** (no person column, out of 6.1 scope): `id_gender`
(a number), `text_address` / `text_city` / `text_postal`. `/v1/member/info` gives a
login-mail _URL_, not the address; `/v1/profile/email` is an email→uid lookup
(needs `text_mail`); `/v1/profile/setting` is notification flags only.

### `/v1/schedule/class/list` — the schedule, and the ONE endpoint that wants a bare date (probed live 25 Aug 2026)

The house rule is that a WL date needs a time component. **This endpoint is the
exception**: `dt_date` and `dt_end` must be bare `YYYY-MM-DD`. Sending
`2026-08-18 00:00:00` is rejected with `date-end-invalid`. The Postman collection
documents this correctly; guessing the usual format is what made the schedule look
blocked.

It also demands a `uid`, but **the schedule it returns is the business's, not that
person's** — four different uids were probed and all four returned the identical
seven sessions. So one call covers the whole studio and its cost does not grow
with the client base. The uid is context, not a filter.

`a_session` carries, per occurrence:

| Field                                 | → session                            | Notes                                            |
| ------------------------------------- | ------------------------------------ | ------------------------------------------------ |
| `k_class_period`                      | `k_period`                           | **Repeats weekly** — see the trap below.         |
| `dt_date`                             | `dt_start_utc`                       | Global time.                                     |
| `dtl_date`                            | `dtl_start_local`                    | Local, as WL sends it. Never re-derive it.       |
| `text_timezone`                       | same                                 | `"ET"` — an abbreviation, not an IANA zone.      |
| `i_book` / `i_capacity` / `i_wait`    | `i_booked` / `i_capacity` / `i_wait` |                                                  |
| `is_event` / `is_cancel`              | `is_event` / `is_cancelled_studio`   | **Strings `"0"`/`"1"`**, not booleans.           |
| `is_virtual` / `is_wait_list_enabled` | same                                 | These two ARE real booleans.                     |
| `url_book`                            | `url_book`                           | WL-generated, carries the period and start time. |
| `a_staff` / `a_staff_uid`             | `session_staff`                      | k_staff and person uid, positionally paired.     |

**The trap: a class id repeats.** `k_class_period` 18448467 came back SIX times in
one 38-day window — one per week, same id, six dates. Keyed on the id alone, five
weeks of teaching vanish. The key is (class, date).

**`a_staff_uid` is the only place the API names who teaches.** The purchase side
never does — see the element notes above.

**One malformed record per response.** A row arrived carrying `dtl_date` and
nothing else: no class period, no capacity, no staff. It cannot be keyed, so it is
counted and skipped rather than stored half-filled.

### `/v1/schedule/page/list` + `/element` — the ONLY route to private appointments (probed live 25 Aug 2026)

The business-wide schedule call returns **classes only**. Measured: it gave six
occurrences of one class taught by one person, while the per-client call gave
**115 visits**. Sixteen of the studio's seventeen teachers had no session visible
at all, because they teach private appointments.

`/v1/schedule/page/list?uid=` returns pointers and nothing else — `k_visit`,
`dtu_date`, `id_visit`, `k_business`. Every detail needs
`/v1/schedule/page/element?k_visit=`.

**Future only, and there is no window to widen.** The list ignores date
parameters entirely. Ongoing sync is fine (a session is caught while upcoming and
its outcome filled in later); backfill is impossible from here.

**Two shapes, told apart by which key WL fills:**

|                     | `k_appointment` | `k_class_period` | `k_service` |
| ------------------- | --------------- | ---------------- | ----------- |
| private appointment | set             | null             | set         |
| class booking       | null            | set              | null        |

The element body also carries `a_staff` (`k_staff` + `s_name_full`) — for
appointments this is the only place the teacher appears — plus `is_checkin`,
`i_capacity`, `i_duration`, `is_virtual`, `is_event`, `dt_date_global`,
`dt_date_local` and `text_timezone`.

**TRAP: `dt_cancel` is a DEADLINE, not a cancellation.** The name invites the
wrong reading. Measured across 40 visits it sat **exactly 24 hours before the
session start on 40 of 40** — including sessions that were attended. It is the
studio's cancel-by policy time. Stored as `dt_cancel_by`; reading it as "when
this was cancelled" would put a cancellation on every session in the business.

### Services and locations (probed live 21 Aug 2026)

- **`/v1/location/list`** carries the detail: `s_title` (name) and an `a_timezone`
  object whose `text_name` is the IANA zone (`"America/New_York"`). `k_timezone` is
  a bare key, not a zone — use `a_timezone.text_name`.
- **There is NO service-detail endpoint.** `/v1/service`, `/v1/staff/service` and
  `/v1/business/service` all 404. A service's human bits (`title`, `is_package`) are
  taken from the purchase items that reference it — derived from transactions, not a
  catalogue pull.
- **Categories** need no entity: `purchase_item.text_category` from the receipt is
  enough.
- **`k_location "0"` means "no location"** — a placeholder, stored as null rather
  than a stub row (like the `"0"` placeholders WL uses elsewhere).

### Promotions and shop categories (probed live 24 Aug 2026)

Reference lookups, both confirmed working against dev — unlike the client report
(resolved - the parameter is `dt_date_local`) and the guessed service
endpoints (all 404).

- **`/v1/classes/promotion`** is **per-location** — it needs a `k_location`. At
  244238 `a_promotion` held 12 records: `k_promotion` (text key), `text_title`,
  `id_program` (a **number**, e.g. `1`), and `is_active` / `is_class` /
  `is_enrollment` / `is_select` as `"0"`/`"1"` string flags. A `k_promotion` is
  unique business-wide, so it repeats across locations and is deduped by upsert.
- **`/v1/shop/category`** is genuinely **business-wide** — it answers with no
  `k_location`. `a_shop_category` held 5 records: `k_shop_category` (text key),
  `text_title`, `text_description` (often `""`), `i_order` (numeric **string**,
  `"0"`), and `is_default` / `is_system` as real JSON booleans.
- **Both come back as JSON ARRAYS, not keyed objects** — the inverse of the usual
  WL list rule. Guessed neighbours `/v1/shop/product/list`, `/v1/store/category`
  and `/v1/classes/category` all fail, so these two paths are exact, not a family.

### The service catalogue DOES exist — under a different path (probed live 24 Aug 2026)

Task 020 concluded "WL exposes no service-detail endpoint (all `/v1/service*` paths
404), so service title/is_package are derived from purchase items." That was true for
the `/v1/service*` family. The real catalogue lives under `/v1/appointment/book/`:

- **`/v1/appointment/book/service/list`** — **per-location** (`k_location`). `a_service`
  is a **keyed object** (the usual rule, unlike promotions/shop above). Per record:
  `k_service` (text key), `s_service` (title, e.g. "Music Private | Virtual | 45
  Minutes"), `k_service_category`, `i_duration_real` (minutes; `i_duration` is 0),
  `is_bookable` (real bool), plus prices as **strings** (`f_offline_min`/`max`,
  `f_online`, `f_deposit`) and `html_description`. At 244238: **9 services**.
- **`/v1/appointment/book/service/category`** — **per-location** (`k_location`).
  `a_category` is an **array** of `{ k_service_category, s_title, i_sort (numeric
string), hide_application }`. At 244238: 3 categories.
- **The gap (Q19):** this list is the _bookable_ subset only — 9 services, while staff
  records reference ~200 and appointments name services absent here. So a referenced
  service that is not in the list is stored `is_resolved = false` (see DATA-MODEL),
  not failed. `/v1/catalog/list` and `/v1/catalog/staff/catalog/list` return shop
  **products** (48 at staff scope), a separate catalogue not modelled yet.

### Field notes worth remembering

| Field              | Note                                                                                     |
| ------------------ | ---------------------------------------------------------------------------------------- |
| `uid`              | 8 digits, the person id. Text                                                            |
| `k_staff`          | 6 digits, the staff id. Text                                                             |
| `uid_staff`        | always equals `uid` — a duplicate field, not a third id                                  |
| `text_member`      | 9 digits, the UI's "Client ID #". **Not** the uid, often empty, search-only              |
| `k_login_type`     | client type key, e.g. `1260510` = "Staff Client Profile"                                 |
| Phones             | already full international — `+NNNNNNNNNNN` (12) or `+NNNN-NNN-NNNN` (14)                |
| `is_require`       | inconsistently typed: `true`, `"1"`, `"0"` in the same response                          |
| `m_*`              | money, always a quoted string                                                            |
| Client-type counts | 13 types on this business; 47 clients are "Staff Client Profile" while only 20 are staff |

### Client groups, visit status, relationships and webhooks (task 038, Nov 2026)

Found while building the lesson sign-off. Each line is a live probe or a written
answer from WL Support, not a reading of the spec.

**`GET /v1/member/group/list?is_return_members=1` works — and is not in the v1
docs.** It is the SDK's `Wl\Member\Group\GroupList\ListModel` (2024 OpenAPI spec)
reached under `/v1`; the SDK-scheme path `/Wl/Member/Group/GroupList/List.json`
404s on this host. One call returns all 28 groups: `k_member_group`, `text_title`,
`text_icon`, colours, `id_member_group_shape` and, with `is_return_members=1`,
`a_uid` (member uids). **`a_member_group` is an ARRAY** here, not a keyed object.
Per client, `/v1/user` returns `a_member_group` as keys only. The client-list
report (`cid 689`) also filters on `o_member_group: ["<key>"]` (verified: 216 rows
for SDC Clients, 3 for EEDA). This studio records a student's **Fiscal
Intermediary as a group** — see DATA-MODEL "Lesson sign-off".

**`GET /v1/visit/status?k_visit=…` works.** One visit: `id_visit`, `dtl_date`
(local), `dt_date` (UTC), `text_title`, `text_staff`, `i_duration`, `uid`,
`k_service`, `k_staff`, `k_location`. In the v1 index; this project does not call
it yet — it is the obvious follow-up call for a webhook event.

**There is NO client-relationships API.** WL Support (George), Nov 2026: the
profile's "Relationships" section (parent/child, guardian) is UI-only; no endpoint
returns it and no credential level unlocks it; a feature request is logged with no
timeline. Probed before asking, all **404**: `/v1/family/relation` (and `/list`,
`/relation`, `s`), `/v1/profile/relation`, `/v1/profile/family`,
`/v1/login/relation`, `/v1/relation`, `/v1/family`. The SDK model
`Wl\Family\Relation\RelationModel` exists in the 2024 spec but is not exposed —
**and its POST/DELETE create and delete relationships, so never probe those.**
`/v1/user` and `/v1/member/info` carry no relationship either.

**But the PARENT is an ordinary client, and that is what makes the workaround
cheap** (measured 2 Dec 2026, task 042). A person in the Relationships section
has their own `uid`, their own profile and their own email: student Ryan Deegan
(`uid 32277096`) shows "Parent(s) of Ryan → Tara Deegan", and Tara is
`uid 57584618` — both already in `person` with a non-null email. So only the
LINK is missing, not the parent's contact details. Recording a `uid` by hand
therefore beats typing an address: the address stays current through the ordinary
clients sync, while a typed copy goes stale the first time WL changes.

**A relationship is TYPED, and WL names it from both ends.** The Add Relationship
dialog offers exactly ten: Parent, Guardian, Spouse, Sibling, Child, Dependent,
Friend, Caregiver, Care receiver, Other. The same link reads "Parent(s) of Ryan"
on his profile and "Children of Tara" on hers, so a type only means something
once you say which side you read it from. Read from the student's side,
`child`, `dependent` and `care_receiver` describe someone who depends on the
student — never a signer. Note how close `care receiver` sits to `caregiver`
in that list while meaning the opposite.

**WL's suggested workaround — "the parent appears as the booking party" — does
not hold for appointments.** For 12 attended SDC appointments (20 Nov 2026),
`/v1/login/attendance/list` records carried **no `uid_book` or `dt_book` at all**
(the table above was sampled from class sessions in August), and
`/v1/schedule/page/element` has no booker either. 4,412 of 4,423 sessions here are
appointments, and staff book most of them in the back office. `attendance.uid_book`
is null on every SDC row.

**Webhooks exist, and the `Schedule` group covers attendance** (WL Support, Nov
2026). Topics: Business, Location, Staff, Client, Purchase, Service, Asset,
Schedule; `Schedule` fires on a client visit status change, check-in included.
Activated by WL's team on request (business id, event groups, HTTPS URL); they
then send a Webhook Key to verify requests. Answer 2xx within 5 s; failures are
retried with backoff and lost after the retry window; payloads carry ids only.
Unconfirmed: whether appointments are covered, and whether statuses the system
sets automatically fire at all — so a poll stays as the backstop. Not used yet:
phase 1 of the sign-off reads the hourly sync instead.

**The V2 subscription, as WL documents it** (their "Validating Webhooks (V2)", received
30 Nov 2026 with the key; copy in `Tasks/backlog/041-wellnessliving-webhook/resources/`).
**From the document, not yet measured:** `X-Signature-256` is
`base64(HMAC-SHA256(webhook_key, raw body))` over the **whole** body including
`meta_data` (V1 left it out), base64 not hex; other headers `X-Topic` (only example
`client.create`), `X-Business_Id`, `X-Generated_At`, `X-Sent_At` (unsigned, changes per
retry), `User-Agent: Wellnessliving.Webhook`; 5 s timeout; `429` retried after a short
delay, other non-2xx with backoff **for up to 3 days**. Task 041 stage 1 logs what really
arrives; record the topic, the ids and whether appointments fire here once seen.

**Measured 30 Nov 2026, first minutes live:** about 30 POSTs with WL's User-Agent were
relayed between 17:44 and 17:51 IST and **every one failed the signature check (401)**,
while a request signed exactly as the guide says, with the key on Vercel, passed at 17:52.
Unexplained: no rejection log existed then. Candidates: the key not yet in effect on that
deployment, a V1 subscription, or WL encoding the key or digest differently.
`wl_webhook_rejected` now records which of these would have matched; write the answer
here when the next refused delivery is seen.

**Measured 30 Nov 2026, 18:39–18:43 IST: WL does NOT sign as its guide says.** Nine real
retries (`userAgentIsWl: true`, `business: "ours"`, topic
`client.appointment.schedule.updated`, `meta_data.version "1"`, generated 27 Nov) were
refused with **every** `wouldMatch` false, while the same key signs a hand-made request
correctly. The header is **88 base64 characters**; the guide's scheme makes **44** (32
bytes). 88 is 64 bytes: either base64 of the **hex text** of an HMAC-SHA256 (PHP's
`base64_encode(hash_hmac('sha256', …))` without its `true` flag; WL runs on PHP) or a
raw HMAC-SHA512. Note also `version "1"`: these retries may be signed over the V1 body.
The check then accepted six candidates (hex text or SHA-512, over the whole body, the V1
body, or the V1 body PHP-encoded) and logged which one matched.

**SETTLED, measured 30 Nov 2026 13:49 UTC: how WL really signs.** Real deliveries were
accepted with `scheme: "sha256-hex-text/without-meta-php"`:

- **Our subscription is V1**, not the V2 the guide describes (`meta_data.version "1"`).
- **The digest:** `base64( hex( HMAC-SHA256(webhook_key, body) ) )` — base64 of the
  64-character hex **text**, so the header is 88 characters. PHP's
  `base64_encode(hash_hmac('sha256', $body, $key))`, i.e. the guide's own line without
  `true`.
- **The body signed:** the delivery **without `meta_data`**, encoded as PHP's
  `json_encode` writes it by default (`\/` for `/`, `\uXXXX` for non-ASCII). Not the bytes
  received: we rebuild it.
- **The risk this leaves:** where PHP and JavaScript encode a value differently — a float
  PHP writes as `1.0` (JSON.parse reads `1`), numeric object keys — the rebuild differs
  and a genuine delivery is refused. It would show as `wl_webhook_rejected` with
  `userAgentIsWl: true`. Asking WL to switch the subscription to **V2** removes it; the
  check still accepts V2 (`sha256/whole`) so that switch needs no code change.
- **Appointments do fire here.** Topic `client.appointment.schedule.updated`, carrying
  `k_appointment`, `uid`, `a_staff.0.k_staff`, `is_checkin`, `status`,
  `a_appointment_visit_info.id_visit`, `dt_date_local` and the client block. The first
  ones seen were WL's held retries from 27 Nov.
- **Marking an appointment attended DOES fire a delivery** (measured 1 Dec 2026, task
  041's open question 2): an SDC appointment set to Attended in the back office arrived
  as `client.appointment.schedule.updated` within the minute, and stage 2 sent its
  sign-off form. **Booking** appointments fires the same topic too: a client's new bookings
  arrived as consecutive `k_appointment`s, each re-read as Booked (`not-attended`). So
  the topic means "an appointment changed", not "attendance changed" — which is why the
  webhook always re-reads the visit rather than trusting the topic or the body.
- **Attendance ALSO fires a SECOND topic: `client.appointment.schedule.status_updated`**
  (measured 3 Dec 2026, 12:50 UTC). A lesson marked attended in the back office relayed
  six deliveries in twenty minutes, every one of them under `...status_updated`; only an
  earlier delivery that day carried `...updated`. The gate accepted `...updated` alone, so
  all six were answered 200, logged `wl_webhook_received`, and dropped — and because the
  gate returned before logging, the drop left no line at all. The 1 Dec measurement above
  is not wrong: WL fires **either** topic for an attendance change, so a gate must accept
  both. `WL_APPOINTMENT_TOPICS` now lists both, and an unlisted topic logs
  `wl_webhook_not_acted {reason: "other-topic", topic}`.
- **A topic is still not evidence of anything.** `...status_updated` arrives for status
  changes that are not attendance too. The visit is re-read from WL and judged by
  `isSignoffCandidate` either way, so widening the topic list cannot send a wrong email —
  it only decides whether we bother to look.

`wlSignatureScheme` now accepts exactly these two schemes; the other five candidates are
gone.

**An appointment we have not stored can be found by `uid`** (measured 21 Dec 2026,
read-only, 50 SDC students). `page/list` with `{ uid }` plus `{ uid, is_past: 1,
dtu_start, dtu_end }` gave 322 visits: no visit in both halves, and all 322 already in
`attendance`. For 15 of 15 recent ones the list's `id_visit` and `dtu_date` equalled the
element's. The list sends `k_visit` as a **number** and carries **no `k_appointment`**,
so the element must be read to know which appointment a visit is. **Cancelled visits
(`id_visit` 6) are not listed at all** (2 of 2 looked for). The webhook uses this when
`attendance` has no row. **Not measured:** how soon after a booking or an attendance
change the list shows it; `not-stored-yet` with `reason: "not-in-wl-list"` on an
attended lesson would be the sign that it lags.

**A sync gap, found and not yet explained.** For uid `34064623`, October 2026:
WL's Attendance History shows 12 attended appointments, this database held 11.
The missing visit (`k_visit 793205237`, 17 Oct 13:00 local, "Live Performance
Instruction | 15 Minutes") has no `session` row and no `attendance` row.
`/v1/schedule/page/list?uid=…&is_past=1` does list it. Root cause not investigated.

## Jotform (task 038, measured 25 Nov 2026)

Not WellnessLiving, but the sign-off flow depends on it the same way, so its
behaviour is recorded here.

- **Success is the body.** `{ responseCode, message, content }`; `responseCode` is
  the verdict. The key goes in the `APIKEY` header (Jotform also accepts it as a
  query parameter — never used, it would put the key in every logged URL).
- **`GET /form/{id}/questions`** on the test form: every visible field is
  `control_textbox` (read-only), the signature is `control_signature` (required),
  and `lessonId` is a `control_textbox` with `hidden: Yes`.
- **`GET /form/{id}/submissions`**: `content` is an array, newest first with
  `orderby=created_at`. Each submission's `answers` is keyed by question id, each
  with `name` (the unique name), `type` and `answer` — a string for a text box; for a
  signature, a link to the image on Jotform's host under
  `/uploads/<account>/<form id>/<submission id>/…`. **Confirmed on the first real
  submission, 25 Nov 2026**: every field above as documented, the hidden `lessonId`
  returned as a plain text answer. Top-level keys: `id, form_id, ip, created_at,
status, new, flag, notes, updated_at, answers`.
- **The studio's form (HRRAFEBAV-190, measured 16 Dec 2026 from its public page and
  prefilled links, nothing submitted)** uses real field types, not text boxes: Student
  `control_fullname` (inputs `<name>[first]`, `<name>[last]`), Date `control_datetime`
  (`[month]`, `[day]`, `[year]` behind a "lite mode" MM/DD/YYYY box), Teacher Name /
  Course Code / FI `control_dropdown` (`<option>` text = value; no separate value), Lesson
  Time `control_time` (`[timeInput]` masked `hh:MM`, `[ampm]` select, plus hidden
  `[hourSelect]`/`[minuteSelect]` it fills itself). **Prefill:** every part name above
  works as a query parameter, brackets raw or percent-encoded; the date parts fill the
  lite-mode box (`01/05/2027`); `timeInput=3:30` is shown as `03:30`. **A dropdown
  prefills only on an exact, case-sensitive option match** (`Self Pay` did not select
  `SELF PAY`), and one with a default option keeps that default when the prefill misses.
  **Answer shapes, measured on a real test submission through the API (16 Dec 2026)**,
  once a key from the form's own account was configured (another account's key answers
  `401 You're not authorized to use (/form-id)`):
  - Full Name: `answer` `{first, last}`, `prettyFormat` "First Last".
  - Date Picker: `answer` `{month: "12", day: "15", year: "2026", datetime: "2026-12-15
    00:00:00"}`, `prettyFormat` `12/15/2026`.
  - Dropdowns: `answer` is the option's text, e.g. `MUSIC PRODUCTION FOR EVERYONE - 30
    MINUTES` — no separate value or id.
  - Time: `answer` `{timeInput: "03:30", hourSelect: "03", minuteSelect: "30", ampm: "PM"}`,
    `prettyFormat` `03:30 PM`. **Submitted even though the field is Read-only**, which renders
    its inputs `disabled` on the page.
  - The hidden, read-only `lessonId` arrives as plain text.
  - `GET /form/{id}/questions` reports `readonly: "Yes"` per field, `required`, a dropdown's
    `options` as one `|`-separated string, the date's `format` / `dateSeparator`, and
    `defaultDate` / `defaultTime` `none`. The sync reads the dropdowns' `options` from here.
- **A hidden field is printed on the submission PDF.** The test submission's PDF
  (Inbox → Download PDF, 25 Nov 2026) showed a "Lesson ID" row with the UUID between FI
  and Signature. "Hidden" applies to the form page only.
- **The "Signed PDF Document" files are not in the API.** After the user set up a PDF
  document template without the Lesson ID row, the Inbox shows two attachments per
  submission ("Signed PDF Document" and "... with Audit Trail"), and that PDF has no
  Lesson ID (checked 25 Nov 2026). `GET /form/{id}/submissions` returns neither — the
  answers are exactly the form's fields, nothing more. Phase 3 needs another route to
  that PDF, or builds its own.
- **The public API has no PDF endpoint at all.** Checked against
  api.jotform.com/docs on 25 Nov 2026: `/user`, `/label`, `/form`, `/submission`,
  `/report`, `/folder`, `/system` — none returns a submission or signed PDF. The one
  file listing, `GET /form/{id}/files`, returned **0** files for a form with two signed
  submissions (not even the signature images). The routes to Jotform's own PDF are
  its integrations (Google Drive: "Send submission PDFs and uploaded files") or the
  notification email attachment.
- **The Google Drive integration names each PDF by submission id**, `<submission id>.pdf`,
  all in one folder when "subfolder per submission" is off (seen 25 Nov 2026). Phase 3
  relies on that name. Its folder settings — also in the Workflow builder's Google Drive
  "Send Files" step, checked with the user 25 Nov 2026 — are a typed folder name (no
  folder picker, no field values), an optional subfolder per submission, and a PDF
  document picker; there is no file-name setting, and Jotform's answers say the PDF takes
  the subfolder's name. It cannot build a month/FI tree, and it uploads every submission.
- **The studio's form names its PDFs differently** (16 Dec 2026, form 263491914580463):
  `<First>-<Last>-<MM-DD-YYYY>.pdf`, seen on four PDFs in its drop folder — no submission
  id, so none could be filed. The studio is changing the name to
  `<First>-<Last>-<MM-DD-YYYY>-<submission id>.pdf`; that shape is **not yet seen** on a
  real upload. The filer accepts it and the old `<submission id>.pdf` (HRRAFEBAV-191).
- **Drive's `name contains` matches whole hyphen-separated words, and their prefixes**
  (measured 16 Dec 2026 on that folder): `2026`, `17-2026` and `12-17-2026` each found
  `<Name>-12-17-2026.pdf`. So a search for the submission id finds it at the end of such a
  name; the filer then checks the name exactly, since a longer number starting with the
  id is found too.
- **`created_at` carries no offset, and it is US Eastern** — not the account's
  timezone. Measured 25 Nov 2026: a form submitted about 15:28 India time came back
  `2026-11-25 04:58:46` (EST, UTC-5) on an account set to Asia/Kolkata. Stored
  verbatim, never parsed as an instant.
- **Daily API limit by plan** — the Free test account showed `limit-left: 994` of
  1,000. Polling hourly is 24 calls a day. The task 039 webhook adds one
  `GET /submission/{id}` per submission: ~500 a month, well inside it.

- **A form over its quota still serves a 200 page, and it is not a link problem**
  (seen 9 Dec 2026, on the free test account). The form URL resolved normally and
  returned Jotform's own page reading "Form over quota. This form has exceeded its
  allocated quota." — orange warning triangle, Jotform branding, a "Try Now" button.
  Nothing distinguishes it from a broken link to the person who clicked it: the studio
  reported the emailed URL as *incorrect*, and a parent reported she could not sign.
  The URL was correct throughout.
  - **The quota is the ACCOUNT's, not the form's.** Creating another form on the same
    free account does not buy a fresh allowance, so "make a new test form" is not a
    fix. The plan has to change, or the form has to move to another account.
  - **Nothing on our side can see it.** The REST API answers normally while the form
    page is dead, and the sync has no reason to look — it builds a link and mails it.
    Discovered only when a customer replied. A reminder sent into this state is worse
    than no reminder: it asks a family to sign and then shows them an error.
  - `JOTFORM_FORM_ID` is what decides this, and it is pointed at whichever account
    created the form. A developer's test form on a personal account, configured on a
    deployment that emails real parents, puts real lesson details and real signatures
    in that personal account.

### The form webhook (task 039, from the docs 26 Nov 2026 — not yet measured)

- **Documented:** "The Webhooks integration has a 5-second request timeout by default",
  raisable only on Enterprise (jotform.com/help/245). That is why the route answers first
  and works under `waitUntil` afterwards.
- **Not documented, assumed until the first real call:** the body. Jotform's samples read
  `submissionID` and `rawRequest` from a form POST, and a user on its help pages calls it
  multipart/form-data. The route reads `submissionID` from multipart, urlencoded or JSON
  and ignores everything else.
- **Not documented:** whether a `?key=` query string on the webhook URL survives, any
  retry on failure, any request signing, and support for custom headers (asked on its
  help pages, unanswered). The route therefore assumes **no retry** — the hourly poll is
  the backstop — and no signature, which is why it trusts only the id.
- **Not checked against the docs** (the endpoint list did not render): `GET /submission/{id}`.
  Assumed to answer the same submission shape as the list.

## GoHighLevel

### Auth — no OAuth needed

`GHL_API_TOKEN` is a **Private Integration Token** (`pit-…`), which is already an
access token. No `/oauth/token` exchange, no refresh, no expiry to manage.

```bash
curl -s 'https://services.leadconnectorhq.com/contacts/?locationId=<LOC>&limit=20' \
  -H "Authorization: Bearer $GHL_API_TOKEN" \
  -H 'Version: 2021-07-28' \
  -H 'Accept: application/json'
```

**The `Version` header is required** — and it differs by endpoint family. Data
endpoints want `2021-07-28`; the OAuth endpoints want `v3`. Easy to get wrong.

`/oauth/location-token` needs an **Agency** token. Ours is Sub-Account level, so it
does not apply.

### The token has contacts scope only

| Endpoint                       | Result                                          |
| ------------------------------ | ----------------------------------------------- |
| `GET /contacts/`               | ✅ 200                                          |
| `GET /locations/{id}`          | ❌ 401 _token is not authorized for this scope_ |
| `GET /users/`                  | ❌ 401                                          |
| `GET /opportunities/pipelines` | ❌ 401                                          |

Only read was tested. **Write scope is unverified** — matching will need it to set a
contact id, and there are 22,865 real contacts, so check the scopes in
GHL → Settings → Private Integrations rather than testing against live data.

### Contacts

**22,865 contacts** — against 47 WL clients. Matching is the real work.

Pagination is **cursor-based**, not page numbers:

```json
"meta": {
  "total": 22865,
  "nextPageUrl": "…&startAfter=1787077671368&startAfterId=I4B54A9Du8JQZp4EPvfX",
  "currentPage": 1, "nextPage": 2
}
```

`startAfter` (a timestamp) and `startAfterId` together — both are needed to resume.

Fields available for matching: `id`, `email`, `phone`, `firstName`, `lastName`,
`dateOfBirth`, `tags`, `dateAdded`, `dateUpdated`, `customFields`, plus address
fields. Phones are in the same `+1…` shape WL uses.

One observed contact carried `tags: ["closed","wellness member"]` — WL members
appear to be tagged, which may help matching.

### What a contact actually carries — measured over 1,098 stored searches

Measured 26–27 Aug 2026 from `raw_ghl`, not from the docs. 1,098 searches, all
`/contacts/search`, all HTTP 200. Payload has exactly three top-level keys:
`total`, `traceId`, `contacts`. 325 contact objects, 307 of them distinct, across
506 clients searched.

A contact object has **38 keys**. `customFields` and `tags` were present on
**325 of 325** — always arrays, never absent.

**`customFields` is sparse, and only three fields exist.**

|                                                 |                                                       |
| ----------------------------------------------- | ----------------------------------------------------- |
| Contacts with an **empty** `customFields` array | **254 of 325 (78%)**                                  |
| Distinct field ids in the whole location's data | **3**                                                 |
| Shape                                           | `[{id, value}]`, `value` always a string in this data |

| Field id               | Contacts | Values                                                   |
| ---------------------- | -------- | -------------------------------------------------------- |
| `ibhlYPvuAeAA3N8iJqv6` | 54       | `DJ`, `PIANO`, `LIVE SOUND`, `VOICE`, `MUSIC PRODUCTION` |
| `7NBvgQs2s08waeVnsl6J` | 21       | 20 distinct, 9–190 chars — free text                     |
| `f48pVfYaewIDJl35G1X1` | 2        | 1 distinct, 12 chars                                     |

**The contact response carries field ids, never field names.** The mapping is
`GET /locations/{locationId}/customFields`, and that is in the 401 list above —
this token has contacts scope only. So a stored field can be reported but not
labelled until either the client says what it is, or the token gains
`locations.readonly`. Guessing from the values is exactly the trap: the first one
_reads_ like a programme, which is what makes a wrong name believable.

**`tags` is a flat array of lowercase strings.** 44 distinct; 1–11 per contact, 2
typical. The mix matters more than the count — program codes sit next to
operational state:

`wellness member` 167 · `closed` 164 · `wellness retention` 71 · `clf` 56 ·
`sdc` 48 · `hlf` 48 · `wlf` 42 · `lead reactivation` 32 · then `nl stage 1/2/3`,
`appointment no show`, `missed incoming call`, `power dialer clean up`,
`mal inbox`, `no phone number`, `no email`, `dnd`, `bad email`, `disqualified lead`.

Two consequences recorded in [DATA-MODEL.md](DATA-MODEL.md): a stored tag set must
**replace** rather than merge, because GoHighLevel retires these; and the tag set
must never be exposed to the client it describes.

### The Version header: `2021-07-28` works, the docs now say `v3`

`GHL_API_VERSION` is `2021-07-28` and every measured call above succeeded with it.
But the current marketplace docs show `Version: v3` on `/contacts/search`,
`/contacts/{id}` and `/locations/{id}/customFields`, and there is now a page
titled "Contacts API v3" — so there appear to be two generations live.

**Not measured.** Nothing here has been retried with `v3`, so this is a flag, not
a finding. The header is configuration (`GHL_API_VERSION`), so testing it costs an
env change rather than a code change.

### GHL always returns a trace id

```json
"traceId": "cdbc99cb-68d5-4250-8213-06fceb309aa4"
```

A real UUID, on every response — unlike WL's `k_log`. Worth storing and quoting on
a support ticket.

## `/v1/report/query` — the only endpoint that lists clients

Measured 26 Aug 2026. `cid_report` 689 is WL's "Client List". It agrees with the
portal exactly: **517 activated clients**, and all twelve client-type tiles match
one for one. 1,285 across every status.

### `o_member_status` only distinguishes ACTIVATED, and the row carries no status

Measured 26 Aug 2026, full paged counts:

| `o_member_status` | Distinct clients                      |
| ----------------- | ------------------------------------- |
| `[]` (empty)      | **1,285** — every status              |
| `[3]`             | **517** — the portal's "Activated"    |
| `[1]`             | 1,285 — **ignored**, returns everyone |
| `[2]`             | 1,285 — **ignored**, returns everyone |

So `[3]` is the only value that restricts; WL treats any other code as no filter.
And the report ROW has no activated/deactivated field — only a client _type_ label
(`text_client_type`, e.g. "Cancelled Client"), which is **not** the status: "Inactive
Client" and "SDC Client" appear among the activated 517 _and_ among the deactivated
remainder. Consequence for the sync: to know each client's activation we fetch `[3]`
(the activated set) and `[]` (everyone), and tag `person.is_active` by membership —
there is no single-call way to get status per row. See migration 0027.

### It is asynchronous, and it fails silently

The response is `status: "ok"` with `a_row: []` while the report is still being
built. The only thing that says so is `id_report_status`:

| `id_report_status` | WL's meaning (Support, Oct 2026)              | What we observed                                                                                              |
| ------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `1`                | Queued — waiting to generate                  | not seen yet                                                                                                  |
| `2`                | Generating — in progress, data may be partial | `dtu_complete` null. **The rows are meaningless, not empty.** We called this "queued" until WL said otherwise |
| `3`                | Ready — generation complete                   | `dtu_complete` set. Zero rows now genuinely means nobody                                                      |

WL says higher values exist internally for report lifecycle management and
"shouldn't surface in normal use". The code needs no change for any of this:
ready is `3` **and** `dtu_complete`, and everything else is "not yet".

Error values, as WL Support explained them:

| `status`         | Cause                                 | What to do                                                                                                                                    |
| ---------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `offset-large`   | `i_offset` above **100,000**          | narrow the date range or filters. The full transaction history is 34,255 rows (Oct 2026), about a third of the way there                      |
| `sort-invalid`   | a non-zero `i_limit` with no `s_sort` | always send `s_sort`                                                                                                                          |
| `refresh-active` | WL could not reproduce it             | **reproduced 1 Oct 2026**: `is_refresh: 1` while that filter's build is already generating (see the transaction-report section). Poll instead |

A filter matching nobody and a filter matching 229 people **both** returned 0
rows on the first call and differed only on the second. Trusting the first answer
stores zero clients and reports a clean run — the worst kind of failure, because
it looks like success. WL caches per filter, so any change to `json_filter`
starts a new report and its first call is always queued.

Only the FIRST call may set `is_refresh: 1`. Setting it on every poll restarts
the report and the loop never converges.

**We poll ACROSS queue invocations, not in a sleep loop.** A build can take longer
than the 60s function budget, and a worker sleeping through it is a worker doing
nothing while the clock runs out. So the client-list pass is a state machine
(`src/sync/pass.ts` `clientListReportStep`): it sends `is_refresh: 1` once, saves a
handle in `sync_job_state` BEFORE polling, then each later invocation sends
`is_refresh: 0` once and `defer`s on a 5/10/20/30s backoff if still building. A
crash mid-poll resumes from the saved handle (the filter is deterministic, so the
same build is read, not regenerated); a build past a 10-minute deadline is
abandoned and restarted.

### `o_date` is mandatory, and it excludes without saying so

Omitting it is rejected outright (`end-date-not-set`), so there is no "no date
filter" option. And `id_report_date: 4` means **client since date**, so the
window silently drops anyone who joined outside it.

**Measured: `2010-01-01 .. 2026-12-31` returned 516 activated clients where the
portal shows 517.** One client, joined before 2010, missing with no error of any
kind. The window we send is therefore `1900-01-01 .. 2100-12-31` — the only way
to say "everyone" is to name a range nobody can fall outside.

### Rows are positional, and some column ids are business configuration

`a_row` holds bare arrays; the column ids are in `a_field`, and the order comes
from how the report is configured in the portal. Some ids are this business's own
— `field-custom-378723`, `field-custom-373189`, `field-custom-879703`.

Map by field **name**, never by index. Reading `row[5]` because email sits there
today would write phone numbers into the email column the first time somebody
adds a column in the WL UI. Nothing we read is a `field-custom-*`, so
reconfiguring those cannot break the sync.

Mapping was confirmed by joining 25 API rows against the portal's own CSV export
of the same 25 clients: **23 of 26 CSV columns matched on all 25 rows**; the
other three are blank for all 25, so there was nothing to compare. The portal's
"Client" column is `field-general-2.text_name` + `field-general-1` joined, in
that order. `o_note.text_note_list` matches too — the API carries slightly MORE
text than the CSV export, which truncates.

### The profile note: two flat columns, a whole HTML document, no author or date (probed live 19 Oct 2026)

Probed for one client whose portal profile shows a single note ("$15 VIP
Discount Monthly", "Added by <staff member> on May 28, 2025"). `o_note` is not
an object in the row — `a_field` names two flat columns:

| Field id                | Value for that client                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------- |
| `o_note.has_note`       | `true`                                                                                                  |
| `o_note.text_note_list` | `"<!DOCTYPE html>\n<html>\n<head>\n</head>\n<body>\n<p>$15 VIP Discount Monthly</p>\n</body>\n</html>"` |

- **Always a full HTML document**, never plain text. 260 of 524 activated clients
  have a note; 81 of those are rich — `<ul>`/`<li>`, `<br />`, `&nbsp;`, Gmail
  `<div class="gmail_default">` from a pasted email.
- **A string, despite the `_list` name**, on all 260 — and it IS a list. Several
  notes on one profile are joined with `", "` into that one string (measured
  28 Oct 2026: 164 of 339 clients have several, 676 notes; e.g. uid `57075204`'s
  two notes, "Added by … on Apr 8, 2026" and "… on Mar 2, 2026" in the portal,
  arrive as `<!DOCTYPE html>…</html>, <!DOCTYPE html>…</html>`). The newest note
  comes first, the order the portal lists them. Each HTML note is a whole
  document, so `</html>, ` is an unambiguous boundary. Older plain-text notes come
  after all the HTML ones (never before, 0 cases), and 29 plain-text tails contain
  `", "` — a join or a comma in the text, not decidable. The sync splits only at
  `</html>, ` (`0068`).
- **No author, no date.** None of the 38 columns carries either. `o_since_date.*`
  is the client's join date, not the note's.
- `a_dynamic` has no entry mentioning a note.

**`/v1/report/data`'s `s_note` is not this.** The documented report-data endpoint
(`id_report=33`, 256 rows) has an `s_note` key on every row — and it was `""` on
all 256, including the same client. Its `__a_message` carries the string "Note
with no text", which is why `wl_client_note.note_html` may be null.

No other documented endpoint mentions notes: none of the 69 in the API index.

Stored by `0064` in `wl_client_note`; see DATA-MODEL.

### Teachers

`k_login_type` `1260510` is "Staff Client Profile" — **25 activated**, exactly
what the portal shows, and the same 25 names.

`docs/DATA-MODEL.md` previously recorded this approach as rejected: _"47 clients
carry it; only 20 are staff"_. That measurement was over **every status**, where
the count is indeed 47. On activated clients it is 25. The old finding was not
wrong, it was counting a different population.

### `a_dynamic` decodes the column ids, and WL's own titles confirm the mapping

The response carries `a_dynamic`: one entry per configured column, with
`text_title`, `text_title_export`, `a_type` and the `is_dynamic` / `is_export` /
`is_show` / `is_store` / `is_order` flags. It is how to decode a `field-*` id
without guessing, and it confirmed every mapping independently of the CSV:

| Field id                             | WL's own `text_title`            |
| ------------------------------------ | -------------------------------- |
| `field-general-1`                    | Last Name                        |
| `field-general-2`                    | First Name                       |
| `field-general-3`                    | **Username**                     |
| `field-general-4`                    | Phone Number                     |
| `field-general-5`                    | Home Phone Number                |
| `field-general-6`                    | Work Phone Number                |
| `field-general-7`                    | Date of Birth                    |
| `field-general-8`                    | Gender                           |
| `field-general-9` / `-city` / `-zip` | Address / City / ZIP-Postal Code |
| `field-general-11`                   | **Client ID**                    |
| `field-general-12`                   | Referred by                      |
| `field-general-14`                   | Status                           |
| `field-general-15`                   | Time Zone                        |

Two of those are worth stating out loud.

`field-general-3` is titled **Username**, not Email — but the values are email
addresses and matched the CSV's "Email" column on all 25 rows. In WL the username
IS the email, so mapping it to `person.email` is right; the title is not.

`field-general-11` is titled **Client ID**, which is exactly what DATA-MODEL warns
about: the WL UI's "Client ID #" is `text_member`, a different identifier from
`uid`. Mapped accordingly.

We still map by field **id** rather than by title. Titles are business-editable
and localisable; the `field-general-*` ids are WL's own. `a_dynamic` is the
decoder ring, not the key.

### What the official documentation does not say

https://apidoc.wellnessliving.io/v1reportquery-28700318e0 documents every request
field and the `a_dynamic` map. It says **nothing** about:

- the endpoint being asynchronous — no mention of `id_report_status`,
  `dtu_queue`, `dtu_start`, `dtu_complete`, `s_report`, `i_cas_change`
- what the `id_report_date` values mean
- what the member-status codes are

All three were established by measurement, and all three decide whether a sync
returns the right people or silently returns none. `/v1/report/data` is a
**different** endpoint (GET, `id_report` rather than `cid_report`) and is not what
we use.

### The report lifecycle, confirmed by WL Support (31 Aug 2026)

Support named five states:

| State      | Meaning                                                        |
| ---------- | -------------------------------------------------------------- |
| Generating | being generated                                                |
| Saving     | data generated, **file still being written — not retrievable** |
| Completed  | ready                                                          |
| Cancelled  | generation stopped                                             |
| Error      | generation finished with errors                                |

> "For 'is it ready to retrieve', the reliable check is status = Completed **with
> the result/download link populated**. Saving is an intermediate state, so don't
> treat it as ready."

**They gave names; the API answers with integers.** Only `2` (in flight) and `3`
(done) have ever been observed — 44 of 44 stored payloads are `3`, every one with
`dtu_complete` set and `text_error` empty. **Which number is Cancelled and which
is Error is not known**, and `src/wl/report.ts` deliberately does not guess:

- **ready** = `id_report_status = 3` **and** `dtu_complete` set. Two signals, which
  is Support's rule stated in the fields this endpoint actually returns. Status
  alone is exactly the Saving trap.
- **failed** = `text_error` non-empty. A field WL really sends, so an errored
  report is caught without inventing a status mapping. Checked first: a report
  that finished with errors is finished, and polling on would burn the budget and
  then blame a timeout.
- **anything else** = keep waiting, and when the polls run out the error names the
  last `id_report_status`, whether `dtu_complete` was set, and any `text_error`.
  An unmapped Cancelled or Error still ends in a timeout — but a diagnosable one.

Also confirmed, and it is why `requestReport` and `pollReport` are separate:

> "re-running a report reuses the same handle but resets it to a generating state"

`is_refresh: 1` goes out **once**; every poll and every page read uses
`is_refresh: 0`. Refreshing per page would throw away the finished build and
restart it.

And: "generated reports are cleaned up after a period, so the handle isn't valid
indefinitely." We re-request per run, so nothing depends on a handle surviving.

**Still open.** Support says there are TWO All Clients reports — one that requires
filters, and a batch one that works off a date range without them — and that the
batch one is right for a bulk pull. We call `cid_report` **689**, which requires
`o_date` and accepts empty filters, so it behaves like the batch one. That is
inference, not confirmation.

## The two transaction reports — cid 739 and 799

Measured live against dev on **17 Sep 2026**, after WL's integrations team named
them. Both work. `POST /v1/report/query`, the same endpoint as the client list.

|                                                                              | 739 "All Transactions (Item View)"                                                   | 799 "All Transactions (Payment View)" |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------- |
| Fields in `a_field`                                                          | **141**                                                                              | **140**                               |
| Rows, 2025 only                                                              | 1,934                                                                                | 2,160                                 |
| Rows, `1980-01-01 .. today`, **Cash mode** (no accounting key — see below)   | 10,913                                                                               | 10,196                                |
| Rows, `1980-01-01 .. 2026-09-09`, **Accrual and cash** (measured 1 Oct 2026) | **34,255**                                                                           | —                                     |
| Pages at `i_limit` 1000                                                      | 11 (Cash) · **35** (Accrual and cash)                                                | 11 (Cash)                             |
| Build time, full history                                                     | **90s** (27 polls) in Cash mode; a full Accrual-and-cash build plus read took ~4 min | ~60s                                  |
| Build time, a 7-day window                                                   | **6s** (2 polls)                                                                     | —                                     |
| Page read time                                                               | 2–4s                                                                                 | **8–11s**                             |
| Earliest row                                                                 | 2020-09-14                                                                           | 2021-06-09                            |

### `i_limit` 1000 works, and `s_report` is stable across pages

Eleven pages of 1000 on each report returned the **same `s_report`** hash
throughout — which is what proves paging reads one build rather than restarting
it. 500 works too (22 pages on 739). `s_report` is a hash of the filter:
`7dd911f0…` for 2025 on 739, a different hash for a different window.

### ⚠ The filter is TWO keys — without the second, 42% of the money is missing

```
json_filter {
  "o_date": { "dl_start": "1980-01-01", "dl_end": "2026-09-17" },
  "o_purchase_accrual_cash": 3
}
```

This section said "ONE key" from 17 Sep to 1 Oct 2026, and it was wrong.
`o_purchase_accrual_cash` is the portal's **Accounting method** selector. WL
Support (Danial, Oct 2026) gave the values:

| Value | Means                                                                                      |
| ----- | ------------------------------------------------------------------------------------------ |
| 1     | Accrual — account balance / gift card purchases only                                       |
| 2     | Cash — cash and other real-money methods. **This is what you get when the key is omitted** |
| 3     | Accrual and cash — everything; matches the portal's "Accrual and cash"                     |

**What leaving it out cost, and how it looked.** Every sale settled from a
client's account balance was dropped. This business bills its monthly
auto-renewals from account balances, so that was not an edge case. It was found by
reconciling against a portal CSV export, not by any error. The misleading part:
a **failed** card attempt (no money moved) was returned, while a **successful**
account debit was not, so it looked like a keying bug rather than a filter.
Seventeen guessed filter keys changed nothing, because **WL accepts unknown
`json_filter` keys and silently ignores them**. A guessed key that "made no
difference" therefore proves nothing.

**Measured 1 Oct 2026, mode 3 against the portal:**

|                                         | API, key omitted        | API, key = 3                            | Portal (Accrual and cash)  |
| --------------------------------------- | ----------------------- | --------------------------------------- | -------------------------- |
| 739, 1 Jan 2025: net sales / total paid | $12,087.50 / $12,027.50 | **$13,738.50 / $13,738.50**             | $13,738.50 / $13,738.50    |
| 799, 1 Jan 2025: rows                   | 54                      | **62** (8 "Account Debited", $1,711.00) | 57 transactions + 5 failed |
| 739, full history to 9 Sep 2026: rows   | 10,851                  | **34,255** (22,150 paid by Account)     | —                          |
| 739, full history: total paid           | $2,964,730.92           | **$5,243,133.68**                       | $5,243,133.68              |
| 739, full history: sales tax            | $148.05                 | **$177.45**                             | $177.45                    |

Total paid and tax match **to the cent** over the full history, so mode 3
returns every row the portal has. Mode 3 also returns every account-settled row
with a `k_pay_transaction`, so the 799 writer drops nothing.

**The portal's tiles are not plain sums of the obvious column.** Worked out on
1 Oct 2026 from the raw rows, every rule below reproduces the portal to the cent
except where marked:

| Tile                         | 739 Item View                                                                                                                                                      | 799 Transaction View                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| Items / Transactions         | `i_quantity`, status 2 only, without the 664 manual account adjustments (`m_total_paid` null): **32,149 against the portal's 32,169**, the one tile still 20 short | rows, without status 3 (failed)                              |
| Total Net Sales              | **`o_net_sale.m_amount`**, all rows. `m_net_sale` is $47,592.09 over (next section)                                                                                | `m_net_sale`, without status 3                               |
| Sales Tax                    | `m_total_tax`, all rows                                                                                                                                            | `m_total_tax`, all rows                                      |
| Failed Transactions / Amount | —                                                                                                                                                                  | status 3 rows; their `m_total_paid`                          |
| Total Paid                   | `m_total_paid`, all rows                                                                                                                                           | **`o_total_paid.m_amount`**, without status 3 (next section) |
| Total Accounts Balance       | `m_account_change`, without status 12                                                                                                                              | `m_account_change`, all rows                                 |

On 739 the full history to 9 Sep 2026 matched on all five tiles but items. On 799
the rules were proven on 1 Jan 2025 (all seven tiles) and by the CSV
reconciliation below; the portal's own full-history 799 tiles were not captured.

The status codes, as 799's `o_payment_status.text_status` labels them: **2**
Successful / Account Debited / Account Credited, **3** Failed, **4** Fully
Refunded / Full Refund / Partial Refund, **7** Partially Refunded / Partial
Refund, **12** Voided. On 739 the item count leaves out sales later refunded
(status 4 and 7, `is_refund_transaction` false) while their money stays in net
sales: that is the 2 missing items on 1 Jan 2025.

### ⚠ The plain `m_*` column and its `o_*` object can disagree — the portal shows the `o_*`

A money cell arrives twice: a plain column (`m_net_sale`, `m_total_paid`) and an
`o_*` object the portal draws the cell from (`o_net_sale`, `o_total_paid`, with
`m_amount`, `k_currency`, `k_pay_transaction`, `show_empty`, `text_note`). The
portal, its CSV export and its tiles show **`o_*.m_amount`**. Neither is
documented; this is measured:

| Field pair                               | Report | Disagree on   | What the rows are                                                                                                                |
| ---------------------------------------- | ------ | ------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `m_net_sale` / `o_net_sale.m_amount`     | 739    | 110 of 34,255 | all **Account Payments**: the portal shows the amount paid ($1,346.15) where `m_net_sale` says $1,863.90                         |
| `m_total_paid` / `o_total_paid.m_amount` | 799    | 16 of 33,064  | all **Account Adjustment / Account Credited**, Mar–Apr 2026: `m_total_paid` null, `o_total_paid.m_amount` set, $11,648.40 in all |
| `o_total_paid.m_amount`                  | 739    | —             | null on every row; `m_total_paid` is the only paid value and matches the portal                                                  |
| `o_net_sale`                             | 799    | —             | not in the report at all                                                                                                         |

The likely reading of the 799 case: an account credit moves no money in (so the
plain column is empty), and the object carries a `k_pay_transaction` the portal
shows the amount of. That is inference from the field contents, not WL's word.
Both values are stored (0052, DATA-MODEL.md).

**Changing the accounting mode changes values on rows already seen.** 282 of the
10,851 Cash-mode rows came back different under mode 3. On 164 of them,
`m_total_paid` and `m_transaction_balance` now include the account-paid share of
a split payment ($205.00 → $230.00). On 45, `m_net_sale` moved ($280.00 → $0.00).
73 have no counterpart by WL key at all. Row identity is a hash of the stored
values (DATA-MODEL.md), so a table filled in Cash mode must be **emptied and
reloaded**, not refreshed. An upsert would store each changed row a second time.

### The rest of the filter

- Omit `o_date` → `end-date-not-set`. There is no "everything" mode.
- `id_report_date` is **not** required here. On the client list it is, and it
  means CLIENT SINCE date; on these it is the transaction date and needs no code.
- **A bare `YYYY-MM-DD` is accepted.** This is the opposite of the `dt_date`
  trap: `dl_` is a local date and wants no time component.
- `json_filter` may be sent as an **object or a JSON string** — both produced the
  identical `s_report`, so WL normalises it. We send the object.

### It filters the TRANSACTION date, not the purchase date

One 799 row: `dtu_purchase_start` 2024-04-18, `o_date.dtu_date` 2025-05-13, and
it appeared in a 2025-only window. So a windowed daily read means what it says,
and a payment for an old purchase is not missed.

### ⚠ A QUEUED BUILD RETURNS ROWS — and the client list does not

This is the one that would have cost a week. On the client list (cid 689), a
report still building answers `a_row: []`; the danger there is reading an empty
list as "no clients". On **739 and 799 a queued build answered with 50 rows** —
the _previous_ build's.

So on these reports "the response has rows" is evidence of nothing at all. A
reader that trusted it would store last week's money as this week's and report a
clean run. Readiness is still the two-signal test — `id_report_status = 3` **and**
`dtu_complete` set — and `src/wl/report.ts` now refuses outright to return a
page read from an unfinished build.

The envelope also carries `a_stale` and `a_warning`; both were empty arrays on
every observed response, including the queued ones, so neither is usable as the
staleness signal.

### WL publishes no unique row key for either report

`k_pay_transaction` is **null on 10,838 of 10,913** item-view rows. Every
candidate key built from the columns WL does publish collapses a sale row
together with its later refund row — same item key, opposite sign, different
date. The measurement table and what we do instead are in
[DATA-MODEL.md](DATA-MODEL.md) ("The row identity is a hash").

Also worth knowing: **649 rows of the payment report are byte-identical to
another row** across all 140 fields, and half of the repeat groups are
non-adjacent in report order — so they cannot be separated by sorting either.

### Values arrive as WL's usual strings, with one extra shape

Money is quoted and sometimes four-decimal: `"239.00"`, `"239.0000"`,
`"0.0000"`, and negative on a refund (`"-500.00"`). Keys are quoted
(`"180910254"`). And sort helper fields are **NUL-padded** —
`"alison steele\u0000"` — which Postgres rejects inside `text`, so the writer
strips it.

**`jsonb` rejects it too, so it is stripped from the raw payload as well.**
Stripping only the typed rows was not enough: `raw_wl` is written first, and on
1 Oct 2026 that insert failed `tx_payment_sync` on page 0 with `22P05:
unsupported Unicode escape sequence`, so no typed row was ever reached.
`stripNul()` in `writer.ts` removes the NUL byte from every string and key before
any `raw_wl` insert. It is the only change the raw store makes to what WL
sent, because the alternative is storing nothing.

The item title arrives nested rather than as a plain column:
`o_purchase_item_title_link.a_item[0].text_title`, e.g. "Monthly Subscription -
45 Minutes".

### Every `json_filter` key both reports accept (WL Support, Oct 2026)

Beyond `o_date` and `o_purchase_accrual_cash`. Each takes the shape the matching
portal filter uses: one id, a list of ids, or a small object for a range. **None
of these is sent today.** They are listed so the next one is not guessed at, since
an unknown key is silently ignored.

| Key                                                                                                                    | Filters by                                      |
| ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `o_payment_method`                                                                                                     | payment method                                  |
| `o_payment_status`                                                                                                     | transaction status                              |
| `o_purchase_location`                                                                                                  | location                                        |
| `o_purchase_source`                                                                                                    | booking source (web / mobile)                   |
| `o_purchase_tag`                                                                                                       | revenue category                                |
| `o_search`                                                                                                             | free text: client, item or purchase id          |
| `o_discount_apply` / `o_discount_code`                                                                                 | whether a discount applied / which codes        |
| `o_introductory`                                                                                                       | introductory offers                             |
| `o_member_group`                                                                                                       | client group                                    |
| `o_card_system`                                                                                                        | credit card type                                |
| `o_payment_frequency`                                                                                                  | one-time vs recurring                           |
| `o_purchase_option_account` / `_appointment` / `_class` / `_deal` / `_gym_visit` / `_package` / `_resource` / `_video` | purchase-option category                        |
| `o_purchase_other`                                                                                                     | plain-text purchases, tips, manual transactions |
| `o_purchase_owner`                                                                                                     | client vs money-owner in the client column      |
| `o_purchase_renew`                                                                                                     | auto-renew purchases                            |
| `o_purchase_tax_list`                                                                                                  | specific taxes                                  |
| `o_sale_deposit`                                                                                                       | deposit sales                                   |
| `o_shop_product`                                                                                                       | specific products                               |
| `o_coupon`                                                                                                             | gift card purchases                             |

### ⚠ One large read of 799 returns repeated rows and drops real ones

Measured 1 Oct 2026, 799, `1980-01-01 .. 2026-09-09`, Accrual and cash, read at
`i_limit` 1000. **Pages at `i_offset` 15000 and 16000 returned 698 and 666 rows
already returned on earlier pages, and 1,364 real rows never came back.** The row
count still looked right (33,433), because each repeat took a real row's place.
Read twice: identical both times, and all 34 pages carried the **same**
`s_report` and `dtu_complete`, so this is not a rebuild mid-read. It is how WL
pages this build.

The same report read **one calendar year at a time** was clean: every year one
build, no repeated row, 33,431 rows in all, and every row of the portal's CSV
exports present (below). 739's full-history read had no repeated page.

Nothing in the response marks it. Sorting is `k_pay_transaction`, which is null
on 654 rows and repeated on others, so an unstable sort over ties is a plausible
cause, but that is a guess. **The sync's first load reads 799 as one window**, so
it would store exactly this. Not fixed yet; STATUS.md has it.

### `refresh-active` — reproduced

WL Support could not reproduce it (table above). It is: `is_refresh: 1` sent for
a filter whose build is **already generating**. Seen twice on 1 Oct 2026, both
times because the same filter had just been requested elsewhere (Postman, or a
previous call). The message is "Refreshing of the report may not be queried
while the report is being generated", with `sField: is_refresh`. The right
response is to poll with `is_refresh: 0`. The client treats it as permanent
today.

### Reconciled against the portal's CSV exports, row by row (1 Oct 2026)

799 Transaction View, Accrual and cash, one API read per export, every row
matched one-to-one on date and minute, client, total paid, status, items and
method. Subtotal, net sales, tax, purchase total, paid, account change, status,
method, items and revenue category then compared on every pair:

| Export                   | Rows  | Result                                                                   |
| ------------------------ | ----- | ------------------------------------------------------------------------ |
| 14 Sep 2020 – 1 May 2021 | 980   | every row and column matches                                             |
| 1 May – 31 Dec 2021      | 2,223 | every row and column matches                                             |
| 2022                     | 4,381 | every row and column matches                                             |
| 2023                     | 6,096 | every row and column matches                                             |
| 2024                     | 6,778 | every row and column matches                                             |
| 2025                     | 7,525 | every row and column matches                                             |
| 2026 to 1 Oct            | 6,047 | every row matches; Total Paid only via `o_total_paid.m_amount` (16 rows) |

The CSV columns, as fields: Subtotal = `m_sale` (not `m_amount`, the unit price),
Total Net Sales = `m_net_sale`, Purchase Total = `m_total_amount`, Total Paid =
`o_total_paid.m_amount`, Account Change = `m_account_change`, Payment Status =
`o_payment_status.text_status`, Revenue Category = `o_revenue_category.a_item` (on
799; 739 has `text_revenue_category`). The earliest row is **14 Sep 2020** on both
reports; the 17 Dec 2020 the one-window read showed was the defect above.

### What is still unknown about these two

- The last **20 items** of the portal's full-history "Net Items Sold" on 739
  (32,169 against 32,149). Every other tile matches; a per-year portal figure or
  the full Item View CSV would locate them.
- What `o_total_paid.m_amount` means on an Account Credited row, and why
  `m_total_paid` is null there - asked of nobody yet.
- Why one large 799 read repeats rows at offsets 15000-16999 (section above).
- Whether the item report now covers **every** purchase item. In Cash mode it
  could not (10,913 rows against 20,561 stored purchase items). In Accrual and
  cash it returns 34,255 rows, more than `purchase_item` holds, but nobody has
  matched the two item by item.
- Whether 1000 is the maximum `i_limit`. 500 and 1000 behave the same; **5000
  answers HTTP 502** (measured during the Sep 2026 reconciliation). Anything in
  between is untested.
- Whether there is a limit on concurrent report builds, or a rate limit on
  `/v1/report/query` — asked, not yet answered.
