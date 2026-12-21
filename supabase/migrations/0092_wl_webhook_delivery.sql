-- =============================================================================
-- 0092  wl_webhook_delivery - which WellnessLiving webhooks arrived, and what
--       came of each
--
-- WHY A TABLE. A delivery left no trace but a Vercel log line, so nobody could
-- answer "did WL tell us about every lesson today?" - and on 3 Dec 2026 a whole
-- day of attendance changes was dropped with no way to see it from the database.
-- The end-of-day digest (task 049) now reads this to say how many arrived, for
-- which lessons, and which attended lessons never had one.
--
-- WRITTEN TWICE, ON PURPOSE. The row is inserted BEFORE the work and its outcome
-- filled in after. A function killed half way therefore leaves `outcome` null,
-- which the digest reports as "did not finish" - inserted only at the end, that
-- delivery would be missing and look like one WL never sent.
--
-- IDS ONLY. The body also carries the client's name and contact block; none of it
-- is stored. The digest looks names up from person when it writes the email.
--
-- NO FOREIGN KEYS. A delivery can name an appointment or a student this database
-- has not stored yet, and that is exactly the case worth recording.
--
-- NO CHECK ON outcome / reason. 0085 records what happens when one list lives in
-- both TypeScript and a constraint: they drift, and here the cost would be the
-- record itself. The list is src/sync/wl-webhook-record.ts.
--
-- Only VERIFIED deliveries for our business are stored. A refused one (401) is
-- unauthenticated input and stays a log line.
--
-- Safe to re-run.
-- =============================================================================

create table if not exists public.wl_webhook_delivery (
  id             uuid        primary key default gen_random_uuid(),
  k_business     text        not null,
  received_at    timestamptz not null default now(),
  topic          text,
  k_appointment  text,
  uid            text,
  outcome        text,
  reason         text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

comment on table public.wl_webhook_delivery is
  'One row per verified WellnessLiving webhook delivery for our business (task 049). '
  'WL retries and repeats, so several rows can name one lesson. Ids only, no names.';
comment on column public.wl_webhook_delivery.outcome is
  'What the webhook did with it - src/sync/wl-webhook-record.ts lists the values. '
  'NULL means the work started and never finished.';
comment on column public.wl_webhook_delivery.k_appointment is
  'WL''s appointment key, equal to attendance.k_period for an appointment. Null when '
  'the delivery was about something else.';

-- The digest reads one studio day, and one lesson's deliveries.
create index if not exists wl_webhook_delivery_received_idx
  on public.wl_webhook_delivery (k_business, received_at);
create index if not exists wl_webhook_delivery_appointment_idx
  on public.wl_webhook_delivery (k_appointment);

drop trigger if exists wl_webhook_delivery_set_updated_at on public.wl_webhook_delivery;
create trigger wl_webhook_delivery_set_updated_at
  before update on public.wl_webhook_delivery
  for each row execute function public.set_updated_at();

-- Staff data: RLS on and no policy, so only the service role reads or writes.
alter table public.wl_webhook_delivery enable row level security;

do $$
declare n int;
begin
  if not (select relrowsecurity from pg_class
           where oid = 'public.wl_webhook_delivery'::regclass) then
    raise exception '0092: RLS is not enabled on wl_webhook_delivery';
  end if;
  select count(*) into n from pg_policies
   where schemaname = 'public' and tablename = 'wl_webhook_delivery';
  if n <> 0 then
    raise exception '0092: wl_webhook_delivery has % polic(ies); it must have none', n;
  end if;
end
$$;
