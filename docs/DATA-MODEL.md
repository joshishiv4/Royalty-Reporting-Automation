# Data model

**41 tables and 19 views** on Supabase — counted from the migrations on 23 Sep 2026.
The number has now drifted twice: it was six tables behind in Aug 2026, and by
Sep 2026 it had gone five tables and three views behind again, `identity`, `student`
and `teacher` included. Counting it is two shell commands over
`supabase/migrations/`; guessing it is how it got wrong both times.

Every design decision below came from calling the live API, and the evidence is
quoted so a future reader can check it rather than trust it.

Structure and module map: [ARCHITECTURE.md](ARCHITECTURE.md).
API findings behind these choices: [WL-API-NOTES.md](WL-API-NOTES.md).

## Layout

```
app/        the portal owns these. No WellnessLiving key appears on any of
            them - those live on identity and the three link tables, which
            are the translation.
  people      identity, student, teacher
  schedule    cohort, class_session, class_session_teacher
              attendance_record
  provenance  cohort_link, session_link, attendance_link
  tenancy     organization, organization_membership
  portal      creation

public/     the WellnessLiving mirror the sync writes, plus the control plane.
  people      person, lead
                     views: client, active_client, wl_teacher
  money       location, service, purchase, purchase_item,
              purchase_payment, purchase_account_credit,
              pay_transaction, pay_transaction_item
                     views: purchase_net, revenue_month, purchase_over_refunded
  schedule    session, session_staff, attendance
                     view: session_outcome
  staff pay   staff_pay_rate, staff_service
  reference   promotion, shop_category, service_category, login_type
                     view: unresolved_service
  ghl         ghl_contact, ghl_custom_field
                     views: client_ghl, ghl_enrichment_missing
  notes       wl_client_note   (RLS on, no policy; read only through
                     app.my_students_wl_notes() and app.my_wl_note(), 0065)
  control     sync_queue, sync_job_state, sync_run, sync_conflict
                     views: sync_queue_progress, ghl_match_progress
  raw         raw_wl, raw_ghl, raw_link
  health      views: data_health, data_health_issue,
                     customer_journey, enrollment_margin
```

Every table carries:

| Column       | Meaning                                                        |
| ------------ | -------------------------------------------------------------- |
| `id`         | a `uuid` PRIMARY KEY, defaulted (0034, 0035)                   |
| `created_at` | when the row first appeared here                               |
| `updated_at` | when it last **changed** here — maintained by trigger          |
| `synced_at`  | when it was last **read back** from the source, changed or not |

`updated_at` needs the trigger. A `default now()` fires only at INSERT, so a
column defended by a default alone reports the creation time forever and every
"what changed recently" query is quietly wrong. `synced_at` earns its place by
answering a different question: a sync that finds nothing new moves `synced_at`
and leaves `updated_at` alone, which is how "confirmed unchanged an hour ago"
differs from "nobody has looked at this in a week".

**`id` is the primary key; the natural key is still what an upsert names.**
`0034` added a `uuid id` beside every natural key and deliberately left it as
UNIQUE only. `0035` promoted it to PRIMARY KEY and kept the natural key as a
UNIQUE constraint called `<table>_natkey_unique`. Nothing about the sync
changed, and that is the point: Postgres honours `ON CONFLICT` on **any** UNIQUE
constraint, not only the primary key, so `ON CONFLICT (uid)` still resolves to
UPDATE and a re-sync still never duplicates.

Hold on to the distinction. `id` is plumbing — one uniform handle for foreign
keys, tooling and row-level APIs that do not want to know whether this table is
keyed on one `text` column or three. The source system's key is still the
**identity**, and it is still the conflict target. Keying an upsert on `id`
would mint a new row for a record WellnessLiving has already sent, every run —
which is exactly the failure `0034` was written to avoid, and why it stopped
short of promoting the column it had just added.

## People

```
person (uid PK, k_staff UNIQUE)
   ├── view client       all persons
   ├── view wl_teacher   login_type.is_teacher_type (0014; renamed by 0039)
   └── lead (uid FK, nullable)

identity (one row per human; the only table a WL key may appear on)
   ├── student  (no WL field)
   └── teacher  (no WL field)
```

### One human, one row

Every record in `/v1/staff/list` carries **both** a `k_staff` (6 digits) and a
`uid` (8 digits), and all 20 of those uids also resolve as clients via
`/v1/user`. Split across two tables those 20 humans would be counted twice in
royalties, so both ids live on the same row.

The join is free: WL puts the client `uid` directly onto the staff record, so no
matching heuristic is needed.

There is deliberately **no `is_staff` flag** — a non-null `k_staff` is the answer,
and two places holding the same fact is how they come to disagree.

### `client` and `wl_teacher` are views, not tables

The ticket asked for both separate tables _and_ a single row carrying both ids.
Those pull opposite ways; the row won, because that is the requirement with a
reason attached. The views give the names without storing anything twice.

Both use `security_invoker = on`. Without it a view runs with its owner's
privileges and reads straight past RLS on `person`.

`wl_teacher` was called `teacher` until `0039`, which renamed it to free the name
for the portal's own table. It is still the WellnessLiving-shaped projection —
`k_staff`, `is_teaching`, `service_count` — and it is what royalty reporting will
want. The `teacher` **table** is a different thing and holds no WL field at all;
see "The portal's central record" below.

### What identifies a teacher — and what did before `0014`

The live rule is `login_type.is_teacher_type`, which is `k_login_type` **1260510**
("Staff Client Profile"). Everyone else is a student. It is a business rule held as
data, confirmed by the studio 24 Aug 2026 and re-confirmed 17 Sep 2026.

**This paragraph replaces an earlier one that said the opposite.** Until `0014` a
teacher was "a person with a non-null `k_staff`", and the table below recorded why
the login type was _rejected_ — a reading that is now three migrations stale and
was still sitting here in Sep 2026, contradicting the view it describes. It is kept
rather than deleted because the measurements are real and the disagreement is the
interesting part:

| Approach                                   | Against `/v1/staff/list`                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `text_login_type = 'Staff Client Profile'` | 47 clients carry it; only 20 are staff. Over-counts by 27, under-counts by 3                      |
| Teaching flags alone                       | 6 of the 20 staff have no flags and 0 services — finance, admin, operations. They are still staff |
| Present in `/v1/staff/list`                | the authoritative list of _staff_, which is not the same question                                 |

Measured against live dev data 24 Aug 2026, the login-type rule and the flag rule
**agree on 15 of 20 people and disagree on five**: Finance Team, Admin
SpinDJAcademy, Pau Leogo and Ian Berk carry the login type with no teaching flag,
and Cameron Escovedo takes appointments under a different type. So the live rule
counts four admin and finance accounts as teachers and omits one person WL says
teaches. The studio was shown this and confirmed the rule anyway.

`is_teaching` is kept on `wl_teacher` precisely so that disagreement stays
queryable. A row where the two differ is somebody being paid who does not teach, or
teaching without being paid, and is worth a human look before it earns a royalty.

All 20 are stored, flags included, so redefining "teaches" is a `WHERE` clause
rather than a migration and a backfill.

### Two schemas, and what the boundary is actually for (0047)

`app` holds the thirteen tables the portal owns. `public` holds the twenty-eight
the sync writes. They were in one schema because the projection was built where
the mirror already was, not because anything wanted them together.

**The separation buys one concrete thing, and it is not tidiness.** PostgREST is
told which schemas to expose. With one schema, exposing the portal's tables
exposes `purchase`, `pay_transaction` and `raw_wl` beside them, and the only
thing between a misconfigured role and the money is RLS with no policies on it -
which is correct today and is one forgotten `create policy` away from not being.
With two, the mirror is not addressable at all.

**No foreign key was dropped to buy it.** A key crosses a schema perfectly well:
`app.identity.uid` still references `public.person (uid)`, `app.session_link`
still references `public.session`. So do the triggers - the projection ones stay
on `public.person`, `public.session`, `public.session_staff` and
`public.attendance` and write into `app`. Views bind to an OID rather than a
name, so nothing that selects from a moved table needed restating. An earlier
proposal paired the schema split with _"zero foreign keys across the boundary"_,
on the grounds that WellnessLiving might one day be replaced. That is a
hypothetical paid for with a guarantee needed every day, and the two decisions
are independent.

**What `SET SCHEMA` does not carry is the whole risk.** It moves a table's
indexes, constraints, keys, triggers, RLS policies and comments. It does not
touch a function body - and a plpgsql body resolves its table names when it
**runs**. So moving a table raises nothing, warns about nothing, and the break
arrives on the next INSERT as

```
relation "public.cohort_link" does not exist
```

raised inside a trigger on `public.session`, failing the sync's own write. That
is why `0047` moves the tables and re-points all fourteen projection functions
in **one file**: a database that has had the first without the second is a
database whose next sync pass dies. It is also why the completeness of that
re-point is asserted in `tests/app-schema.test.ts` rather than trusted - a
migration running cleanly proves nothing about it.

**The functions themselves stay in `public`**, as does `set_updated_at`, which
the mirror tables share. Their bodies address `app`; where they are defined is a
separate question from what they read, and keeping them in one schema is what
makes "where is this defined" answerable without a search.

### The portal's central record — `identity`, `student`, `teacher` (0039)

`person` cannot describe a student who signed up through the portal, because its
`uid` is WellnessLiving's and is `NOT NULL`. `identity` is the human that can.

```
identity (one row per human, the only table a WL key may appear on)
   ├── uid, k_staff, ghl_contact_id, k_business
   ├── auth_user_id
   ├── student_id ──▶ student   (no WL field)
   └── teacher_id ──▶ teacher   (no WL field)
```

**This is not the design rejected above.** That one was two _unlinked_ tables, and
it double-counted the 20 humans who are both staff and clients. Here the hub is the
one row per human and a role is a pointer from it, so the count cannot split. The
rejected design had no hub, which was the whole problem with it.

**The role tables hold no WellnessLiving field.** No `uid`, no `k_staff`, no
`k_login_type`. Every WL key lives on `identity`, which is the mapping table and
the only place one belongs. The portal reads `student` and never learns that
WellnessLiving exists. This is a standing rule for every owned table, not a
property of these two.

**`identity.uid` is nullable and that is the entire point.** A portal-native
student has none and never will until WL is told about them. The FK is
`ON DELETE SET NULL`, not `CASCADE`: this row carries data that has nothing to do
with WL, and losing the WL mirror must never destroy it. After the null, the
identity is simply indistinguishable from a portal-native one — no schedule, no
attendance, no purchases. Nothing in this system deletes anyway; `0027` settled
that deactivated clients stay.

**There is no `uid_detached`, and it was not an oversight.** The first draft of
`0039` carried one: the nulled `uid`, kept so that a human WL later returns
re-links by exact key rather than by a phone-and-email match that can park as
`ambiguous`. It cannot be filled. `ON DELETE SET NULL` nulls the column; a foreign
key cannot copy the value first. Filling it needs a `BEFORE DELETE` trigger on
`person`, and the rule of 17 Sep 2026 is that there is no trigger on delete.

A column that never fills is worse than a missing one: task 030 would read it, find
null, and conclude "no previous uid" when the truth is "never recorded". Dropped by
user decision, 17 Sep 2026. **The cost is that a WL re-link is now always the fuzzy
match** — recorded in task 030, not hidden here. It is affordable only because
nothing in this system deletes a `person`; if that ever changes, this decision is
the first one to revisit.

**`ghl_contact_id` is still not unique**, for the same reason it is not unique on
`person`: a family on one phone number resolves to one contact, and that is
correct.

**One role at a time, as a constraint.** The confirmed rule makes student and
teacher exclusive, so holding both is a bug rather than a case, and
`identity_one_role_check` says so. If a teacher ever enrols as a student, the
change is dropping that one constraint.

Nothing writes these tables from application code. They are maintained by trigger
from `person` — see the migration table in [ARCHITECTURE.md](ARCHITECTURE.md).

### Spin is Organization #1, not the system (0048)

Nothing here is multi-tenancy. There is no provider onboarding, no organization
switching, no second organization. `0048` makes the **first** one explicit so
that a second is an `INSERT` rather than a schema rewrite.

```
organization ──▶ organization_membership ──▶ identity   (the human)
     │
     └── organization_id on the 7 application tables
```

**Two new tables, and a column on seven. The mirror and the links get nothing.**

`k_business` was already the tenant key, and that is the problem. It sits on 23
mirror tables — 1,292 people, 44,793 sessions, 22,787 purchases — holding the
single value `334942` on every row. Promoting it is the tempting move and the
wrong one: it is WellnessLiving's business key, so a future organization's
existence would depend on it having a WellnessLiving account. WL is an
integration Organization #1 uses, not something every organization must have.
WL-shaped rows resolve through `organization.wl_k_business`, a column that is
**nullable on purpose** — an organization with no WL account is a normal row.

`cohort_link`, `session_link` and `attendance_link` carry nothing but the
provenance of one owned row. Their organization is whatever their owned row
says; a column here would be a second answer, and the two would drift.

| Table                                                                                                     | Organization comes from                     |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `student`, `teacher`, `cohort`, `class_session`, `class_session_teacher`, `attendance_record`, `creation` | `organization_id`, `NOT NULL`               |
| `identity`                                                                                                | **nothing** — see below                     |
| the three `*_link` tables                                                                                 | their owned row                             |
| every WL-shaped table                                                                                     | `k_business` → `organization.wl_k_business` |

**`identity` gets no `organization_id`.** It is the mapping row — the one table
a WL key may appear on — and it is the canonical human. The same human may later
be a participant at one provider and a teacher at another, so a column on the
human is a single-org assumption wearing a different hat. Organization and role
live together on the membership, where both can repeat.

**Membership points at `identity`, never `person`.** A naming collision worth
stating, because the wrong reading produces the wrong table: `person` is the WL
_mirror_ and its `uid` is `NOT NULL`, so a human WellnessLiving has never heard
of cannot have a row there at all. Hanging membership off `person` would mean
only people WL knows about can belong to an organization — the exact coupling
this migration removes.

### `organization_stamp()` fails loudly rather than assuming Spin

Four of the seven tables are written by the projection functions in `0042` and
`0044`, which have fourteen trigger cases passing against them. Threading an
organization through those functions would mean a new argument on every path
that resolves a teacher through `identity` or a session through `session_link`.
A `BEFORE INSERT` trigger fills the column instead, and the sync keeps working
unchanged.

It uses `select … into strict`, **not** a column default. A default would have
to name Spin, which hardcodes Organization #1 into the schema — the assumption
this migration exists to delete. `into strict` raises `NO_DATA_FOUND` with no
organization and `TOO_MANY_ROWS` with two, so the day a second organization is
created, every insert that did not choose one **fails**.

That error is the feature. It arrives at the exact moment the one-organization
assumption stops being true, instead of silently filing a second provider's
class under Spin.

`NOT NULL` is then real rather than aspirational, which is requirement 6:
ownership is written down, never inferred from a null.

### Why `0048` writes no RLS policy

`identity.auth_user_id` is **null on all 1,292 rows**, and so is
`person.auth_user_id`. Nobody has ever authenticated against this database. The
five policies `0010` wrote — on `person`, `purchase`, `purchase_item`,
`attendance`, `session` — therefore match zero rows for every caller today and
have never been exercised by a real request.

A policy written now would be written against a shape no request has ever taken.
So the tenancy tables are RLS-enabled with no policies, meaning service_role
only, and the org-scoped policies belong in the migration that also wires portal
login.

**That migration is `0053`, and all three bullets below are now done.** They are
kept rather than deleted because the reasoning is the record — the list is why
`0048` was right to write nothing, and it is also the specification `0053` was
built against. `0053` adds a fourth thing this list did not anticipate: the
`SELECT` grants, without which a policy answers `permission denied` rather than
an empty set.

What that migration needed:

- **One auth anchor, not two.** `person.auth_user_id` and `identity.auth_user_id`
  both exist and both are empty. `identity` is the correct one — it is the only
  one a portal-native human can have. `person.auth_user_id` should go, and the
  `0010` policies be rewritten through `identity`, while the cost is still zero
  rows.
- **A `security definer` helper** over `organization_membership`, so a policy
  does not join it inline on every row.
- **Raw payloads stay out.** `raw_wl` and `raw_ghl` have **no RLS enabled at
  all** — only `raw_link` does. They hold whole API responses for every client,
  so they are service_role-only by intent and should be enabled to match.

### Known gaps `0048` leaves open, deliberately

- **Membership role does not self-correct.** `0040` re-sorts a stub into
  `teacher` when their login type lands; the membership row stays
  `participant`. Making it follow is what turns membership into the source of
  truth for role, and it belongs with the migration that drops
  `identity_one_role_check` — that constraint is per-human, and role is about
  to become per-organization.
- **47 orphaned `student` rows.** `student` holds 1,292 rows but only 1,245 are
  referenced by an identity; the difference is the 47 teachers, whose student
  row was created before their login type arrived and left behind when the role
  moved. They are now stamped with an organization like everything else, which
  makes them countable but not correct.

### `text_member` is not `uid`

The WL UI shows "Client ID #" — that is `text_member`, a **different** identifier.
Observed 9 digits for one person and `""` for another, and it is only returned by
`/v1/login/search/staff-app/list`, never by `/v1/user`. Nullable, and unique only
where present.

### `is_active` is the only status WL will give us (0027)

The database stores **every** client — 1,285 across all statuses, not just the 517
the portal calls "Activated" — because a cancelled client a purchase still points
at has to resolve. `is_active` says which of them WL currently activates.

It is a **boolean, and derived from a set, not read from a field**. The client-list
report row carries a client _type_ label (`text_client_type` → `text_login_type`)
but **no status column**. And the report's `o_member_status` filter distinguishes
exactly one value: measured 26 Aug 2026, `[3]` returns the 517 activated, while
`[1]` and `[2]` are ignored and return all 1,285. So "activated" is the only status
the API can actually tell us — `is_active` is set by whether a uid appears in the
`[3]` result, and everyone else is false.

**Type is not status.** "Inactive Client" and "SDC Client" both appear among the
activated 517 _and_ among the deactivated remainder, so deriving activation from the
type label would misclassify thousands. Null means the person reached the table as a
purchase-only stub and the client-list report has not yet covered them.

### `lead`

A lead has no `uid` — it is a form submission, not an account. When it converts,
WL creates a client of type "Prospect" (`k_login_type` 1234074) and `uid` is
filled in, which is why it is a nullable column rather than a second table.

**It cannot be populated from the API today.** `/v1/lead/info` returns the form
_definition_ only, and no endpoint lists leads. The form is business-configurable
— observed 4 fields keyed 299334/299335/299332/299336 — so `k_field_map` records
which key supplied which value.

### The GoHighLevel link

Four columns on `person`, and three of them exist because one was not enough.

| Column                   | Answers                                          |
| ------------------------ | ------------------------------------------------ |
| `ghl_contact_id`         | which contact, once resolved                     |
| `ghl_match_state`        | `matched` / `ambiguous` / `unmatched` / `failed` |
| `ghl_match_attempted_at` | when we last looked                              |
| `ghl_unresolved_since`   | since when this client has had no usable link    |

`ghl_contact_id` is **deliberately not unique**. A family on one phone number
resolves several clients to the same contact: the phone search returns one
contact, so every member matches it. That is a correct result, not a collision,
and it is flagged nowhere. A unique index here would look like tidying up and
would silently break it.

The two timestamps are not redundant. `ghl_match_attempted_at` is what the
automatic pass reads — a null there means nobody has ever searched for this
client, which is the only thing that pass picks up, so a matched client cannot be
re-queried even by the weekly full refresh. But it is rewritten by every retry,
so it cannot answer "how long has this been sitting unresolved". Building the
48-hour alert on it would produce an alert that can never fire: a record
ambiguous for a month reads as two minutes old the moment somebody re-runs the
retry pass, which is worse than no alert because it reports safety.

`ghl_unresolved_since` is set on the first non-matching outcome, left alone by
every later attempt, and cleared only by an actual match. The three GoHighLevel
rows in `data_health_issue` date from it rather than `synced_at` — `synced_at`
moves on every WL sync, so `data_health.oldest` had never meant what its name
said for those rows.

`unmatched` is not an error. The person is simply not in GoHighLevel; the client
record stays complete and fully usable with the link empty, and **nothing is
created in GoHighLevel to fill the gap** — which is why `matched` always means a
contact that already existed. `ambiguous` is never auto-resolved: choosing
between candidates would put one person's royalties on another person's record.

**A crowded phone asks the email, and that is not the same as choosing.** The
match tries phone first and email second. It used to stop dead when the phone
returned more than one contact, on the reasoning that the person was already
unidentifiable. Live data said otherwise: measured 2 Sep 2026 across six people
sitting as `ambiguous`, the phone returned **2 every time** and the email
returned **exactly 1 for five of them**. The extra contact on each number is a
duplicate record in GoHighLevel — usually the same person again with no email
on it — not a second human. So a crowded phone now falls through to the email,
exactly as an empty one always did, and only an email that is itself
inconclusive leaves the row `ambiguous`.

Nothing about the no-guessing rule moved. A single email match is as strong here
as on the ordinary path, and the shared household address still returns two and
still parks. Re-running the retry after the change took **25 ambiguous rows to
4**, and the four that remain are the ones a human genuinely has to settle: two
siblings sharing one address and one handset, an organisation rather than a
person, and a client whose GoHighLevel contact carries a different address to
the one WellnessLiving holds.

### The GoHighLevel fields and tags are a table, not columns (0026)

`ghl_contact` holds one row **per contact**, and `person` joins it through the
`ghl_contact_id` it already had. No new column on `person`, and no surrogate key.

Three measured reasons, all of which point the same way:

|                                             |                                                                                                                                                                                                                                                                                           |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ghl_contact_id` is deliberately non-unique | **307 distinct contacts across 317 matched clients.** A family on one phone shares a contact, so the fields belong to the contact. On `person` the same fact would be stored in N rows, and a partial run can leave them disagreeing — the failure `is_staff` was rejected for            |
| Typed tables key on the source system's id  | `uid`, `k_purchase`, `k_service`, `k_login_type` are all `text`, and they are what an upsert names. Every base table also carries a `uuid` `id` as its PRIMARY KEY since `0035`, but that is plumbing — the natural key survives as `<table>_natkey_unique` and stays the conflict target |
| A surrogate key would hide a re-key         | With the natural key as the conflict target, a re-issued GoHighLevel id shows up as a new row and the old one ages visibly. Upserting on a `uuid` would keep pointing at a contact that no longer exists — which is why `0035` moved the primary key and left the conflict target alone   |

**The agreed field list is data, not schema — and that is what unblocked M06.**
The ticket sat open because "the agreed fields" was being modelled as columns, so
nothing could be built before the list arrived and everything would need
migrating again if it changed. Instead `ghl_contact.fields` keeps **every**
custom field the contact carried, and `ghl_custom_field.is_reported` says which
may be shown. `client_ghl` projects only those. Confirming the list is an
`UPDATE`; so is changing it.

`is_reported` defaults to false. Nothing reaches a client record until somebody
says it should — a half-right field on a client record gets believed.

**Field names are unavailable, not omitted.** The contact response carries field
**ids** only; `GET /locations/{id}/customFields` maps them to names and answers
**401** for a contacts-scope Private Integration Token. So
`ghl_custom_field.name` is nullable and arrives from the client or from a widened
token — never from a guess. Measured 26 Aug 2026: exactly three field ids exist
in this location's data, and 254 of 325 contacts carry an empty `customFields`
array.

**Tags replace, they do not merge.** 44 distinct tags observed, 1–11 per contact.
Many are operational state GoHighLevel retires — `mal inbox`, `nl stage 2`,
`power dialer clean up`. Merging would keep a tag after GoHighLevel removed it,
with nothing able to take it off again. Every fetch is kept in `raw_ghl`, so
replacing is reversible rather than lossy.

**Fetched once, never refreshed.** A client is searched exactly once; the
enrichment is parsed out of that same response, so it costs no extra API call.
`fetched_at` is therefore the date of the match, not of the data, and a tag
changed in GoHighLevel afterwards is not reflected. `stale_ghl_contact` reports
that age past `ghl_stale_after()` (30 days) — deliberately, and knowing it will
not clear while nothing refreshes. It states an age for a reader to weigh, not a
fault to chase. `missing_ghl_enrichment` is the companion that **does** clear:
linked with nothing stored, closable by re-parsing `raw_ghl` with no API call.

**RLS on, no policy.** The tag set includes `disqualified lead`, `bad email` and
`no phone number` — the studio's notes about a client, not the client's to read.
Reporting runs on the service role.

### The profile note is its own table, not a `person` column (0064)

`wl_client_note` holds the note studio staff write on a WellnessLiving profile, one
row per client, keyed by `uid` (FK to `person`, cascade). It is filled by the
client-list pass from the same report page that writes `person`, so it costs no
extra API call.

**Why not a column on `person`.** `person_self_select` (`0053`) lets a signed-in
client read their own `person` row — every column of it. The notes are the
studio's: discounts, call-back details, "INFORMED OUR RATES ARE CURRENT AND
FIRM". The same reason keeps `ghl_contact.tags` off `person`. So: **RLS on, no
policy**, and `0064` refuses to run if a policy exists.
`supabase/checks/wl_client_note_isolation.sql` proves a client who reads their own
`person` row still reads no note.

**Why not `app.teacher_note`** — the reasoning of `0064`, reversed by `0067` below.
That table is written by teachers in the portal, and a public note there is
addressed to a student who reads it. WL's staff memo would sit one visibility flag
away from the student. Once the studio decided students read their own note
(`0065`), that objection was gone, and `0067` copies the notes into it.

**HTML and text, both.** WL sends each note as a whole HTML document; 81 of 260
live notes are rich (lists, `<br />`, `&nbsp;`, pasted Gmail). `note_html` is WL's
string verbatim; `note_text` is that reduced to plain lines by `noteText` in
`src/sync/clients.ts`. Derived, so a better reduction later is a recompute from
`note_html`, not a re-fetch.

**The one place the client sync deletes.** Everywhere else, merge never clobbers:
WL's `""` is absence of evidence. `o_note.has_note: false` is not absence — it is
WL stating there is no note — so a note removed in the portal is deleted here on the
next pass. A flag that is neither true nor false leaves the row alone. Without the
delete, a removed discount note would stay in this table forever.

**No author, no date — not nullable, absent.** The portal shows who added a note and
when; no endpoint returns either (STATUS, blocked item 5). A nullable column
nothing can fill would look like missing data rather than unavailable data.

**One row per note, not per client (`0068`, 28 Oct 2026).** `0064` stored one row
per client, assuming one note per profile. WL in fact joins all of a profile's
notes into the one `text_note_list` string with `", "`, and the portal showed two
notes as one card. Measured on dev: **164 of 339 clients have several — 676 notes
in all.** Every HTML note is a whole document, so the sync splits after each
`</html>` and the `", "` that follows (`splitNotes` in `src/sync/clients.ts`).
Older plain-text notes always come after the HTML ones, and 29 such tails contain
`", "` themselves; two notes or one note with a comma cannot be told apart, so a
plain-text tail stays **one** note rather than being cut on a guess.

A note's identity is **`note_key`, a hash of its HTML** (first 32 hex of sha256,
`#n` for a repeat on one profile), unique with `uid`. A position was rejected: WL
lists the newest note first, so one new note would shift every position and every
note would look edited. `position` is kept for display order only (0 = WL's
first). An edit in WL is a new key: the old row goes, the edited one arrives.

The sync writes a page through `public.replace_wl_client_notes(uids, notes)`:
each client the page speaks for keeps exactly its notes on the page, in one call.
`has_note: false`, and WL's "Note with no text" (a true flag with an empty
body), are a client with no notes in the call, so theirs are deleted. `0068`
does **not** split existing rows itself — that needs `noteText`, and a second copy
in SQL would drift — it gives each row the key the sync would, and the next
client-list pass replaces the combined rows with their parts. Single notes keep
the same key and do not churn.

#### Shown in the portal — and the staff-only reasoning above, partly reversed (0065)

**Decided 19 Oct 2026, by the studio:** a teacher sees the note of every student
they teach, tagged with that student's name, in the Public notes view; a student
sees **their own** note ("From the studio"). Nobody else sees any. The reasoning
above assumed the notes were staff-only. The studio has decided a client may read
their own note, knowing that the 260 already written include some plainly
written for staff, and that every future note is now client-facing.

**Still no policy on the table — two `SECURITY DEFINER` functions instead.**
`app.my_students_wl_notes()` (teacher: `app.teaches_student`) and `app.my_wl_note()`
(student: `= app.current_student_id()`). Both take no argument, return only
`note_text` (and the student, for a teacher) — never `note_html`, `raw_wl_id`,
`k_business` or a date —
and walk `uid → app.identity → app.student`. Why not policies: the join crosses
`app.identity`, and a policy reading another policied table is the 42P17 recursion
`0055` already hit; and a policy grants every column of the row. `0064`'s "no
policy" check stays true, so the two functions are the only way in. Proven in
`supabase/checks/wl_client_note_portal_read.sql`.

**No date — `note_seen_at` was tried and dropped (`0066`, 28 Oct 2026).** WL gives
no written date. `0065` added `note_seen_at`: when this system first saw the note
or saw its HTML change, kept by trigger. It was never when the note was written,
and the 260 notes that existed before the first sync all shared one day. A date
that reads like "the studio wrote this then" and is not is worse than none, so
`0066` drops the column, its trigger and index, and the date from both functions.
The teacher's list is ordered by student name, since there is no honest "newest".
`created_at`/`updated_at` are not a substitute: the upsert moves `synced_at` every
pass, which fires the `updated_at` trigger. **Re-running `0065` brings the date
back** — re-run `0066` after it.

#### Into `teacher_note`, by trigger — and the two functions dropped (0067)

**Decided 28 Oct 2026, by the studio:** a WL note is a `teacher_note` row, not a
side table the portal merges. One notes table, one read path. The two `0065`
functions are dropped — kept, every note would show twice.

| WL note belongs to                                   | Becomes                                     | Author                 |
| ---------------------------------------------------- | ------------------------------------------- | ---------------------- |
| a **student** (`identity.student_id`)                | a **public** note to that student           | none — WL does not say |
| a **teacher** (`identity.teacher_id`)                | that teacher's **private** note, no student | that teacher           |
| anyone else, or several identities, or an empty note | nothing                                     | —                      |

Measured on dev, 28 Oct 2026 (before `0068` split the rows): 339 clients with a
note = 334 students and 5 teachers, every one with exactly one identity — all 339
got a link. An earlier count of "91 with no identity" was wrong: PostgREST returns
at most 1,000 rows and `identity` has more, so the lookup was truncated. The
teacher reads what staff wrote about them in WL; the studio accepted that.

**One teacher note per WL note (`0068`).** The link is keyed `(uid, note_key)`, not
`uid` alone, so a client's three WL notes are three `teacher_note` rows. It also
carries `position`, WL's display order — the one thing besides provenance WL gives
about a note, and what the portal sorts a client's notes by. `authenticated` may
read `teacher_note_id` and `position`, never `uid` or `note_key`.

**The WL key lives on a link, not on the note.** `app.teacher_note_link
(teacher_note_id, uid)` and nothing else — the `cohort_link` / `session_link` /
`attendance_link` pattern: **presence of a link is the provenance.** A `source`
column or an `is_wl_note` boolean was considered and rejected: either would sit
beside the link as a second answer, and the two could disagree. The link holds the
WL **uid**, not `wl_client_note.id`: the uid is WL's stable key, while a
`wl_client_note` row is deleted on `has_note: false` and re-created when the note
returns. For the same reason there is no foreign key to `wl_client_note`.
`authenticated` may read the link's `teacher_note_id` only — enough for the portal
to tell which notes came from WL, never the uid.

**Kept by one idempotent function.** `public.sync_wl_note_to_teacher_note(uid)`
makes the note agree with `wl_client_note`: insert (note + link), update the body,
soft-delete when the WL row goes or its text is empty, un-delete when it returns.
An `AFTER` trigger on `wl_client_note` calls it per row; the migration's backfill
calls it for every existing note, **after** creating the trigger, so nothing written
between the two is lost. It writes only on a real change, so the nightly upsert of
an unchanged note touches no `teacher_note`.

**What changed on `teacher_note`, and why:**

- `author_teacher_id` is **nullable** — WL gives no author. A null author is allowed
  only on a linked note: a deferred constraint trigger checks it at commit (deferred,
  because the note is inserted before its link). Through the API it was already
  refused, since the insert policy needs `author = current_teacher_id()`.
- A linked note is **read-only through the API**. A student's WL note fails the
  author policy by having no author; a teacher's own WL note has one, so
  `teacher_note_author_update` gained `not app.is_linked_note(id)`. Soft delete is an
  update, so that closes delete as well. **Re-running `0063` or `0056` drops this
  guard** — re-run `0067` after either.
- `0057`'s revision trigger **skips linked notes**. It writes `author_teacher_id`, NOT
  NULL on the revision, on every body change — so the first WL note staff edited
  would have failed the sync. WL is a linked note's history, not us.
- A teacher reads the linked notes of students they teach:
  `teacher_note_wl_student_select` (`public`, live, linked, `teaches_student`). Like
  every policy since `0055` it names no table; `app.is_linked_note()` is a definer
  helper for exactly that reason.

`created_at` of a WL note is when the trigger first copied it — not when it was
written, which WL does not say; the portal shows WL notes with no date (`0066`). A
person who _becomes_ a student or teacher after their note was copied gets no note
until the note text changes or `0067`'s backfill is re-run. Proven in
`supabase/checks/wl_client_note_portal_read.sql`.

## Money

```
purchase (k_purchase PK)                    ← per client, from the purchase list
   ├── purchase_item (k_purchase_item PK)   ← THE royalty row
   ├── purchase_payment                     ← a_pay_method, an array
   └── purchase_account_credit              ← a_account_rest, an array

pay_transaction      (row_hash)             ← business-wide, from WL's own reports
pay_transaction_item (row_hash)                (0038; joined on k_purchase /
                                                k_purchase_item, no FK)
```

**Two witnesses to the same money, deliberately not merged.** The `purchase`
side is assembled one client at a time from `/v1/profile/purchase/list` and
`/v1/purchase/receipt`. The `pay_transaction` side is WL's own "All Transactions"
reports, read business-wide in two calls. See "The transaction reports are a
second witness" below for why they are separate tables and what each one can
answer that the other cannot.

### The item is the row, not the purchase

One purchase carries several items. Keying on `k_purchase` would collapse them and
lose the per-item price a royalty is calculated from. Verified: `k_purchase`
143051749 holds `k_purchase_item` 147785701, and one client had 27 purchases.

### The refund is a fact about the purchase, not the item (0028)

`purchase.m_refund` is authoritative. `purchase_item.m_refund` still exists and
records what arrived, but **nothing may SUM it** — and this is not a style rule,
it was misstating revenue by five figures.

WL reports `m_refund` on `/purchase/list/element`, which is called **per item**.
Every item of a refunded purchase therefore comes back carrying the _same_
refund, and storing it per item made a sum multiply it by the item count:

```
purchase 174396118   m_total $475.00   5 items x -$380.00 = -$1,900.00   (4x)
purchase 174398437   m_total $285.00   3 items x -$190.00 =   -$570.00   (2x)
```

Measured 27 Aug 2026 across 381 refunded purchases. **52 have more than one
refunding item and all 52 carry an identical amount on every one** — not a single
case of two items differing. The test that settles it is "refund exceeds the
purchase total", which should be nearly impossible:

|                      | Purchases | Excess     |
| -------------------- | --------- | ---------- |
| Summing over items   | 38        | $17,303.50 |
| **One per purchase** | **3**     | **$63.50** |

A 273× reduction in the anomaly.

**Net revenue is `m_total + m_refund` on `purchase`** — adding, because the sign
is already negative. Read `purchase_net` or `revenue_month` and the convention is
applied once instead of per report.

Two limits worth knowing, neither fixable from what WL sends: `m_refund` carries
**no date**, so a refund lands in the original purchase's month (`dt_cancel` is a
separate fact); and `purchase.dt_add` is UTC with no local twin, so month
boundaries are UTC.

An **unpriced** purchase contributes `null`, never `0`. `purchase_net.is_priced`
says which, because counting an unread receipt as a $0 sale understates a month
without looking wrong.

### Active is a status, and the type label is not it (0027, 0028)

`person.is_active` — 517 of 1,285 clients, which agrees exactly with what the WL
portal's "All Clients" report calls Activated (measured 27 Aug 2026). Read
`active_client` for them.

**Do not filter on `text_login_type`.** Nine types appear _both_ active and
inactive:

| Type                 | Active | Not |
| -------------------- | ------ | --- |
| Cancelled Client     | **55** | 658 |
| Inactive Client      | **60** | 27  |
| SDC Client           | 200    | 7   |
| Staff Client Profile | 25     | 22  |
| Prospect             | 13     | 17  |

"Cancelled Client" holding 55 **active** clients is the whole point: the type is
what the studio filed them under, not whether WL activates them today.

### Membership state lives on the item, not on the purchase

A membership, a lesson package and a one-off appointment are all `purchase_item`
rows; what separates them is `sid_value` (`service-membership`, `service-limit`,
`class-period`, `appointment`). Hold, cancellation and renewal are therefore
per-ITEM columns, not per-purchase: one purchase can hold a membership that is on
hold beside a package that is not.

`m_refund` is stored **negative**, as WL sends it (`-280.00` live), and is null
when WL sent its no-refund marker — the string `"0"`. Null therefore means "never
refunded", which a stored `0.00` could not distinguish from "refunded nothing".

The three flags — `is_hold`, `is_cancel_pending`, `is_renew` — are `not null
default false`. WL always sends a real boolean, so `false` is an answer, and a
nullable boolean would force a three-way check on every read.

None of this is on `/v1/profile/purchase/list`, which carries eighteen identity
fields only. It comes from the element endpoint — see
[WL-API-NOTES.md](WL-API-NOTES.md).

### Money is `numeric(12,2)`

Observed verbatim from `/v1/purchase/receipt`:

```json
{
  "m_discount": "0.00",
  "m_sum": "280.00",
  "m_tax": "0.00",
  "m_tip": "0.00",
  "m_total": "280.00",
  "text_currency": "usd"
}
```

Every one is a quoted **string**. Stored at fixed precision, never float.

### Prepaid credit is a separate fact

The same receipt showed:

```json
a_pay_method   = [{"m_amount":"280.00","text_pay_method":"Account"}]
a_account_rest = [{"m_amount":"-700.00","text_method":"Account Balance"}]
```

The payment came from account credit; the −700.00 is the remaining balance, not a
payment. Folding them into one table would let a sum misstate revenue. Both are
arrays, so both are child tables — a purchase can be split across card, cash and
account in one transaction.

### Payer and recipient are both recorded

A parent buys lessons for a child: the money is the parent's, the service is the
child's. Royalty attribution follows the recipient, revenue reporting follows the
payer, so one `uid` would lose whichever question is asked second.

`payer_name` / `payer_email` / `payer_phone` are kept as printed on the receipt,
because WL returns them **without** a uid — the only record of who was billed when
the payer is not in our own table.

How each side is populated (as of 24 Aug 2026): `uid_payer` comes with the purchase
list (fetched per person, so the queried uid IS the payer); `uid_recipient` comes
from `/v1/profile/purchase/list/element`, one call per purchase **item** — the only
endpoint that says who a purchase was for (see WL-API-NOTES). Because WL's recipient
is per item and our column is per purchase, the first item fills it, an agreeing
item is a no-op, and a **disagreeing** item is parked in `sync_conflict`
(`recipient-differs-by-item`) rather than overwritten — per-purchase was chosen in
0002 and a silent overwrite would misattribute a royalty. The recipient may not be
enumerable as a client yet (no client-list endpoint), so a `person` stub
(uid + k_business only) is upserted first and the FK holds — the same
stub-don't-fail pattern locations and services use.

### The transaction reports are a second witness, not a replacement (0038)

`pay_transaction` (cid 799, one row per payment) and `pay_transaction_item`
(cid 739, one row per paid item) come from `POST /v1/report/query`. They were
added because three things they carry exist nowhere else in this database, and
one thing they do **not** carry is the reason they did not simply replace the
purchase path.

**What they add.**

| Fact                                                                              | Why it matters                                                                                                                                                      |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text_revenue_category` — e.g. "Monthly Subscriptions", "Account Payments"        | The likeliest grouping a royalty is actually billed on. M04b is blocked on "which items count and how are they grouped"; this is WL's own answer to the second half |
| A refund as its **own dated row**                                                 | `purchase.m_refund` carries no date, so a refund lands in the original purchase's month. Here it is a negative row with its own `dtu_date`                          |
| `s_batch_number`, `text_order_id`, `text_processor_reference`, `o_decline_reason` | Reconciling the studio's processor statement. No other endpoint returns any of them                                                                                 |
| `k_pay_transaction`, `o_actor`                                                    | The payment as an event, and who took it ("System" for a recurring charge)                                                                                          |

**What they cover. This changed on 1 Oct 2026.** Until then the reports were
read without `o_purchase_accrual_cash`, which WL treats as Cash mode, so every
sale settled from an account balance was missing. That gave **10,913** item rows
for all time against **20,561 `purchase_item` rows**, and this section concluded
the report "lists only items a money movement touched". The conclusion came from
a filtered population. In Accrual-and-cash mode (WL-API-NOTES.md, "The filter is
TWO keys") the item report returns **34,255** rows to 9 Sep 2026, and its total
paid matches the portal to the cent. That is more than `purchase_item` holds,
because the purchase path is bounded by the clients we can enumerate (STATUS.md,
blocker 1) and the report is not.

What is **not** known yet is whether the report is now a superset of the purchase
path. Free, comped and never-charged items may still be absent, and nobody has
matched the two item by item. Until that is measured, `purchase.m_refund` stays
authoritative for the purchase path. **The two must be reconciled before either
is used for a royalty figure, and that reconciliation is not written.**

**Rows loaded in Cash mode are not valid in Accrual-and-cash mode.** 282 of
10,851 rows return with different values: a split payment's `m_total_paid` now
includes its account-paid share. Because identity is the hash below, an upsert
would store those rows a second time. A table filled under one mode is emptied
and reloaded under the other, never refreshed in place.

### The row identity is a hash, because WL publishes none

Both reports return positional rows and **no unique row key**. Measured over
every row, on the **Cash-mode** population of 17 Sep 2026 (see above). The
conclusion stands, but the counts were not re-measured on the 34,255-row
population:

| Candidate                                        | Distinct | Rows lost |
| ------------------------------------------------ | -------- | --------- |
| 739 `k_purchase_item`                            | 8,778    | 2,135     |
| 739 `k_purchase_item + k_id + id_table`          | 10,656   | 257       |
| 739 …`+ dtu_date + m_amount`                     | 10,882   | 31        |
| 799 `k_pay_transaction`                          | 9,419    | 777       |
| 799 `k_pay_transaction + i_row_order + dtu_date` | 9,547    | 649       |

And `k_pay_transaction` is **null on 10,838 of the 10,913** item-view rows — the
column naming the transaction is absent from the report named after it.

The "duplicates" were checked rather than assumed, and they are **a sale row and
its later refund row**: same item key, opposite sign, different date. Both are
real events, so every key above is wrong by construction.

So identity is `row_hash` — sha256 over the values stored, in a fixed order,
except the two portal columns below — plus `i_occurrence`, which numbers rows
whose hashed values are identical. The hash covers the stored subset and **not** the whole row because
the whole row carries signed `url` tokens and tooltip HTML that change between
builds; hashing those would give the same transaction a new identity and insert
a second copy on every run.

`item_title` is in the hash for a measured reason: twelve repeat groups in the
item report differ in nothing else ("General credit" against "Account Payment"
on the same item key, date and amount).

**The one limit, stated plainly.** `i_occurrence` is counted within one read of
one window, so an interrupted page read restarts the count and can merge two
byte-identical rows. It can undercount a repeat, never double-count one. 649
rows of the payment report are byte-identical to another row across all 140
fields, so this is not hypothetical — it is the price of not collapsing them.

### Two money columns hold what the portal shows, beside the raw one (0052)

Each report row carries a money value twice: a plain column (`m_net_sale`,
`m_total_paid`) and an `o_*` object the portal draws the cell from (`o_net_sale`,
`o_total_paid`), whose `m_amount` is the number on screen. Where they disagree,
the portal, its CSV export and its summary tiles all show the `o_*` value. So
summing the raw column gives figures the portal never shows:

| Column                                   | Source                  | Differs from   | Where, measured 1 Oct 2026 (Accrual and cash)                                                                                                                                                                                                                                           |
| ---------------------------------------- | ----------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pay_transaction_item.m_net_sale_portal` | `o_net_sale.m_amount`   | `m_net_sale`   | 110 of 34,255 full-history rows, all **Account Payments** (a payment onto an account): the portal shows what was paid, e.g. $1,346.15 against `m_net_sale` $1,863.90. Summed: **$5,234,690.28**, the portal's "Total Net Sales" to the cent; `m_net_sale` sums to $5,282,282.37         |
| `pay_transaction.m_total_paid_portal`    | `o_total_paid.m_amount` | `m_total_paid` | 16 of 33,064 rows (14 Sep 2020 – 1 Oct 2026), all **Account Adjustment / Account Credited**, Mar–Apr 2026: `m_total_paid` is null, this carries the credited amount. Summed for 2026: $1,056,429.05, the portal CSV's Total Paid; `m_total_paid` gives $1,044,780.65 ($11,648.40 short) |

**The raw column stays, because it is not wrong.** An account credit brings no
money in, and `m_total_paid` says so. Which one a royalty is computed on is a
business decision M04b has not made; with both stored, that decision is a query
rather than a reload.

**Only the pair that differs is stored.** The payment report has no
`o_net_sale`. The item report does have `o_total_paid`, but its `m_amount` is
null on all 34,253 unique rows, so there `m_total_paid` already is the portal's
figure ($5,243,133.68, exact).

**Neither is in `row_hash`.** Rows were already stored when these were added
(775 item, 742 payment, 1 Sep – 1 Oct 2026). Hashing the new value would give
each of them a new identity, and the next read would insert a second copy. Left
out, a re-read upserts onto the stored row and fills the column, which also means
a row stored before 0052 reads **null** here until its window is read again. Two
rows that differ only in a portal amount share a hash and are numbered apart by
`i_occurrence`, kept rather than merged. `PORTAL_COLUMNS` in
`src/sync/transactions.ts` holds the rule, and a test proves a row keeps its
pre-0052 identity.

### `k_purchase` here is not a foreign key, on purpose

The reports reach transactions whose purchase the per-client path has never
listed. A FK would need a `purchase` stub with no totals, and an unpriced
purchase row enters `purchase_net` and understates a month while looking clean.
`uid_client` and `k_location` DO have FKs, filled by stub-upsert first — the same
stub-don't-fail pattern purchases.ts uses, where a stub is the key and the
business only so a later profile sync fills the rest.

## Schedule

```
session (k_period, dt_start_utc)   PK is class + date
   ├── session_staff   who taught it, with is_substitute
   └── attendance      who booked, and what became of it
```

### The key is class plus date

`k_class` 268302 is the same class every week, so it identifies the class, not the
occurrence. This is how WL itself addresses one:

```
/v1/schedule/class/view?k_class_period=18448467&dt_date=2026-08-19 00:00:00
```

### Appointments and classes share the table

To a royalty they are the same thing: someone taught, someone attended, at a time.
They differ only in which WL key names the series, so `session_kind` says which and
`k_period` holds it, with a constraint that the matching provenance column is set.

### Sessions store local time; purchases do not

WL sends both:

```json
{ "dt_date": "2026-09-07 04:00:00", "dtl_date": "2026-09-07 00:00:00", "text_timezone": "ET" }
```

Two independent reasons the local value is stored rather than derived:

1. **`"ET"` is an abbreviation, not an IANA name.** It does not say whether EST or
   EDT applied, and Postgres cannot convert with it. The local value is genuinely
   not recoverable from what WL gives us.
2. **A class is scheduled in local wall time.** "Tuesday 6pm" stays 6pm across a
   daylight-saving change while its UTC value shifts. The wall time is the fact.

Purchases keep UTC only, because a purchase is an _instant_ and an instant is
fully described by UTC.

**A rescheduled lesson has two `attendance` rows, and one is out of date** (21 Dec 2026).
The key is `(k_period, dt_start_utc, uid)`, so moving an appointment writes a second row
under the same `k_visit` and leaves the first, still marked attended. Of 11 rescheduled
lessons with a sign-off, 6 carried a date WL no longer has, and 3 of those were emailed.
`currentVisit` / `currentVisits` (`lesson-signoff.ts`) take the row whose **session** was
written last. Measured against WL on 36 rescheduled visits:

| Signal                      | Right |
| --------------------------- | ----- |
| `session.updated_at`        | 36/36 |
| `session.detail_fetched_at` | 31/36 |
| `attendance.updated_at`     | 25/36 |

The old rows are **not deleted**: other readers of `attendance`, royalties included, have
not been checked against them. Any query that reads attendance by `k_visit` with
`limit=1` has this bug.

### `wl_webhook_delivery` — which webhooks arrived (0092)

A delivery used to leave only a Vercel log line, so "did WL tell us about every lesson?"
had no answer. One row per verified delivery for our business: topic, `k_appointment`,
`uid`, outcome, reason. **Ids only** — the body's name and contact block are not kept.
**No foreign keys**: a delivery can name a lesson or student not stored yet, which is the
case most worth recording. **No CHECK on outcome**: the list lives in
`wl-webhook-record.ts`, and 0085 is what happens when it lives twice.

### What happened is `id_visit`, not `is_checkin` (0029)

`attendance.id_visit` carries WellnessLiving's own verdict, and everything else
about the outcome is derived from it.

`is_attended` used to be written from `session.is_checkin`. The API documents
`is_checkin` as _"ready to be checked in"_ / _"can't be checked in"_ — whether the
check-in button is live, not whether anybody walked in. Measured 27 Aug 2026:

|                                               |                                           |
| --------------------------------------------- | ----------------------------------------- |
| `session.is_checkin = true`                   | **0** of 4,423                            |
| `attendance.is_attended = true`               | 4 of 4,431                                |
| `is_cancelled_client` / `is_cancelled_studio` | 0 / 0                                     |
| `session_outcome`                             | 988 upcoming, 12 unknown, **0 countable** |

So the royalty attendance signal was not merely wrong, it was **empty**.

`WlVisitSid`, from `/v1/schedule/page/element`:

| Code      | Meaning                 | `is_attended` | Other                                    |
| --------- | ----------------------- | ------------- | ---------------------------------------- |
| 1 BOOK    | reserved, not yet       | **null**      |                                          |
| 2 WAIT    | wait list               | **null**      |                                          |
| 3 ATTEND  | attended                | true          | **the only countable one**               |
| 4 PENALTY | cancelled too late      | false         | `is_cancelled_client` + `is_late_cancel` |
| 5 TRUANCY | missed, no cancellation | false         | `is_no_show`                             |
| 6 CANCEL  | cancelled in time       | false         | `is_cancelled_client`                    |
| 7 PENDING | staff must decide       | **null**      | `visit_awaiting_staff`                   |
| 8 REMOVE  | hidden in WL            | **null**      |                                          |

**`is_attended` is nullable on purpose.** `not null default false` claimed every
visit was un-attended until proven otherwise — in the column royalty is paid
from. Null now means "not known yet"; false means WL said they did not turn up.

**Two things the docs got wrong, both measured:**

- The enum is linked as `Wl/Visit/VisitSid.php`, which **does not exist**. It is
  `Wl/Visit/WlVisitSid.php` — which is why the constants were unreachable and the
  field went unread.
- ~~`id_visit` is documented at the top level but real payloads nest it.~~
  **Our error, not theirs.** Measured over 200 stored `page/element` payloads:
  `id_visit` is present at the **top level and** inside
  `a_appointment_visit_info`, 200 of 200 each. The code reads nested first and
  falls back, which is correct either way. Only the first defect above is real.

**A cancellation timestamp is not on `/v1/schedule/page/element`.** Measured over
200 stored payloads (27 Aug 2026): the only date-bearing key matching `cancel` is
`dt_cancel`, the cancel-by deadline, stored as `dt_cancel_by` (0017).

It **does** exist elsewhere in the API, on endpoints this project does not call
yet — this section used to say "nowhere in the 208-path spec", which was wrong.
`dt_date_cancel` sits on the StaffApp schedule list but is **session-level**, so
it does not say whether the client dropped their place or the studio pulled the
appointment. `Profile/Activity` is a per-client timestamped log whose
`WlLoginActivityTypeSid` names `CLASS_CANCEL` and `APPOINTMENT_CANCEL` as client
acts. Neither is measured, and the activity log's `k_id` is a class period, which
repeats weekly — so it identifies the class, not the occurrence. See
[WL-API-NOTES.md](WL-API-NOTES.md).

So today: "was it cancelled, and was it late" is answerable from `id_visit`; "at
what moment" is not stored, and is no longer known to be unavailable.

**The check-in MOMENT does exist, and it is not `is_checkin`** (0030).
`attendance/list` returns `dt_register` — _"the date the client checked in for the
visit, in UTC"_ — on 55 of 55 sampled client records, and it was being discarded.
Stored as `dt_checkin_utc`. It is **evidence beside the verdict, not a second
verdict**: nothing derives from it and no view gates on it, because `id_visit` is
the authority. Its nulls are the useful part — a studio that does not use check-in
produces nulls on sessions that happened, which is how Q9 gets answered by
counting rather than by asking.

**Two writers, one row.** `attendance` is written by both
[`client-sessions.ts`](../src/sync/client-sessions.ts) (per client, from
`page/element`) and [`attendance.ts`](../src/sync/attendance.ts) (per class
occurrence, from `attendance/list`), on the same primary key. Both upsert the
outcome unconditionally, so the later pass wins regardless of which payload is
fresher. Measured 31 Aug 2026: the two routes overlap on 5 (visit, client) pairs
and **disagree on 0**, so this is a structural risk rather than an active fault —
recorded because the day they disagree, nothing in the code decides who is right.
The derivation itself cannot diverge: both import
[`visit-outcome.ts`](../src/sync/visit-outcome.ts).

**Open decision — is a late cancellation royalty-bearing?** `is_late_cancel`'s
comment (0004) says such a cancellation is "usually still billable", but billable
to the _client_ is not the same as royalty-bearing to the _teacher_.
`is_countable` currently says no, and `is_late_cancel` is exposed on
`session_outcome` so the decision can be made in a `WHERE` clause rather than
assumed in the view.

### Cancellation is two columns, not one flag

A studio cancellation earns nobody anything; a late client cancellation is often
still billable. One boolean would force that rule to be guessed at read time.
`attendance` additionally separates `is_late_cancel` and `is_no_show`.

### Teacher assignment is its own table

`/v1/schedule/class/view` returns `a_staff` as an **array**, each entry carrying
`is_substitute` and `is_quick_substitute`:

```json
{
  "k_staff": 868220,
  "uid": "63746599",
  "is_substitute": false,
  "s_position": "Multi-Instrumentalist Instructor"
}
```

A single `k_staff` column on `session` could not record a substitute — and the
substitute is precisely who a royalty is owed to.

### The portal's schedule — `cohort`, `class_session` (0041, 0042)

Everything above is the WellnessLiving mirror. The portal does not read it. It
reads `cohort` and `class_session`, which carry **no WellnessLiving field at
all**, with `cohort_link` and `session_link` carrying nothing else.

```
session.k_class          ──▶ cohort_link   ──▶ cohort         (no WL field)
session (k_period, dt)   ──▶ session_link  ──▶ class_session  (no WL field)
session_staff                                   └── class_session_teacher
```

**WellnessLiving compresses two levels into one table, and the portal needs
both.** `0004` states it: `k_class` 268302 is "A Joyful Noise | 60 Minutes" every
week forever, so it names the _class_, not the occurrence. But `k_class` is a
**column on `session`** — there is no class table. `cohort` is that missing level,
which is also why `cohort_link` carries no foreign key: nothing is unique on
`session.k_class` for it to reference. `session_link` does have one, because
`session` is a real table with a real key.

**Presence of a link is the provenance.** A `class_session` with a `session_link`
row came from WellnessLiving; one without was created in the portal. Nothing else
records it, so nothing can disagree — the same reasoning `0001` used when it
refused an `is_staff` flag in favour of "a non-null `k_staff` is the answer". A
`source` column would be a second place holding one fact.

**An unnamed class still shows.** A session may carry a `k_class` nobody has
mapped. `0042` stubs a cohort from the session title with `is_resolved = false`
rather than hiding the session, because the requirement this work exists for is
that a session visible in WellnessLiving is visible in the portal. The flag keeps
a placeholder countable instead of indistinguishable from a name a human chose —
the same shape as `service.is_resolved` in `0012`.

**Teachers are a join table, not a column.** `class_session_teacher` exists for
exactly the reason `session_staff` does one level down: WL allows several staff on
an occurrence and flags substitutes, and the substitute is who a royalty is owed
to. The dashboard shows one name; that is a choice the API makes from complete
data, not one the schema makes for it. It needs no link table — the occurrence
resolves through `session_link` and the person through `identity`.

**A teacher recognised late is still attached.** `0042` has a fourth trigger, on
`identity.teacher_id`. Without it, any session taught by someone whose role was
not yet known — a stub person, the ordinary state — would show no teacher for
ever: the staff row is never rewritten when the person is later enriched, so
nothing would call the projection again.

**The `WHEN` clauses list projected columns one by one.** `old.* IS DISTINCT FROM
new.*` would have been shorter and would fire on every session every night,
because `session.synced_at` moves on every pass whether or not anything changed.

**Local time is copied, never re-derived** — `local_start` is `timestamp` without
a zone, matching `dtl_start_local`. The reasoning is the same one recorded above
for `session`: WL's `text_timezone` is `"ET"`, an abbreviation that does not say
whether EST or EDT was in force.

### `attendance_record` — and why it has a link after all (0043, 0044)

An earlier draft of this design argued that attendance needed no link table: its
WL key `(k_period, dt_start_utc, uid)` is already resolvable, the occurrence
through `session_link` and the person through `identity`. That is true **for
mapping**, and it was the wrong conclusion, because mapping is not the only thing
a link carries.

The question the design has to answer is **where did this attendance come from** —
WellnessLiving, or the portal? Nothing in `(class_session_id, student_id)` can
say. And the two sources are real rather than hypothetical: a portal-native
student has no `uid`, so WellnessLiving cannot ever report their attendance.

> A link row means WellnessLiving sent it. No link row means the portal did.

Provenance is therefore **derived, never stored**. A `source` column would be a
second place holding a fact the link already holds — the thing `0001` refused when
it rejected an `is_staff` flag. The link buys a third thing neither mapping nor a
column would: if a session is marked attended in the portal and WL later syncs the
same attendance, **that collision is visible** instead of silently overwritten.

**The backfill is set-based, and that is a deliberate departure.** `0040` and
`0042` loop row by row, which was fast enough at 1,285 people and 44,499 sessions.
This is the largest table here — one row per attendee per occurrence, for ever —
and a loop over it in the SQL editor is a statement timeout, not a slow success. A
backfill that dies half way leaves exactly the silent gap the one-file rule exists
to prevent.

**Attendance by a teacher is not projected, and that is the role rule showing
through.** `attendance_record.student_id` is `NOT NULL`, and a person is a student
or a teacher, never both. A staff member who attends a class as a client is
visible in the WL mirror and absent from the portal's view. It is written here so
it is recognised rather than rediscovered.

**`is_attended` is nullable here too, and the first draft of `0043` got that
wrong.** It was written `not null default false` — exactly what `attendance` used
to be, and exactly what `0029` removed. That reasoning transfers word for word:
the default asserts every visit was _not_ attended until proven otherwise, which
is a claim nobody can make about a session that has not happened yet, or one WL
has left PENDING for staff to settle.

A not-null violation on the backfill is what caught it. The tempting fix was
`coalesce(is_attended, false)`, and it would have been **worse than the error** —
it turns "we have no idea" into "they did not turn up", silently, in the column a
student reads as their own record and a royalty is calculated from.

**A person who becomes a student keeps their history.** `0044`'s third trigger
fires on `identity.student_id`. Without it every class a stub person had already
attended would be missing for ever: the attendance rows are never rewritten when
the person is later enriched, so nothing would call the projection again. It is
the same hole `0042` closes for teachers, one table along.

## Staff pay — structure only

`staff_pay_rate` and `staff_service` exist, but `m_rate` is **null and will stay
null** until rates arrive from somewhere other than the API.

WL returns pay rate **keys**, never amounts:

```json
a_pay_rate      = ["310039", "308721"]
a_staff_service = {"k_service":"142047","k_staff_pay":"310041"}
```

None of the 75 endpoints in WL's own Postman collection resolves a `k_staff_pay`
to a rate. So `enrollment_margin` reports revenue truthfully and leaves
`teacher_cost` and `margin` null — not zero, which would read as "this session cost
nothing". `cost_is_known` says whether a margin means anything.

## Reference lookups

`promotion` and `shop_category` are the business-wide lookups other rows join to —
what an offering or a storefront category is _called_. Both are keyed on the WL key
(`k_promotion`, `k_shop_category`, kept as `text`), so a re-sync upserts in place and
never duplicates.

### Promotions are per-location; shop categories are not

`/v1/shop/category` answers for the whole business with no `k_location`. But
`/v1/classes/promotion` **needs** a `k_location` (probed live 24 Aug 2026) — so the
promotion pass is seeded one job per `location` row. A `k_promotion` is unique across
the business, so the same promotion surfaces under several locations; the upsert on
`k_promotion` collapses those to one row. This is why the P5.6 note calling
promotions "business-wide, cheap" was half right: cheap, but per-location.

### These two lists arrive as arrays, not keyed objects

The house rule (CLAUDE.md) is that WL list endpoints return keyed objects. These two
are the measured exception: `a_promotion` and `a_shop_category` came back as JSON
**arrays**. The parsers accept either shape, so a keying change on WL's side cannot
silently drop every row. See [WL-API-NOTES.md](WL-API-NOTES.md).

## The service catalogue, and what "unresolved" means

`service` began (0002) as an FK stub the purchase writer left — key plus a title
_derived_ from the purchase items that referenced it, because task 020 found no
service endpoint (all `/v1/service*` paths 404). Probed live 24 Aug 2026 the real
catalogue turned up under a different path family, `/v1/appointment/book/service/*`:

- **`/v1/appointment/book/service/list`** → `service` detail. Per-location, `a_service`
  a **keyed object** (the usual rule). Title is `s_service`, category is
  `k_service_category`, duration is `i_duration_real` (minutes). Every row from here
  is marked `is_resolved = true`.
- **`/v1/appointment/book/service/category`** → `service_category`. Per-location,
  `a_category` an **array**. `k_service_category` (text key), `s_title`, `i_sort`.

Both are per-location and seeded from `location`; the keys are unique business-wide,
so upsert dedupes across locations.

### `is_resolved` — the countable gap (Q19)

The bookable list is **not** the full catalogue: it returned 9 services at the one
live location while staff records reference ~200, and appointments point at services
the list omits. So a service that a transaction references but the catalogue never
lists must still store — it just cannot be _resolved_. `service.is_resolved` records
that difference:

- The catalogue writer sends `is_resolved = true`.
- The purchase writer **never sends the column**; a new stub therefore defaults to
  `false`, and — because a PostgREST upsert writes only the columns in its body — a
  later stub re-write can never flip a resolved service back to `false`.

`unresolved_service` (a view: `service` where `is_resolved = false`) makes the gap
countable — `select count(*)` is its size, the rows are which services to chase. This
is the "store cleanly as unresolved rather than fail the row" behaviour the board
asked for, applied to purchases today; the same stub-don't-fail pattern will cover
sessions, and attendance now populates - the blocker was our own parameter
name (see [STATUS.md](STATUS.md)).

### No FK on `service.k_service_category`

Kept as plain `text`, deliberately without a foreign key — the same reasoning as
`raw_link.table_name` and unresolved services: a service may name a category the
`/category` list does not return, and a hard FK would fail the whole row for a
missing lookup, which is the failure this design exists to avoid.

## Lesson sign-off (task 038, 0070)

The studio collects a parent signature for every attended lesson of a
self-direction (SDC) student, on a Jotform "Student Lesson Confirmation Form"
(Student, Date, Teacher Name, Course Code, FI, Signature). Phase 1 creates the
request and emails the admin a prefilled link; signature detection and the Drive
files are later phases.

### The FI is a client group, so groups are mirrored

WellnessLiving has **no Fiscal Intermediary field**. Checked 19 Nov 2026: none of
the seven custom client fields is one ("Broker Information" is the self-direction
broker, free text, on ~20 of 308 clients), the client type "SDC Client" says who
is self-directed but not funded by whom, and no FI appears among 23,694 purchase
payers. What the studio actually uses is **client groups**: "SDC Clients" plus one
group per FI (ISS, AIM, EEDA, …, and "Self Pay").

So `member_group` / `member_group_member` mirror them, **replaced on every run**:
WL keeps current membership only, and a merge would leave a student's old FI on
new forms. Measured: of 216 SDC members, 186 have exactly one other group, 28 have
none, 2 have two. The FI is "the one group that is not SDC Clients", and **Self
Pay counts** — the studio's merged files are named `… - SELF PAY` too. Zero or two
is a skip with a reason, never a guess.

`member_group_member.uid` has **no FK to `person`**. Group membership names uids
the client list has not stored (seen 20 Nov 2026), and stubbing people to satisfy
a constraint on a mirror table protects nothing.

### `lesson_signoff` — one row per attended visit

**Unique on `k_visit`.** The hourly sync re-reads the same attendance every run;
the visit key is what makes "one form per lesson" a database fact instead of a
hope. A `sent` or `signed` row is never touched again, and the status flips to
`sent` with `status=eq.pending` in the filter so it can never overwrite a later
state.

**The form fields are snapshotted**, as they were sent. `fi_*` in particular is
the FI on the day: WL keeps no history, and a student who changes FI mid-month
must keep the old one on the lessons already sent.

**Skipped is not final.** A `skipped` row (`no-fi`, `multiple-fi`,
`missing-detail`, `no-parent`) is offered again every run, so when staff tag the FI in WL the
lesson goes out without anyone touching this database. A `pending` row is a send
that failed; it is retried too.

**`approved_at` / `approved_by`: the approval is a column, not a status value**
(0086, task 044). While `SIGNOFF_REQUIRE_APPROVAL` is on, nothing is emailed to a
parent until an admin releases it, and a lesson waiting for them is
`status = 'pending' and approved_at is null`.

The obvious design is `status = 'awaiting-approval'`, and it was the first one
written down. It is wrong here. `pending` ALREADY MEANS "row written, email not
sent" — a lesson waiting for an admin is a pending lesson nobody has approved, so
the pair of columns says it without a new value. What that buys is the thing the
gate was promised to be: **a testing phase that ends by changing a setting.** With
a status value, turning the gate off would need a second migration to walk every
held row back to `pending`, because the old code would not recognise the state its
own rows were in. The "Awaiting approval" the month-end report shows is therefore a
**derived label**, computed from these two columns, never stored.

Because it is derived, **the flag has to travel with the rows.** `isAwaitingApproval`
and `statusOf` both take `requireApproval` as a parameter and neither reads it from
the row, because the row cannot answer it: with the gate OFF, `pending and
approved_at is null` is a send that failed and is retried hourly. Labelling those
"awaiting approval" would send the studio to press a button on a queue that is
holding nothing. One consequence worth knowing: `lesson_signoff_report.unsigned_count`
is the figure the email showed, so while the gate is on it EXCLUDES held lessons —
the month's history does not record a missing signature nobody was asked for. The
backlog is not stored anywhere; it is countable from `lesson_signoff` at any time.

**And the roster counts it per student** (0090, 10 Dec 2026).
`app.signoff_roster_rows` carries `held_lesson_count` and `held_since` — the
attended lessons stuck behind a missing mapping — so the parent-mapping page can
say which of its 131 students without a parent recorded is actually holding an
email up. Measured the day it was built: **7 students, 12 lessons**, against 131
rows all reading "No parent recorded".

Two things about that count are decisions rather than mechanics.

**It is zero for a student whose `state` is `ready`, whatever `skip_reason`
still says.** The column records what was true when the lesson was processed and
nothing rewrites it until `processLessonSignoff` runs again — with the sync
workflow off, never. Of the 64 students holding a `no-parent` row that day, 57
had been mapped since. The gate is applied once, inside `signoff_roster_rows`,
beside the state it depends on, so the badge, the tab, the total and the
ordering all read the same number and cannot contradict each other.

**It ignores `k_business`.** The roster is built from the "SDC clients" member
group, which has no notion of a business, so there is nothing to filter by. That
is right for one studio and silently wrong for two, which is why 0090's guard
raises if any single student ever holds lessons from more than one business. The
answer then is a business parameter, not a filter invented at the call site.

**The parent's first name is resolved, never stored** (0088, 3 Dec 2026). The
sign-off email opens `Hello <first name>,`, and `signoff_parent_recipient`
returns `parent_first_name` alongside the address — read live from
`public.person` through the join 0075 already makes for the address.

`app.student_parent` has no name column for a parent WL knows, and should not
get one. A mapping records a *relationship* and how to reach the person; the
person's own name belongs to `person`, which the client-profile sync keeps
current. A name copied into the mapping is a second copy that goes stale the
first time WL corrects a spelling — exactly the reason 0075 resolves the address
with `coalesce(p.email, sp.parent_email)` instead of storing it.

**Amended by 0089 (9 Dec 2026) for the one row where that reasoning does not
reach.** The rule above needs a `person` row whose spelling WL can correct. The
typed-address fallback has none, so `parent_first_name` / `parent_last_name` now
exist on `app.student_parent` — permitted *only* where `parent_uid` is null, and
refused everywhere else by `student_parent_typed_name_check`. For that row the
stored name is not a second copy of a value WL owns; it is the only copy of a
value WL has never held and cannot hold. The rule is "never copy a name WL
maintains", not "never store a name", and the constraint is what keeps the two
readings apart.

**It is nullable, and the sender copes rather than the schema pretending.** Two
mappings could not carry a name before 0089: the typed-address fallback
(`parent_email` set, `parent_uid` null), where WL has no client profile to read
from — which 0089 fixed by letting the admin type one — and a `person`
row whose `first_name` is unset — nullable since 0001, and WL does return
profiles without one. 0 of 1 live mappings are the first kind (measured 3 Dec
2026), but 0075's constraint allows it deliberately. Blank is normalised to NULL
in the function so the sender tests one case instead of two, and
`chooseRecipient` trims again at its own boundary rather than trusting that.
A nameless parent is greeted `Hello,` — never `Hello ,`, and never the literal
placeholder, which is what reaches a household if a template is shipped
unfilled.

The returned shape **gains** a key and loses none, so a sender deployed before
the migration keeps working: it reads the keys it knows and ignores the new one.
That is why this needed no coordinated deploy.

**`sent_to`: where it is addressed, and only when that is not derivable**
(0087, task 045). Normally null. It is written by `signoff_approve` when an
admin used the approvals page's address field to send one lesson to an address
of their own instead of to the mapped parent — `SIGNOFF_ALLOW_TEST_RECIPIENT`,
which is off unless explicitly on.

**Written with the approval, not passed to the send.** The first version made it
a query parameter on the send-now endpoint, and the way that was wrong is the
useful part. 0086 makes the stored approval authoritative and the immediate HTTP
send an *optimisation*: the portal records the approval first so a failed call —
a cold start, a blip — loses nothing, because `lesson_signoff_release` picks the
lesson up next pass. An address living only in that call is not covered by the
backstop. The approval would be stored, the call would time out, and the hourly
pass would email **the mapped parent** while the portal told the admin their
test send was queued. So an approval that says "release this" now also says
where, every path reads the same row, and the backstop cannot contradict the
decision it is backing up.

0070 deliberately did NOT store the recipient, and gave the right reason: the
address was derivable from the mapping, so storing it would be a second copy of
a fact that already had a home. **A chosen address breaks the derivation.** Once
a send can go somewhere the mapping does not name, nothing in the row answers
"to whom", and for a gate whose whole purpose is accountability that is a gap.

**Null means "the mapped parent, resolved fresh" — and that is load-bearing.**
The tempting version writes the column on every approval so reads are uniform.
It would break something that works: `processReminder` re-resolves the parent
from the mapping on every reminder, because an admin who notices a form went to
the wrong household fixes the mapping and the reminders must follow the
correction rather than repeat the mistake three more times. A column written on
every approval would freeze the first address and disable that silently.

So the send and the reminders consult `sent_to` **only when it is set**, and in
that case do not consult the mapping at all for the destination: whoever the
admin addressed it to is who receives it and who is chased. Without this the
form would go to the chosen address and the +3-day reminder to the real parent —
asking them to sign something they never received.

**A deployment that does not allow it refuses the lesson outright.** With
`SIGNOFF_ALLOW_TEST_RECIPIENT` off, a row carrying `sent_to` is answered
`override-not-allowed` and nothing is emailed — emphatically not to the parent
instead, which would be the form going somewhere the admin did not choose.
Enforced in `releaseApprovedLesson`, so it covers the hourly pass as well as the
immediate send.
**The link is still not stored**, for the same reason it was not stored for the
reminder ladder: it is rebuilt from `id` and the snapshotted fields by the one
builder in `lesson-signoff.ts`. A stored link is a second copy of a thing that is
already derivable, and the copy is what drifts — the admin approving one link while
another is emailed is precisely the failure a review gate must not have.

**`approved_by` has no foreign key.** It holds `auth.uid()`, and a reference to
`auth.users` was considered and rejected: who released a child's form going out is
a record that must outlive the approver's account. A plain reference would block
that account's removal, and `on delete set null` would quietly erase the answer the
column exists to keep.

**`id` is the form's hidden `lessonId`.** The form has no time on it, so two
lessons on one day with the same student, teacher, class and FI produce identical
visible forms — measured: one SDC student had two 120-minute lessons with one
teacher on 30 Oct 2026, at 5:30 and 7:30 PM. Each link carries its row's `id` in a
hidden field, so each submission names exactly one row. It is the `id` UUID and
not `k_visit` because the link travels in email and its query can be edited: a
sequential WL key is a digit away from another student's lesson, a random UUID is
not, and it does not expose WL keys. The upsert never sends `id`, so a pending row
retried next hour keeps the UUID it was created with; if the write returns no `id`
the email is not sent.

**What is deliberately not stored:** the prefilled URL and the recipient. Both are
configuration (the form host, `SIGNOFF_TO`), and a host never belongs in a stored
record. The link is rebuilt from config when needed.

**Course Code** is the WL class title upper-cased with each `" | "` as `" - "` —
`MUSIC FOR EVERYONE - LIVE PERFORMANCE INSTRUCTION - 60 MINUTES`, exactly the
studio's signed sample. **Which classes** is the part before the first `" | "`,
matched against `SIGNOFF_CLASSES`: every family on the studio's "Reimbursement Billing
Prices 2025" sheet. Music, DJ and Music Production For Everyone were agreed 25 Nov 2026
(1,685 of 1,809 SDC lessons since 1 Aug); Media, Podcasting and Video Production For
Everyone and A Joyful Noise were added 30 Nov 2026, when the sheet showed them
reimbursable too. Live Performance Instruction and In-Home are variants and match.
Private and Group Institutional classes are not on the sheet and do not.

### Phase 2: signatures and reminders (0071)

**Every submission is stored, matched or not** (`jotform_submission`). A submission
that names no lesson, or whose visible fields differ from what was sent, has no
`lesson_signoff` row to land on — and it is exactly the one the admin needs to see;
the month-end list reports them. `outcome` is null until checked.

**Matched by the hidden `lessonId`, then re-checked.** `lessonId` is
`lesson_signoff.id`, so a submission names one row even when two lessons' forms look
identical. The visible fields are compared anyway, because the link is a URL and
its query can be edited; a difference is `mismatch` and the lesson stays unsigned.
The lesson flips to `signed` only from `pending`/`sent`, so of two submissions for
one lesson exactly one wins and the other is `duplicate`.

**What is deliberately not stored:** the signature image's URL. Jotform answers a
signature with a link on its own host, and a host never belongs in a stored
record; `has_signature` is all matching needs. (Phase 3 turned out not to need the
image: Jotform's Drive integration delivers the whole PDF — see below.)
`lesson_id_received` is `text`, not `uuid`, so a test submission or
an edited link is still recorded (as `unknown-lesson`) instead of rejected.

**`signed_at` is when the sync saw it**, to the hour. Jotform's `created_at` is in
US Eastern with no offset (measured on the first real submission, 25 Nov 2026 —
although the account is set to Asia/Kolkata); it is kept
verbatim as `jotform_created_at`, never parsed as an instant.

**`reminder_count` counts steps, not emails.** The schedule is +3 days, +7 days and
09:00 three days before the lesson's month end, in studio time
(`SIGNOFF_TIMEZONE`); a step under two days after the previous one is dropped.
If several fall due together (the sync was down), one reminder goes out and all
are counted — a stopped sync never catches up with a burst.

**`lesson_signoff_report`** is one row per month whose unsigned list went out,
written only after the email succeeded, so a failed send is retried next hour.

### Phase 3: filing the signed PDF in Drive (0072)

**Five columns on `lesson_signoff`, no new table.** A filed PDF belongs to exactly
one lesson and a lesson has at most one, so `drive_file_id` (unique when set),
`drive_folder_id`, `drive_file_name` and `filed_at` sit on the lesson.
`pdf_missing_reported_at` makes the "signed 24 hours ago, still no PDF" email go out
once per lesson.

**Jotform makes the PDF; we only move it.** Its public API has no PDF endpoint
(WL-API-NOTES.md, Jotform section), but its Google Drive integration drops one PDF
per submission into a single folder — named `<submission id>.pdf` by the first test form,
`<Name>-<MM-DD-YYYY>-<submission id>.pdf` by the studio's form (the id at the end is what
the filer matches on) — and it uses the
PDF template without the hidden Lesson ID row. Rejected alternatives: **building
the PDF ourselves** (a second rendering of the studio's form to keep in step), and
**Jotform's own folder settings** (checked in its Workflow builder with the user,
25 Nov 2026: one fixed folder name and an optional subfolder per submission whose
name the PDF takes — it cannot make the month/FI tree, and it files every
submission, tests and edited links included).

**`drive_folder_id` is the `<FI> - <MONTH>` folder**, recorded because phase 4 (the
month-end merge, `FIRST LAST - FI.pdf`) works one folder at a time. The month is the
**lesson's** (`dtl_start_local`), not the signing date's: a 30 November lesson signed
on 2 December is a November sign-off. The FI is upper-cased in the folder name, as
the studio's merged files spell it (`… - SELF PAY`).

**The order survives a crash.** The move, the rename and a tag
(`appProperties.lessonSignoffId`) are one Drive request; the row is written after.
A run that dies in between leaves a moved, tagged file and an unfiled row — the next
run's lookup finds the tag and only records it. The obvious order, "write the row,
then move", would record a file still sitting in the drop folder.

**The file name is the studio's own, `First-Last-MM-DD-YYYY.pdf`** (HRRAFEBAV-191, 16 Dec
2026). Until then the start time was appended (`-0530PM`), because two lessons on one day
had produced three files with identical names in October 2026; the studio asked for it to
go, so that can happen again. Nothing is overwritten — Drive keeps both, and each carries
its own `lessonSignoffId` tag and row — but the two cannot be told apart by name. The
`drive_file_name` column comment written by `0072` still describes the old pattern.

## Control plane

```
sync_queue       outstanding work, with an absolute next_attempt_at
sync_job_state   the cursor per job, including a report handle
sync_run         what each run did
sync_conflict    what needs a human
```

**`done` rows are read, so `done` is indexed.** `enqueue()` skips any target that
finished in the last 24 hours, which means every seed reads `done` rows filtered
by `updated_at`. `0007` indexed only the active and dead states, on the
assumption that finished work is never looked at; with 823,322 `done` rows that
read walked the whole table and hit the statement timeout (8.5–9.7 s, measured
1 Oct 2026). `0050` adds `sync_queue_fresh_done_idx` for it. Nothing prunes
`done` rows yet, so the table still grows on every run.

**That read is ordered by `updated_at`, not `id`, and must stay that way.** With
the index in place, `order=id` still timed out for `purchase_item_element`, which
had 243,475 `done` rows and none fresh. Postgres estimated thousands of matches,
so it walked the primary key expecting to collect 1,000 of them early. None
existed, so it walked the whole table. The same read unordered took 310 ms.
Ordering by `updated_at, id` matches the index, so an empty window answers
instantly. `id` is only the tie-break that keeps the pages stable.

**The active-state read has the same trap, and the same answer.** `enqueue()`'s
other dedupe read (pending and in-progress rows) also ordered by `id`. For
`session_attendance`, with 16,608 pending, it timed out on every try on 1 Oct
2026 and crashed `attendance_sync` before it claimed anything. It now orders by
`(work_type, target_key, k_business)`, the order `sync_queue_active_target_key`
(`0007`) already holds: 353 ms, and 481 ms on page 16. No new index was needed.
**Every paged read of `sync_queue` should order by the columns of the index that
serves it, never by `id`.**

**The post-drain count needed its own index (`0060`), and must never fail a
pass.** `countEligible()` closes every pass with `state = 'pending' and work_type
= ? and next_attempt_at <= ?`. Nothing indexed that shape: `sync_queue_claimable_idx`
(`0007`) leads on `next_attempt_at` with no `work_type`, and `0050`'s index is
partial on `state = 'done'`. Measured 9 Oct 2026 on an **idle** database, all
returning nothing: `purchase_item_element` (399,140 queued) **2,638 ms**,
`client_visits` 849 ms, `session_attendance` 697 ms — slowest, again, exactly
where it finds nothing. `0060` indexes `(work_type, next_attempt_at) where state
= 'pending'`.

The index is half of it. **This count decides only what the run row says, so its
failure is reported, not raised.** It sits after the drain and outside the catch
that records a pass failure, so a `57014` there threw straight out of `runPass`:
`closeRun` never ran. On 9 Oct 2026 at 11:19:08Z `purchase_element_sync` had
drained all 399,140 elements by 11:09:57, and the timeout nine minutes later left
its run row reading `running` until the stale sweep retired it, while the
orchestrator logged `failed` with `claimed`/`done`/`dead` all zero — placeholders
from its catch, not measurements. A failed count now reads `UNKNOWN_REMAINING`
(`-1`) and the pass closes `partial`. **Never `0`:** zero is the one value meaning
drained, and reporting it would close the run `ok` and move the completion
watermark past work nobody counted.

**`done` rows are kept 3 days and then deleted (`0063`, `0073`; 20 days until
26 Nov 2026).** The table was never
pruned and its size became the commonest cause of a failed pass: 532,415 rows on
23 Sep 2026, 869,798 on 1 Oct, **1,506,074 `done`** on 13 Oct — by which point
`count(*)` over it no longer completed (cancelled at 10,141 ms), counting the
3,500 `pending` rows through a partial index took 1,055 ms, and `attendance_sync`
failed inside `enqueue_sync_items` with a statement timeout, leaving 3,500 items
unqueued. `0050` and `0060` each indexed one slow statement; neither shrank the
table, and the bottleneck simply moved.

**The window has a floor of 24 hours, and it is load-bearing.** `enqueue()`'s
fresh-done dedupe reads `state = 'done' and updated_at >= now() - 24h`
(`DEFAULT_FRESH_DONE_WINDOW_MS`) to decide whether a target was already refreshed
today. Prune inside that window and the dedupe goes blind: it stops seeing
today's completions and re-queues the same work the same day, trading a size
problem for a correctness one. Three days clears the floor with two days of
margin. Past it a `done` row
has **no reader at all** — the dedupe cannot see it, and the claim and
`countEligible` both filter on `pending`.

**Only `done` is ever deleted by age.** `pending` and `in_progress` are
outstanding work; `failed` and `dead` are the record of what was given up on and
why, which is the first thing an operator reads at 2am. The one exception, since
`0073`, is a `dead` row whose target has been `done` since (below).

**Batched, never one statement.** A single DELETE over a million rows hits the
same statement timeout the prune exists to prevent, and holds locks on a table
seventeen passes are working. `prune_sync_queue` takes `p_limit` rows per call
via `ctid in (select … limit n)` — a bare `DELETE … LIMIT` is not SQL, and
ordering the subquery would make the planner sort a million rows to delete five
thousand. `pruneDoneItems` loops until a short batch says the window is clear,
bounded by `maxBatches` so one run cannot spin unbounded.

**Three days, hourly, with a cap (`0073`, 26 Nov 2026).** Twenty days was not a
bound at this volume: at ~58,000 rows a day it **holds** ~1.16M rows, and on
26 Nov `client_session_sync` failed with the same `57014` on `sync_queue` that
`0063` was written for. Retention is now **3 days** (~175,000 rows), and the prune
runs **hourly at :50** instead of daily, because the daily run had failed on 18,
20 and 24 Nov and one missed run was a whole day of growth.

- **Oldest first, off an index.** `0063`'s batch could only scan, stepping over
  the dead tuples its own earlier batches left until autovacuum caught up — a
  statement that gets slower within one run, the likeliest cause of those failed
  prunes (likeliest, not proven: the step logs were not readable). `0073`'s
  `sync_queue_done_updated_idx` lets it read the oldest `done` rows and stop.
  `0063` rejected an `ORDER BY` because without that index it meant sorting a
  million rows; with it, ordering is free.
- **The 24-hour floor is now in SQL** as well as the CLI: `prune_sync_queue`
  clamps its cutoff to `least(p_before, now() - 24h)`.
- **A size cap of 300,000 rows is the safety net, not the rule.** After the age
  rule, if `sync_queue_estimated_rows()` is still over the cap, the oldest `done`
  rows go until it is not — never inside the floor. The estimate is `n_live_tup`,
  read once; **never `count(*)`**, which is the statement that stopped completing.
  If the last 24 hours alone exceed the cap the run is `failed` and alerts; it does
  not delete into the floor to "fix" it.
- **Resolved `dead` rows go after 2 days.** A dead row is final; the next sync
  queues the target again as a new row (`enqueue_sync_items` skips only targets
  with a `pending`/`in_progress` row). Once that row is `done` the dead one is
  resolved but still read as a live problem by the sweep, whose parked total caps
  at 1,000 — passed on 26 Nov (1,001). **Two days, not the seven first proposed:**
  the proof is a later `done` row, and `done` rows only live 3 days — a dead row
  waiting longer than that usually outlives its proof and is never removed. With
  the wait under the window, and the step run **before** the age rule, every
  resolution is caught by some hourly run (a test simulates it hour by hour). A
  dead row with no later `done` row is never removed.
- **Still never `pending` or `in_progress`**, including an item mid-retry — it
  stays on its own row as `pending` with a higher `attempt_count`.
- **A failed prune is reported.** `queue:prune` writes a `queue_prune` row to
  `sync_run` (`ok`/`partial`/`failed`) and exits 1 on failure; the alert sweep
  mails failed runs.

**Two reads beside the queue needed indexes (`0091`, 16 Dec 2026).** `receipt_sync`
seeds from `purchase where k_business = ? and m_total is null order by k_purchase`, and
`lesson_signoff_sync` from `attendance where k_business = ? and id_visit = '3' and
dt_start_utc >= ?`. Neither shape was indexed; the first took 4.9 s on an idle database
for a 24,024-row table, and both crossed the statement timeout inside scheduled runs.
`0091` adds a partial index for each — on the unpriced purchases (a set that shrinks as
receipts are priced) and on the attended visits — and the receipt seed now pages by
key (`k_purchase > last`) instead of by offset, so every page is one index walk.

**Bounded is not fast: the table was bloated (`0074`, 27 Nov 2026).** The prune
worked - 713,690 rows to ~172,000 in a day - and the sync still failed:
`attendance_sync`, 26 Nov 23:39 UTC, `57014` inside `enqueue_sync_items`, the same
statement as 13 Oct at a ninth of the rows. Measured the next day at 172,121
estimated rows: a whole-table count **cancelled at ~9 s**, 97,302
`session_attendance` done rows counted in 7,064 ms, and a 500-row insert taking
seconds (30 chunks in a 128 s seed before the 31st was cancelled). Row count
cannot explain that. A table that still occupies the space of the 1.5M rows it
once held can: `DELETE` and plain `VACUUM` make space reusable, they do not
return it, and every index keeps its size. This is the question left open on
13 Oct, answered by timings rather than by `n_dead_tup` - PostgREST cannot read
that; `supabase/checks/sync_queue_bloat.sql` can.

- **The space already lost comes back only with `VACUUM FULL`**, by hand, with the
  sync idle (RUNBOOK §8h). It cannot be a migration: `VACUUM` does not run inside
  a transaction.
- **`0074` sets autovacuum per table to `2000 + 0.02 × rows`**, for vacuum and for
  analyze. The stock rule is `50 + 0.2 × rows`, sized for rows that mostly stay
  put. A queue row is rewritten twice and then deleted (pending → in_progress →
  done → pruned), so one item leaves about three dead versions - ~175,000 a day
  at ~58,000 items. At 1.16M rows the stock rule waited for 232,000 of them, more
  than a day's worth. **Arithmetic, not a measurement**: what confirms it is
  `dead_rows` staying in the low thousands a day after the `VACUUM FULL`.
- **Not `fillfactor`.** It leaves room for heap-only updates, and this table can
  never have one - `state` is in the predicate of every partial index, so every
  state change writes every index. A lower fillfactor would only make it bigger.
- **`enqueue()` sends 200 rows a statement, down from 500, and re-sends a chunk
  that hits a transient error up to 3 times.** The seed runs before a pass claims
  anything, so one cancelled statement cost the whole pass - 15,000 items queued,
  none processed. Re-sending is safe for the reason `0032` exists: the function
  is one atomic statement with a bare `ON CONFLICT DO NOTHING`, so a cancelled
  chunk inserted nothing and a committed one is skipped whole the second time.
  Only `SupabaseError.isTransient` is retried; a 4xx is a bug.

**Absolute times, not durations.** `next_attempt_at` is a timestamp. A duration
only means something relative to a process that is still alive; a timestamp is
still correct after a crash, a redeploy, or a fortnight in the queue.

**Claims carry a lease.** `claim_expires_at`, so a worker that dies cannot strand
an item in `in_progress` forever.

**`sync_run.run_id` is the id the code generates.** The same eight-hex value that
prefixes every `traceId` in the log, so a log line joins to its row with no
timestamp guessing.

**`partial` is a first-class run state.** The budget running out is the normal way
a run ends, not a failure. Folding it into `ok` would hide unfinished work; folding
it into `failed` would cry wolf nightly.

**`skipped` is a run state too (`0051`).** It means the job's lease was held by
another run, so this one stood down. It is not a failure, a cancellation or a
death, and neither the digest (`failed`) nor the overdue check (`ok`) counts it.
It was written by the code from `0035` on but not allowed by the constraint until
`0051`, so every stand-down was rejected and its row stayed `running`. **The code
and the CHECK list must change together.** `tests/sync-run-states.test.ts` fails
if they drift.

**`sync_job_state.report_handle`** exists because `/v1/report/data` is not addressed
by a record key — resuming a part-finished report needs the handle WL issued plus
the page reached, and handles expire.

## Raw payloads

```
raw_wl   ─┐
raw_ghl  ─┴─> raw_link ──> any typed row
```

### Why keep them

Several WL fields are still not understood — the session-count fields and prepaid
credit both have open questions. The original response beside the typed columns
means a field decoded wrongly today is re-derived from what we already hold.

The numbers make it concrete. One client had 27 purchases and each receipt is its
own call, so the money for 47 clients is roughly **1,270 requests**. GHL holds
**22,865 contacts**. A re-pull is hours against an API we do not control; a
re-parse is a query.

### What it costs — measured 24 Aug 2026

"Keep everything" is only a decision once the price is known. Measured against
live dev data, average payload per call:

| Call                                | Average    |
| ----------------------------------- | ---------- |
| `/v1/user` (profile)                | 2.4 KB     |
| `/v1/profile/purchase/list`         | 3.2 KB     |
| `/v1/profile/purchase/list/element` | 2.2 KB     |
| `/v1/purchase/receipt`              | **7.7 KB** |

At dev's shape — 5.5 purchases and 5.5 items per client — that is **~58 KB per
client per full sync**. Receipts are 42 KB of the 58: the largest response, and
one per purchase.

Scaled: **57 MB** for 1,000 clients in one pass, **~20.3 GB** for a year of daily
syncs. Not alarming, not free. The retention question in
[STATUS.md](STATUS.md) is the decision this number exists to inform — and it got
sharper with task 023, which re-fetches every purchase item on every run rather
than once.

### Storable is not re-readable — and that gap is real

The justification above is "a re-parse is a query". It is not, yet.

On 24 Aug 2026 the money for 73 purchases was missing. Their receipts had been
fetched on 21 Aug — before the money writer (task 015) existed — and were sitting
in `raw_wl`, complete, `status: ok`, `a_price` block intact. Filling the money in
should have cost zero API calls. All 73 were re-fetched from WL instead, because
nothing can re-process a stored payload.

`processed_at`, `processed_by_run_id`, `process_error` and `parser_version` were
put on `raw_wl` for exactly this and are unused. Until something reads them, this
table buys evidence and audit, not the re-parse it was justified on.

### Two tables, not one

WL answers HTTP 200 for errors and puts its status in the body, and sends `k_log`
on only some endpoints. GHL uses real status codes and returns a `traceId` on every
response. One table would carry both column sets half-empty.

### One row per fetch, not per record

A list endpoint returns a page; a record endpoint returns one record; both are one
fetch. Storing 100 rows for a 100-contact page would multiply the payload by a
hundred. `target_kind` says which shape `target_key` holds.

### `raw_link` is many-to-many, and has to be

The first draft put a single `raw_wl_id` on each typed table, which assumes one row
comes from one fetch. It does not:

| Table      | Fetch 1                                             | Fetch 2                                   |
| ---------- | --------------------------------------------------- | ----------------------------------------- |
| `purchase` | `purchase/list` → `k_purchase`, `dt_add`, `s_title` | `purchase/receipt` → **the money**        |
| `person`   | `staff/list` → `k_staff`, flags                     | `user?uid=` → email, phone, dob           |
| `session`  | `classes/list` → `k_class`, capacity                | `schedule/class/view` → who taught, times |

Whichever fetch the single column pointed at, the other half of the row had no
provenance — and on `purchase` that half is the money.

`field_group` says which part of the row a fetch supplied, which is what makes the
promise real: if `m_total` is decoded wrongly, the re-parse targets the receipt
rows and leaves `purchase/list` alone.

`table_name` has **no foreign key** — Postgres cannot reference a table named by a
column. Only the writer should insert here, and `0009` ends with a query that lists
any `table_name` which is not a real table.

### Retention is an open decision

These two tables will outgrow every other table combined and hold the most personal
data in the database: names, emails, phones, addresses, dates of birth. Both facts
argue for a policy; neither says what it should be.

The schema provides what a policy needs: `fetched_at` to age on, `processed_at` to
know what is safe to drop, and `on delete cascade` from the raw rows so ageing a
payload out takes its links and leaves the royalty row untouched.

**Worth deciding before the first full backfill.**

## Access control

RLS is enabled on all 18 tables. `service_role` carries `BYPASSRLS`, which is how
the sync writes at all.

`0010` added five SELECT policies for `authenticated` — `person`, `purchase`,
`purchase_item`, `attendance`, `session`. **`0053` re-pointed all five through
`identity`** and dropped `person.auth_user_id`: there is now one auth anchor, and
it is the only one a portal-native human can have, because `person.uid` is
WellnessLiving's and `NOT NULL`. A human WL has never heard of cannot have a
`person` row to hang a login on.

`0053` also wrote the portal's own policies — ten `app` tables, all SELECT, all
hanging off `app.current_student_id()`. Everything else about the posture is
unchanged: **the portal reads; nothing about it writes.**

**`0054` moved the matching rule into a function, because two callers now need
it.** `link_signed_in_identity()` resolved the address inline, and that was fine
while verification was the only moment anyone asked. It is not: the OTP route has
to ask the same question _before_ sending a code, since Supabase Auth checks
`auth.users` — which this flow never wrote to, so `shouldCreateUser: false`
refused every student and the sign-in was unreachable from the first commit. The
rule is now `app.identity_for_email(text)`, called by both. It returns **NULL on
zero or many** instead of raising, because at the OTP step those are routine
answers rather than errors, and it is granted to **`service_role` only** —
`authenticated` holding it would be a membership probe for any address a
signed-in student cares to try.

**`0055` widened that function to either role, and gave teachers a roster.** The
same two-callers argument covers it: `link_signed_in_identity()` needed no edit,
which is what `0054` bought. The second half matters more. Every one of `0053`'s
policies resolves "me" through `current_student_id()`, so a teacher who passed
the widened admission test would have held a perfectly valid session and read
**nothing** — the empty-dashboard outcome `/auth/verify` signs people out to
avoid. So `app.current_teacher_id()` arrives as the exact mirror of
`current_student_id()`, and six SELECT policies hang off it: own `teacher` row,
the `class_session_teacher` rows naming you, those sessions, their cohorts, the
attendance on them, and the students who attended.

**A roster is reachability through attendance, not enrolment.** A student who
enrolled and never came is on nobody's roster, because `attendance_record` is
what the database can actually prove. **The teacher policies are added alongside
the student ones, never replacing them** — two permissive policies are OR'd, so a
student's reach is unchanged by construction, and `0055`'s trailing check asserts
all six of `0053`'s survived. Still SELECT everywhere: **the portal reads.**

**Every teacher is also a client in WellnessLiving, and that turned out to be
harmless.** Measured 9 Oct 2026: all 47 teacher addresses also sit on an
`app.student` row, and exactly 47 student rows have no `identity` — the same 47
humans. `0040`'s trigger applied the `0039` rule (staff profile type wins) and
left the duplicate student row orphaned, and an orphaned row is invisible to a
join through `identity`, so a lookup across both roles still returns one answer.
One teacher is the exception — his address is on two student rows, one of which
has its own identity — and he is refused like a stranger. Left that way
deliberately: a tie-break preferring the teacher row would mail a code to
whoever holds that address and sign them in as the teacher.

### Teacher notes, and the first write path (0056)

`app.teacher_note` is the first table in this database a signed-in user may
**write**. Everything before it — `0010`'s five, `0053`'s ten, `0055`'s six — is
`for select`. `0055` named the line it stood on: "the first [write policy] is a
larger argument than a migration should settle on its way past." `0056` is that
argument, made on its own.

**Two kinds, bound by one check.** A `private` note is the teacher's own — read by
its author alone. A `public` note is about one student the teacher taught —
`student_id` set, read by its author **and** that one student. `visibility` says
which, and `teacher_note_kind_check` binds them: `public ⇒ student_id not null`, so
a public note with nobody to read it is refused by the row itself. A private note
may also name a student as a label for its author (`0063`, below); it never reaches
that student. From `0056` until `0063` the check said the other half too,
`private ⇒ student_id null`.

The policies, all `to authenticated` and none naming a table (the 42P17 rule from
`0055`, so only the definer helpers appear):

| Command              | Rule                                                                                                                                                                                                        |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SELECT (author)      | `author_teacher_id = current_teacher_id()` — a teacher sees all their own, both kinds                                                                                                                       |
| SELECT (student)     | `visibility = 'public' and student_id = current_student_id() and deleted_at is null` — a student sees only public notes addressed to them                                                                   |
| SELECT (teacher, WL) | `visibility = 'public' and deleted_at is null and is_linked_note(id) and teaches_student(student_id)` — a teacher sees the WellnessLiving notes of students they teach (`0067`)                             |
| INSERT / UPDATE      | author only, and whenever a student is named `teaches_student(student_id)` as well (`0063`; before, for public notes only). UPDATE also requires `not is_linked_note(id)` — a WL note is read-only (`0067`) |
| DELETE               | none since `0058` — a delete is an `UPDATE` of `deleted_at`                                                                                                                                                 |

**The roster check is a write-time rule, on purpose.** A teacher may only _name_ a
student `teaches_student()` says they taught, on either kind of note — enforced in
the INSERT/UPDATE `with check`. The student's **read** matches on `student_id` and
does not re-check the roster. The roster is attendance-derived and moves over time;
a note once sent would otherwise blink out of a student's own view when an
attendance row changes months later. So who you may write to is checked when you
write; what a student reads is simply what was addressed to them.

**A private note may name a student — and the student's policy is now the only thing
that keeps it from them (0063).** A teacher can tag a private note with a student so
they remember who it is about. The tag is optional and changes nothing about who can
read the note: only its author. Until `0063` this was guaranteed twice — the kind
check kept `student_id` NULL on every private row, so a private note could not match
`student_id = current_student_id()` even by accident. That second guarantee is gone
on purpose, which leaves `visibility = 'public'` in the student's SELECT policy as
the **sole** guard. `0063`'s trailing check asserts it is still there, and section I
of the isolation check tries it: a private note tagged with a student is invisible to
that student while a public note beside it is not. The roster rule moved with the
tag for the same reason — a private note naming a student the author never taught is
refused by the database, not only by the portal's picker. `current_student_id()` is
still NULL for a teacher and NULL compared with `=` is never true; the `is null` in
the write policies is on the plain `student_id` column, a note with no student, which
is a legitimate row and not the stranger `0055`'s rule is about.

`organization_stamp` and `set_updated_at` triggers as every owned table; no
`synced_at` — the only notes that come from elsewhere are WellnessLiving's, and
they are written by trigger from `wl_client_note`, with a link row as their
provenance (`0067`, under "The profile note"). `GRANT`s to
`authenticated` for all four commands, because a policy without one is
`permission denied` rather than a refusal (below). Proven by
[`teacher_note_isolation.sql`](../supabase/checks/teacher_note_isolation.sql).

**Edit history is a child table, written by a trigger, read by the author (0057).**
`app.teacher_note_revision` keeps each PREVIOUS body of a note: the current text
stays on `teacher_note`, every earlier version is a row here, written by a
`BEFORE UPDATE` trigger whenever the body changes. It carries **no
`organization_id`** — a revision's organization is its note's, reached through
`note_id`, exactly as a `*_link` row's is its owned row's. It is **read by the
note's author only** (a student reading a public note still sees only its current
text — history is an authoring aid, and widening it to the student is one more
SELECT policy, deliberately not added), and **writable by nobody through the API**:
`authenticated` holds `SELECT` only and the trigger is `SECURITY DEFINER`, so the
record of an edit cannot be forged or rewritten by the editor. That last point is
the whole reason it is a table with its own grants rather than a column on the
note. Section H of the isolation check proves it.

### The course-recommendation quiz (0059)

Five `app` tables behind the student interest quiz whose result is a
Claude-suggested course. `quiz_question` and `quiz_option` are the quiz itself —
studio config, readable by any signed-in user. `quiz_attempt`, `quiz_answer` and
`quiz_suggestion` are one student's run: the attempt, the answers given, and the
**up to three ranked courses** the model picked (`quiz_suggestion.rank`, 1 = best
fit; `unique (attempt_id, rank)`). The same model call also returns a few **interest
tags** inferred from the answers (including the free text); the server stores them
on `quiz_attempt.interests` (`text[]`), and the home "Things I'm Into" card reads
the latest attempt's. The interests are the model's, not a category mapping of ours.
A sixth table, **`interest_icon`** (`0069`), caches the icon the model assigned to
each tag — one row per unique lowercased tag, globally. The quiz-attempt handler
upserts `(tag, icon)` with `ignoreDuplicates`, so the first model to name a tag
decides its icon and every later occurrence reuses it. The interests API reads this
table instead of hardcoding a single icon.

**A question can offer options, a free-text box, or both.** `quiz_question.allow_text`
turns on a free-text box; a question with option rows and `allow_text = false` is
multiple-choice, one with no options and `allow_text = true` is free-text, and one
with both is a choice plus an optional note. So `quiz_answer.option_id` is
**nullable** and `answer_text` sits beside it, with a check that an answer carries
at least one of the two. The recommender sends the chosen label and the typed text
together to the model.

**The suggestion is snapshotted as text, not a foreign key.** `quiz_suggestion`
holds `course_title`, `course_category`, `teacher_name` and the model's `rationale`
as plain columns. The catalogue the model chooses from is the **`app.course_catalogue`
view** (0061), read **server-side with the service role** at request time. The chosen
course is copied into `app` as text, so no FK is needed. A course renamed in WL later
does not rewrite what a student was once recommended, which is correct.

**The answer is snapshotted as text too (0062).** `quiz_answer` held only
`question_id` and `option_id`, so the wording lived on the question rows and an
in-place reword rewrote the meaning of every old answer. On 13 Oct 2026 three
questions were reworded under 13 saved attempts, and the original wording survived
only in a snapshot file. `quiz_answer` now carries `question_prompt` and
`option_label` as text copied at save time, the same call `quiz_suggestion` makes
for a course. The keys stay and stay `ON DELETE RESTRICT`: they say which row was
answered, the columns say what it said. **Reading what a student was actually asked
is now `quiz_answer.question_prompt` / `option_label`, never a join to
`quiz_question`.** The existing answers were backfilled; for the three reworded
questions the wording is the snapshot's, which is what was live just before the
reword and not necessarily what the earliest attempts saw. From that point on the
record is exact. The standing habit still applies: a question with answers is
retired and replaced, not reworded.

**The catalogue view (`app.course_catalogue`, 0061) unions two sources, grouped by
base course.** A base course is the title before the first `|`, so the many
duration/location variants in WL (`DJ For Everyone | 60 Minutes`,
`| In-Home | 60 Minutes`, …) collapse to one `DJ For Everyone`. It returns one row
per (base course, teacher):

- `public.service` — the 123 real sold courses. `service` carries no teacher of its
  own (`staff_service` is empty here), so a service's teachers are recovered through
  its sessions: `service.k_service → public.session.k_service →
public.session_staff.k_period → public.person.k_staff`. That join is ~46k sessions,
  too heavy to run per quiz submission, so it lives in SQL.
- `app.cohort` — teachers via `class_session → class_session_teacher → teacher`, as
  before.

A base course with no resolvable teacher still appears, once, with `teacher_name`
null (the base titles drive the result, teachers are left-joined on). The view is
`security_invoker = on` like the other cross-schema views, so it runs as the service
role that reads it. (The portal first read cohort data directly; 0061 replaced that
so the far larger `service` catalogue is offered too.)

**Writes are service-role only; the student id comes from the JWT, not the
request.** The route that builds the catalogue and calls Claude also writes the
attempt, answers and suggestion, using the student id it resolved from the caller's
own session — the distinction STATUS.md draws for the uploads route: a
caller-supplied id is the hole, a session-resolved one is not. So `authenticated`
holds **SELECT only** and cannot forge any of it — the same posture as
`teacher_note_revision`, one step wider.

**Reads are RLS, student-owns-own.** `student_id` is denormalised onto
`quiz_answer` and `quiz_suggestion` so each read policy is a plain column
comparison against `app.current_student_id()` and joins nothing (the 42P17 rule).
`organization_stamp` fills the two root tables; the children derive their
organization from their parent. Proven in
[`quiz_isolation.sql`](../supabase/checks/quiz_isolation.sql).

**Policies are evaluated as the caller, including their subqueries.** This is why
`0053`'s four helpers are `security definer` and not merely convenient: a policy
on `app.student` that read `app.identity` inline would itself be filtered by the
policy on `app.identity`, so the lookup meant to establish who you are returns
nothing, and every table reads empty for everybody. It looks exactly like a data
problem.

**A policy without a `GRANT` is not a policy.** `0047` granted `USAGE` on schema
`app` to `authenticated` and then granted table privileges to `service_role`
only — in `public` the question never arises, because Supabase's own bootstrap
sets default privileges there. The result is not an empty read but
`permission denied for table student`, a 42501, which a reviewer reading the
policies alone would never predict. `0053` adds the `SELECT` grants and revokes
`anon` outright.

**The three link tables get no policy, deliberately.** `cohort_link`,
`session_link` and `attendance_link` exist to carry `k_class`, `k_period`,
`dt_start_utc` and `uid` and nothing else. The standing rule is that the portal
reads the hub and never learns WellnessLiving exists, so `service_role` only is
the intended answer rather than an omission.

**RLS enabled with no policies is not a working state.** With RLS on and nothing
granted, `authenticated` sees zero rows including its own — a locked door with no
key. That was the state before `0010`.

No policies on `lead`, `raw_*`, `sync_*` or `staff_pay_rate`. Those are operational
tables and absence of a policy means absence of access.

Proof, not assertion, in two files because they are two different claims:
[`rls_isolation_test.sql`](../supabase/checks/rls_isolation_test.sql) for the
WellnessLiving mirror and
[`portal_auth_isolation.sql`](../supabase/checks/portal_auth_isolation.sql) for the
portal's own tables and the sign-in itself. Both insert two people with different
auth ids, fake each one's JWT the way PostgREST does, check each sees only their
own rows, and roll back. Asserting on zero rows would prove nothing — a policy
returning nothing passes "cannot see another user's data" for the wrong reason.

Both can fail, and `portal_auth_isolation.sql` names the exact policy to drop to
watch it go red.

## `student_parent` — who signs, and why it is a uid (task 042, 0075)

The sign-off form goes to the student's parent. WellnessLiving cannot tell us who
that is: there is **no relationships API** (WL Support, Nov 2026), so an admin
records it in the portal.

**It stores a `uid`, not an email address.** Measured 2 Dec 2026: a parent shown
in WL's Relationships section is themself a WL client with their own profile and
email — student `32277096` → parent `57584618`, both already in `person`
with an address. Pointing at the parent's row means the address is read live from
`person.email`, which every clients sync refreshes. The obvious alternative, a
`parent_email` column filled by the admin, was rejected for the reason
`raw_link` exists: it is a second copy of a value WL owns, and it goes stale
silently — the failure shows up as a form nobody receives, weeks later.
`parent_email` survives only as the fallback for a parent with **no** WL
profile, which is a relationship WL itself cannot display. A check constraint
makes exactly one of the two set: neither is an unmapped student pretending to be
mapped, and both is two addresses with no rule for choosing.

**And since 0089, that fallback carries a name.** `parent_first_name` /
`parent_last_name`, permitted only where `parent_uid` is null and refused
otherwise by `student_parent_typed_name_check`. Two columns rather than one
because the sign-off email greets by first name while the panel shows a full one,
and splitting a single typed field would guess wrongly for every compound given
name. This is not a reversal of 0088 — see "The parent's first name is resolved,
never stored" above for the boundary and why the constraint is where it lands.

**Several relationships per student, exactly one of them receiving** (0083).
Until 0083 the primary key was `uid` — one row per student — so that a studio
with two parents on file had to choose which one signs rather than letting the
code guess, the same judgment `chooseFi` makes for a student in two FI groups.

That reasoning was right about **the recipient** and wrong about **the record**.
Because only one row could exist, recording the father *deleted* the mother: the
portal's "Link parent" silently replaced a relationship the studio wanted to
keep. The studio asked for both (2 Dec 2026), and WL's own Relationships section
shows several, so the portal should mirror it.

0083 separates the two facts one key was carrying at once — *who is related*,
which may be several, and *who receives the form*, which is exactly one. The
guarantee is not weakened but moved, and strengthened on the way: a partial
unique index on `(uid) where is_recipient` says "at most one row may receive",
and a check constraint says "and only a row `app.signoff_can_sign()` accepts may
be that row". A primary key could say neither.

The recipient is a **default, not a mechanism**: a relationship that may sign
takes the flag when the student has none, and nothing ever moves a flag already
held. Removing the recipient leaves the student `held` — no silent promotion of
whoever remains, because a sign-off address is not a thing to infer.

**It lives in `app`, not `public`.** It is portal-authored, admin-managed and
protected by portal RLS — the population 0047 moved out of `public`. The sync
reads it through `public.signoff_parent_recipient()` rather than directly,
because its client addresses `public` only; exposing one function was cheaper
than teaching the shared client about schemas for a single table.

**The eligible set lives in the database** — `app.signoff_can_sign()`, Parent
and Guardian only — because **two repositories** need the same answer: the sync
to decide whether to send, the portal to warn the admin before they save. A rule
copied into both is a rule that will disagree with itself. `child`,
`dependent` and `care_receiver` describe someone who depends on the student and
are refused in SQL *and* in `chooseRecipient`; duplication is the point there,
because that is the one mistake with a victim.

**`is_admin` is a capability, not a third role.**
`identity_one_role_check` (0039) makes student and teacher exclusive, and the
studio admin is normally also a teacher — a third exclusive role would force them
to choose. 0040's projection upserts only
`(uid, k_staff, k_business, ghl_contact_id, synced_at)`, checked before adding
the column, so a sync pass cannot reset it.

Isolation is proven by `supabase/checks/student_parent_isolation.sql`: a
student, a teacher and an anonymous session each read **zero** rows while an
admin reads them all. It creates the rows it asserts on, for the reason
`portal_auth_isolation.sql` gives — zero rows out of an empty table proves
nothing.

## An administrator who is not in WellnessLiving (0077)

`is_admin` (0075) is a capability on an identity, and every identity in this
database is made by 0040's projection from a `person` row. So an administrator
had to exist in WellnessLiving first. The studio’s answer, 2 Dec 2026: that is
not compulsory for the person who administers the studio — a bookkeeper or an
office manager need not be a client or a member of staff.

**The schema already allowed it; nothing could reach it.** 0039 made
`identity.uid` nullable deliberately and indexed it *partially*, so that "many
portal-native rows can coexist with no uid". No code path has ever created one,
and one could not have signed in: `identity_for_email()` matched an address
against `student.email` or `teacher.email`, and an identity with neither role
carries an address nowhere at all.

**Why the address sits on `identity` and not on a new `app.admin` table.** A
role table is how student and teacher work, and it suits them: each carries a
name, contact details, and rows that hang off it. An admin carries one fact — an
address to sign in with. 0075 already settled that admin is a capability rather
than a role, and a table would re-open that, leaving `identity_one_role_check`
a third thing to be exclusive with.

**`admin_name` is not decoration.** `student_parent.mapped_by` points at an
identity and the portal shows who recorded a mapping. A student or teacher
identity has a name on its role row; an identity with neither has one nowhere,
so the audit trail would read "recorded by nothing" for precisely the people
this migration creates. Nullable, with the address as the fallback — refusing
the insert over a display name would be worse.

**Two constraints, both for failures that are otherwise silent.** `admin_email`
may only sit on a row where `is_admin`, because elsewhere it does exactly one
thing — let that address sign in as that person — and would read like a note
while behaving like a credential. And it is unique, case- and space-folded,
because `identity_for_email()` answers NULL when *several* rows match while the
sign-in form answers 202 either way: a duplicated address does not fail loudly,
it stops **both** people signing in and tells neither of them. Refusing the
second write is the only moment anyone finds out.

**The rejected workaround, recorded because it works.** A WL-less admin can be
given an `app.teacher` row with a NULL uid today, by hand, and it signs in. It
is also a lie in the data: 0039 states that "a teacher is a person WL marks with
the staff profile type", the bookkeeper would land on `/teacher` with an empty
roster, and they would be counted wherever teachers are counted. A lie in the
data is the hardest kind to find later.
