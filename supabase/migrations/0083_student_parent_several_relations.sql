-- =============================================================================
-- 0083  Several relationships per student, with exactly one receiving the form
-- =============================================================================
--
-- WHAT THIS REVERSES, AND WHY THAT IS NOW RIGHT. 0075 made `uid` the primary
-- key on purpose, and said so:
--
--     "A student may have two parents in WL. A sign-off has one recipient. The
--      primary key on `uid` forces the studio to choose which parent signs
--      rather than letting this code guess."
--
-- That reasoning was about THE RECIPIENT and it is still correct. What it got
-- wrong was conflating the recipient with the record. Because only one row
-- could exist, recording the father meant DELETING the mother - the portal's
-- "Link parent" silently replaced a relationship the studio wanted to keep. The
-- studio asked for both (2 Dec 2026), which is the right ask: WL's Relationships
-- section shows several, and the portal should mirror what WL shows.
--
-- So this separates the two facts that one primary key was carrying at once:
--
--     WHO IS RELATED to this student   - may be several  -> surrogate key
--     WHO RECEIVES the form            - exactly one     -> is_recipient flag
--
-- 0075's guarantee is not weakened, it is moved: it now lives in a partial
-- unique index on (uid) WHERE is_recipient, which is a stronger statement than a
-- primary key was. A primary key said "one row"; this says "one row may receive,
-- and only a row that is allowed to sign may be that row".
--
-- THE STUDIO'S RULE, taken literally, is ambiguous twice over: "the mail send to
-- relationship type is parent" gives TWO recipients for a mother and a father,
-- and NO recipient for a guardian-only student, whom the studio has already said
-- may sign. So the rule becomes a DEFAULT rather than the mechanism - see the
-- trigger below, which is where that interpretation is written down.
--
-- Safe to re-run.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The new columns.
--
-- A SURROGATE KEY RATHER THAN (uid, parent_uid). A natural key over those two
-- cannot express the typed-address case: `parent_uid` is null for a parent with
-- no WL profile, and a null in a primary key is not allowed. The uniqueness that
-- a composite key would have given is restored below as two partial indexes,
-- one per address kind, which is what the data actually means.
-- -----------------------------------------------------------------------------
alter table app.student_parent
  add column if not exists id uuid not null default gen_random_uuid();

alter table app.student_parent
  add column if not exists is_recipient boolean not null default false;

comment on column app.student_parent.id is
  'Surrogate key. The table held one row per student until 0083; it now holds '
  'one row per RELATIONSHIP, so the student''s uid can no longer identify a row.';

comment on column app.student_parent.is_recipient is
  'Does this relationship receive the lesson sign-off form? Exactly one row per '
  'student may hold it (partial unique index), and only a row whose type '
  'app.signoff_can_sign() accepts (check constraint). This is the guarantee '
  '0075 was making with a primary key, stated directly instead of as a '
  'side-effect of the table''s shape.';

-- -----------------------------------------------------------------------------
-- 2. Move the primary key, keeping the rows.
--
-- MOVE, NOT RECREATE. This table is applied in dev and holds real mappings an
-- admin typed by hand from WL's back office - data that exists nowhere else,
-- because WL has no relationships API to re-read it from. A drop-and-recreate
-- would be a silent data loss dressed as a schema change.
-- -----------------------------------------------------------------------------
do $$
declare
  v_pk_cols text[];
begin
  select array_agg(a.attname order by a.attnum)
    into v_pk_cols
    from pg_constraint c
    join pg_attribute  a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
   where c.conrelid = 'app.student_parent'::regclass
     and c.contype  = 'p';

  if v_pk_cols = array['uid'] then
    alter table app.student_parent drop constraint student_parent_pkey;
    alter table app.student_parent add constraint student_parent_pkey primary key (id);
  elsif v_pk_cols is null then
    alter table app.student_parent add constraint student_parent_pkey primary key (id);
  end if;
  -- Already keyed on id: nothing to do, which is what makes this re-runnable.
end
$$;

-- Dropping a primary key leaves attnotnull in place, but say it rather than
-- rely on it: a student uid is what every row is about.
alter table app.student_parent alter column uid set not null;

-- -----------------------------------------------------------------------------
-- 3. What may not be recorded twice.
--
-- Two partial indexes rather than one composite unique, because a relationship
-- is reached EITHER by the parent's WL uid OR by a typed address (0075's
-- student_parent_one_address_check), never both, and a unique index treats two
-- nulls as distinct - so a single index over both columns would happily accept
-- the same typed address twice.
--
-- The email is compared lower(btrim(...)): "Tara@x.com " and "tara@x.com" are
-- one address, and an admin typing the same parent twice should be told so by
-- the database rather than discovering it as two rows in the panel.
-- -----------------------------------------------------------------------------
create unique index if not exists student_parent_uid_parent_uid_key
  on app.student_parent (uid, parent_uid)
  where parent_uid is not null;

create unique index if not exists student_parent_uid_parent_email_key
  on app.student_parent (uid, lower(btrim(parent_email)))
  where parent_email is not null;

-- -----------------------------------------------------------------------------
-- 4. Exactly one recipient, and only an eligible one.
--
-- ENFORCED, NOT TRUSTED. Two rows holding the flag would mean two sign-off
-- emails for one lesson, and phase 3 files ONE pdf per lesson - so the second
-- form would overwrite the first's filing rather than fail loudly. A partial
-- unique index makes that state unreachable instead of unlikely.
-- -----------------------------------------------------------------------------
create unique index if not exists student_parent_one_recipient_idx
  on app.student_parent (uid)
  where is_recipient;

-- A CHECK THAT CALLS A FUNCTION, deliberately. app.signoff_can_sign() is
-- immutable, so this is legal, and it keeps ONE definition of who may sign for
-- both repositories (0075's reason for putting it in the database at all).
--
-- THE KNOWN COST: Postgres does not re-validate existing rows when a function a
-- check depends on is redefined. If signoff_can_sign() ever narrows - dropping
-- `guardian`, say - rows already flagged keep the flag until something touches
-- them. That is why the guard at the foot of this file asserts the invariant
-- over the live table rather than trusting the constraint alone, and why
-- narrowing that function must come with a migration that re-checks these rows.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'app.student_parent'::regclass
       and conname  = 'student_parent_recipient_can_sign_check'
  ) then
    alter table app.student_parent
      add constraint student_parent_recipient_can_sign_check
      check (not is_recipient or app.signoff_can_sign(relationship_type));
  end if;
end
$$;

-- -----------------------------------------------------------------------------
-- 5. The existing rows become recipients where they are eligible.
--
-- Every row in this table today IS the student's only mapping, so each one is
-- the recipient the sync has been using. Leaving them unflagged would silently
-- stop every sign-off email the moment this migration applied - the recipient
-- function below returns the flagged row, and nothing would be flagged.
--
-- A row whose type cannot sign is left unflagged ON PURPOSE: it was already
-- `held` before this migration (signoff_parent_recipient returned can_sign
-- false and the sync declined to send), and it stays held after. The check
-- constraint above would refuse the flag anyway.
-- -----------------------------------------------------------------------------
update app.student_parent sp
   set is_recipient = true
 where app.signoff_can_sign(sp.relationship_type)
   and not exists (
     select 1 from app.student_parent other
      where other.uid = sp.uid
        and other.is_recipient
   );

-- -----------------------------------------------------------------------------
-- 6. The default: a new relationship takes the flag when nothing holds it.
--
-- WHAT THE STUDIO SAID: "The mail send to relationship type is parent."
--
-- HOW THAT IS READ HERE, and why it is slightly wider than the words. The rule
-- is applied to ANY type signoff_can_sign() accepts - today parent and guardian
-- - rather than to `parent` alone. The studio decided on the same day that a
-- guardian may sign; a guardian-only student under the literal reading would be
-- recorded, be eligible, and still never receive anything until an admin
-- performed a second action the page gives no reason to perform. That is the
-- "held forever" case the task exists to remove.
--
-- WHAT IT DOES NOT DO: move a flag that is already held. Adding a father when
-- the mother receives leaves the mother receiving. Insertion order picks the
-- DEFAULT; the admin picks the ANSWER, through signoff_set_recipient() below.
-- Promoting the newest row would be this code guessing which parent the studio
-- meant, which is precisely what 0075 refused to do.
-- -----------------------------------------------------------------------------
create or replace function app.student_parent_default_recipient()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.is_recipient then
    return new;
  end if;

  if app.signoff_can_sign(new.relationship_type)
     and not exists (
       select 1 from app.student_parent other
        where other.uid = new.uid
          and other.is_recipient
     ) then
    new.is_recipient := true;
  end if;

  return new;
end
$$;

comment on function app.student_parent_default_recipient() is
  'BEFORE INSERT: a relationship that may sign takes the recipient flag when the '
  'student has none. Honours the studio''s "the mail send to relationship type is '
  'parent" as a DEFAULT (2 Dec 2026), widened to any type signoff_can_sign() '
  'accepts so a guardian-only student is not held forever. Never moves a flag '
  'that is already held - that choice is the admin''s.';

drop trigger if exists student_parent_default_recipient on app.student_parent;
create trigger student_parent_default_recipient
  before insert on app.student_parent
  for each row execute function app.student_parent_default_recipient();

-- -----------------------------------------------------------------------------
-- 7. The sync's read. THE SHAPE IS UNCHANGED, AND THAT IS THE TEST.
--
-- Same name, same argument, same jsonb keys. The sync does not learn that
-- several rows now exist, because the question it asks - "who receives this
-- student's form, and may they sign?" - still has exactly one answer.
--
-- THE ONE-WORD FIX THAT MATTERS: `where sp.is_recipient`. Without it this
-- function would not error on a student with two relationships; a SQL function
-- declared `returns jsonb` over a multi-row body returns the FIRST row. It
-- would have picked a parent by physical row order and kept doing it quietly -
-- the exact "first of several" ambiguity 0075's header called out as the thing
-- that must never be allowed to look like an answer.
-- -----------------------------------------------------------------------------
create or replace function public.signoff_parent_recipient(p_uid text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select to_jsonb(r)
    from (
      select sp.uid,
             sp.parent_uid,
             sp.relationship_type,
             coalesce(p.email, sp.parent_email) as parent_email,
             app.signoff_can_sign(sp.relationship_type) as can_sign
        from app.student_parent sp
        left join public.person p on p.uid = sp.parent_uid
       where sp.uid = p_uid
         and sp.is_recipient
    ) r
$$;

comment on function public.signoff_parent_recipient(text) is
  'The one relationship that receives this student''s sign-off form: the address '
  'resolved live from person.email, and whether that relationship may sign. NULL '
  'when nobody receives - which since 0083 covers BOTH "nobody is recorded" and '
  '"relationships are recorded but none of them receives", because removing the '
  'recipient leaves a student held rather than promoting whoever remains. Shape '
  'deliberately unchanged across 0083 so the sync needs no edit.';

revoke execute on function public.signoff_parent_recipient(text) from public, anon, authenticated;
grant  execute on function public.signoff_parent_recipient(text) to service_role;

-- -----------------------------------------------------------------------------
-- 8. The roster row: the recipient, plus how many others there are.
--
-- WHICH RELATIONSHIP THE ROW SHOWS. The join is `and sp.is_recipient`, not
-- "the first" or "the newest". The Parent column answers ONE question - where
-- does this student's sign-off go - and showing a sibling there because they
-- happened to be recorded first would answer it wrongly while looking entirely
-- reasonable. A wrong answer that looks right is worse than a blank.
--
-- WHY A COUNT MAY RIDE ON THE ROW HERE, when 0082 took three counts OFF it.
-- 0082's counts described THE WHOLE ROSTER, so a view matching no students had
-- no row to carry them and the page read an absence as zero. relationship_count
-- describes THIS STUDENT. It cannot outlive its row, because it is a fact about
-- the row. The rule 0082 established is "a total must not travel on a row a
-- filter can remove", not "rows may not carry numbers".
--
-- THE STATE OF A STUDENT WITH RELATIONSHIPS BUT NO RECIPIENT is `held`, not
-- `unmapped`. An admin removed the recipient and two siblings remain: the
-- studio HAS recorded something, and telling them "no parent recorded" would
-- send them to look for work that is already done. `held` is the existing word
-- for "recorded, and no email will come of it".
-- -----------------------------------------------------------------------------
drop function if exists app.signoff_roster_rows(text);

create or replace function app.signoff_roster_rows(p_search text default '')
returns table (
  uid                text,
  student_name       text,
  fi_titles          text[],
  parent_uid         text,
  parent_name        text,
  parent_email       text,
  relationship_type  text,
  can_sign           boolean,
  mapped_at          timestamptz,
  relationship_count bigint,
  state              text,
  sort_last          text,
  sort_first         text
)
language sql
stable
security definer
set search_path = ''
as $$
  with q as (
    select btrim(coalesce(p_search, '')) as raw,
           '%' ||
           replace(replace(replace(btrim(coalesce(p_search, '')), '\', '\\'), '%', '\%'), '_', '\_')
           || '%' as pattern
  ),
  eligible as (
    select mgm.uid
      from public.member_group_member mgm
      join public.member_group mg on mg.k_member_group = mgm.k_member_group
     where lower(btrim(mg.title)) = 'sdc clients'
  ),
  base as (
    select s.uid,
           btrim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) as student_name,
           coalesce(
             (select array_agg(mg2.title order by mg2.title)
                from public.member_group_member m2
                join public.member_group mg2 on mg2.k_member_group = m2.k_member_group
               where m2.uid = s.uid
                 and lower(btrim(mg2.title)) <> 'sdc clients'),
             array[]::text[]
           ) as fi_titles,
           sp.parent_uid,
           btrim(coalesce(pp.first_name, '') || ' ' || coalesce(pp.last_name, '')) as parent_name,
           coalesce(pp.email, sp.parent_email)::text as parent_email,
           sp.relationship_type,
           case when sp.relationship_type is null then null
                else app.signoff_can_sign(sp.relationship_type) end as can_sign,
           sp.mapped_at,
           (select count(*)
              from app.student_parent a
             where a.uid = s.uid) as relationship_count,
           -- THE ONE DEFINITION of a row's state (0078, widened by 0083).
           -- Nothing re-derives it: not the counts, not the portal.
           case
             when not exists (select 1 from app.student_parent a where a.uid = s.uid)
               then 'unmapped'
             when sp.id is null
               then 'held'
             when not app.signoff_can_sign(sp.relationship_type)
               then 'held'
             when btrim(coalesce(pp.email, sp.parent_email, '')) = ''
               then 'unreachable'
             else 'ready'
           end as state,
           btrim(coalesce(p.last_name, ''))  as sort_last,
           btrim(coalesce(p.first_name, '')) as sort_first
      from eligible s
      left join public.person p       on p.uid  = s.uid
      left join app.student_parent sp on sp.uid = s.uid and sp.is_recipient
      left join public.person pp      on pp.uid = sp.parent_uid
     where app.current_is_admin()
  )
  select b.*
    from base b, q
   where q.raw = ''
      or b.uid = q.raw
      or b.student_name ilike q.pattern
$$;

comment on function app.signoff_roster_rows(text) is
  'Every SDC student an admin may see, with the ONE definition of a row''s state, '
  'narrowed by an optional name-or-uid search. Since 0083 the joined relationship '
  'is THE RECIPIENT, never merely the first recorded, and relationship_count says '
  'how many the student has in total. Admin-gated here so no caller can forget it.';

revoke execute on function app.signoff_roster_rows(text) from public, anon, authenticated;
grant  execute on function app.signoff_roster_rows(text) to service_role;

-- -----------------------------------------------------------------------------
-- 9. One page of one view, now carrying the count.
-- -----------------------------------------------------------------------------
drop function if exists public.signoff_admin_roster(int, int, text);
drop function if exists public.signoff_admin_roster(int, int, text, text);

create or replace function public.signoff_admin_roster(
  p_limit  int  default 25,
  p_offset int  default 0,
  p_filter text default 'all',
  p_search text default ''
)
returns table (
  uid                text,
  student_name       text,
  fi_titles          text[],
  parent_uid         text,
  parent_name        text,
  parent_email       text,
  relationship_type  text,
  can_sign           boolean,
  mapped_at          timestamptz,
  relationship_count bigint,
  state              text
)
language sql
stable
security definer
set search_path = ''
as $$
  select r.uid, r.student_name, r.fi_titles, r.parent_uid, r.parent_name,
         r.parent_email, r.relationship_type, r.can_sign, r.mapped_at,
         r.relationship_count, r.state
    from app.signoff_roster_rows(p_search) r
   -- An unknown filter shows everything rather than nothing. A typo in a query
   -- string must not look like an empty roster.
   where case lower(btrim(coalesce(p_filter, 'all')))
           when 'attention' then r.state <> 'ready'
           when 'linked'    then r.state =  'ready'
           else true
         end
   -- Students needing attention first: that is where the work is. Within each
   -- group, by name, so a row keeps its place between visits.
   order by (r.state = 'ready'), r.sort_last, r.sort_first, r.uid
   limit  greatest(1, least(coalesce(p_limit, 25), 200))
  offset greatest(0, coalesce(p_offset, 0))
$$;

comment on function public.signoff_admin_roster(int, int, text, text) is
  'One page of one view of the SDC roster. p_filter is all | attention | linked '
  'and anything else means all. The relationship shown is THE RECIPIENT (0083), '
  'with relationship_count saying how many the student has. Still NO roster-wide '
  'counts - those are in signoff_admin_roster_counts, because a view with no rows '
  'cannot carry a number that describes the whole roster (0082).';

revoke execute on function public.signoff_admin_roster(int, int, text, text) from public, anon;
grant  execute on function public.signoff_admin_roster(int, int, text, text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 10. The panel's list.
--
-- The roster row carries the recipient only, because that is the question the
-- roster answers. Opening a student asks a different one - "what does WL show
-- for this child?" - and that answer is every relationship, in a stable order
-- with the recipient first.
--
-- THE ORDER HERE IS SUPERSEDED BY 0084. Putting the recipient first made the
-- list reorder under the "Make recipient" button - the one action performed
-- while reading it - so the row under the pointer became a different person at
-- the moment of the click, with Remove sitting in the same column. 0084 orders
-- by when each relationship was recorded, which no button on the page changes.
--
-- RETURNS NO ROWS for a non-admin rather than raising: 0076's rule, so the
-- panel renders empty for someone who simply is not an admin.
-- -----------------------------------------------------------------------------
drop function if exists public.signoff_student_relations(text);

create or replace function public.signoff_student_relations(p_uid text)
returns table (
  id                uuid,
  uid               text,
  parent_uid        text,
  parent_name       text,
  parent_email      text,
  relationship_type text,
  can_sign          boolean,
  is_recipient      boolean,
  mapped_at         timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select sp.id,
         sp.uid,
         sp.parent_uid,
         btrim(coalesce(pp.first_name, '') || ' ' || coalesce(pp.last_name, '')) as parent_name,
         coalesce(pp.email, sp.parent_email)::text as parent_email,
         sp.relationship_type,
         app.signoff_can_sign(sp.relationship_type) as can_sign,
         sp.is_recipient,
         sp.mapped_at
    from app.student_parent sp
    left join public.person pp on pp.uid = sp.parent_uid
   where sp.uid = p_uid
     and app.current_is_admin()
   order by sp.is_recipient desc, sp.mapped_at, sp.id
$$;

comment on function public.signoff_student_relations(text) is
  'Every relationship recorded for one student, recipient first. SUPERSEDED BY '
  '0084, which orders by when each was recorded instead - the recipient sorting '
  'to the top made the list rearrange itself under the button that moves it. '
  'The panel''s list (0083). Admin-gated by app.current_is_admin(), and returns '
  'no rows rather than raising for a non-admin.';

revoke execute on function public.signoff_student_relations(text) from public, anon;
grant  execute on function public.signoff_student_relations(text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 11. Moving the flag.
--
-- SECURITY INVOKER, UNLIKE EVERY READ ABOVE, and that is the point. The reads
-- are definer because they join tables an admin has no direct grant on. This
-- WRITES app.student_parent, where 0075's four policies already say exactly who
-- may write and 0079 granted the table to `authenticated`. A definer function
-- here would bypass those policies and replace them with an `if` - a second
-- copy of the rule, in a place where disagreeing with the first is silent.
-- A teacher calling this gets an RLS refusal from Postgres, not a 403 from us.
--
-- CLEAR THEN SET, in that order. The partial unique index on (uid) where
-- is_recipient is checked per statement, so setting the new flag before
-- clearing the old one would collide with it. Both statements are in one
-- transaction, so no moment exists in which the student has two recipients or,
-- visible to anyone else, none.
--
-- A TYPE THAT CANNOT SIGN IS REFUSED HERE BY THE CHECK CONSTRAINT, not by a
-- test in this body. Making a sibling the recipient has to be impossible
-- through every door, including a hand-written UPDATE.
-- -----------------------------------------------------------------------------
create or replace function public.signoff_set_recipient(p_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid text;
  v_row jsonb;
begin
  -- RLS applies to this read, so a caller who may not see the row gets the same
  -- answer as one asking about a row that does not exist. That is deliberate:
  -- the two must not be distinguishable from outside.
  select sp.uid into v_uid
    from app.student_parent sp
   where sp.id = p_id;

  if v_uid is null then
    raise exception 'signoff_set_recipient: no such relationship, or not yours to change'
      using errcode = 'no_data_found';
  end if;

  update app.student_parent
     set is_recipient = false
   where uid = v_uid
     and is_recipient
     and id <> p_id;

  update app.student_parent
     set is_recipient = true
   where id = p_id
  returning to_jsonb(student_parent) into v_row;

  if v_row is null then
    raise exception 'signoff_set_recipient: the relationship could not be updated'
      using errcode = 'insufficient_privilege';
  end if;

  return v_row;
end
$$;

comment on function public.signoff_set_recipient(uuid) is
  'Move the sign-off recipient to this relationship, clearing the student''s '
  'previous one in the same transaction. SECURITY INVOKER on purpose: '
  'app.student_parent''s RLS policies (0075) are the permission, not an `if` in '
  'this body. A type that cannot sign is refused by the table''s check '
  'constraint, so the rule holds through every door (0083).';

revoke execute on function public.signoff_set_recipient(uuid) from public, anon;
grant  execute on function public.signoff_set_recipient(uuid) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 12. Guards. An assertion that fails loudly beats a schema that is quietly wrong.
--
-- ONLY PERMANENT INVARIANTS ARE ASSERTED HERE, and the omission is deliberate.
-- "Every student with an eligible relationship has a recipient" is true the
-- instant the backfill above runs, and FALSE the first time an admin removes a
-- recipient and leaves two siblings behind - which 0083 exists to allow. An
-- assertion that holds only at apply time turns "safe to re-run" into a lie the
-- next time anyone runs it.
-- -----------------------------------------------------------------------------
do $$
declare
  n        int;
  v_pk     text[];
begin
  -- The key actually moved. A primary key still on `uid` means the table never
  -- left one-row-per-student and everything below is decoration.
  select array_agg(a.attname order by a.attnum) into v_pk
    from pg_constraint c
    join pg_attribute  a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
   where c.conrelid = 'app.student_parent'::regclass
     and c.contype  = 'p';
  if v_pk is distinct from array['id'] then
    raise exception '0083: student_parent primary key is %, expected {id}', v_pk;
  end if;

  -- At most one recipient per student, enforced rather than trusted.
  if not exists (
    select 1 from pg_indexes
     where schemaname = 'app' and indexname = 'student_parent_one_recipient_idx'
  ) then
    raise exception '0083: the one-recipient index is missing - two forms could go out for one lesson';
  end if;

  if not exists (
    select 1 from pg_indexes
     where schemaname = 'app' and indexname = 'student_parent_uid_parent_uid_key'
  ) or not exists (
    select 1 from pg_indexes
     where schemaname = 'app' and indexname = 'student_parent_uid_parent_email_key'
  ) then
    raise exception '0083: a duplicate-relationship index is missing';
  end if;

  if not exists (
    select 1 from pg_constraint
     where conrelid = 'app.student_parent'::regclass
       and conname  = 'student_parent_recipient_can_sign_check'
  ) then
    raise exception '0083: the recipient-can-sign check is missing';
  end if;

  if not exists (
    select 1 from pg_trigger
     where tgrelid = 'app.student_parent'::regclass
       and tgname  = 'student_parent_default_recipient'
       and not tgisinternal
  ) then
    raise exception '0083: the default-recipient trigger is missing';
  end if;

  -- THE DATA, not just the schema. The check constraint calls a function, and
  -- Postgres does not re-validate rows when that function is redefined - so the
  -- rows themselves are checked here, where narrowing signoff_can_sign() would
  -- be caught on the next apply instead of by a parent receiving nothing.
  select count(*) into n
    from app.student_parent sp
   where sp.is_recipient
     and not app.signoff_can_sign(sp.relationship_type);
  if n > 0 then
    raise exception '0083: % recipient row(s) hold a type that cannot sign', n;
  end if;

  select count(*) into n
    from (select sp.uid from app.student_parent sp
           where sp.is_recipient
           group by sp.uid having count(*) > 1) d;
  if n > 0 then
    raise exception '0083: % student(s) have more than one recipient', n;
  end if;

  -- PostgREST refuses an ambiguous call, so an overload left behind by a
  -- signature change breaks the page rather than shadowing quietly (0078).
  for n in
    select 1 from (values
      ('signoff_admin_roster'),
      ('signoff_admin_roster_counts'),
      ('signoff_student_relations'),
      ('signoff_set_recipient'),
      ('signoff_parent_recipient')
    ) as f(nm)
    where (select count(*) from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public' and p.proname = f.nm) <> 1
  loop
    raise exception '0083: a public signoff function is missing or overloaded';
  end loop;

  -- THE SYNC'S CONTRACT. 0083 is allowed to change what the recipient IS; it is
  -- not allowed to change what the sync has to call or what it gets back. If
  -- this signature ever stops being (text) -> jsonb, the sync breaks at runtime
  -- in a cron job nobody is watching.
  if not exists (
    select 1 from pg_proc p
      join pg_namespace ns on ns.oid = p.pronamespace
     where ns.nspname = 'public'
       and p.proname  = 'signoff_parent_recipient'
       and pg_get_function_identity_arguments(p.oid) = 'p_uid text'
       and pg_get_function_result(p.oid) = 'jsonb'
  ) then
    raise exception '0083: signoff_parent_recipient changed shape - the sync calls it';
  end if;

  -- 0080's lesson: `revoke ... from public` does not remove a role's own grant,
  -- and Supabase grants EXECUTE to anon on every new function in `public`.
  for n in
    select 1 from (values
      ('public.signoff_admin_roster(int, int, text, text)'),
      ('public.signoff_admin_roster_counts(text)'),
      ('public.signoff_student_relations(text)'),
      ('public.signoff_set_recipient(uuid)'),
      ('public.signoff_parent_recipient(text)')
    ) as f(sig)
    where has_function_privilege('anon', f.sig::regprocedure, 'execute')
  loop
    raise exception '0083: anon can execute a signoff function';
  end loop;

  -- The internal row source stays internal.
  if has_function_privilege('anon', 'app.signoff_roster_rows(text)', 'execute')
     or has_function_privilege('authenticated', 'app.signoff_roster_rows(text)', 'execute') then
    raise exception '0083: app.signoff_roster_rows is exposed - it is an internal row source';
  end if;

  -- And the portal keeps what it reads and writes.
  for n in
    select 1 from (values
      ('public.signoff_admin_roster(int, int, text, text)'),
      ('public.signoff_admin_roster_counts(text)'),
      ('public.signoff_student_relations(text)'),
      ('public.signoff_set_recipient(uuid)')
    ) as f(sig)
    where not has_function_privilege('authenticated', f.sig::regprocedure, 'execute')
  loop
    raise exception '0083: authenticated lost a function the admin page needs';
  end loop;

  -- The sync's read is service_role only - it resolves a parent's address.
  if has_function_privilege('authenticated', 'public.signoff_parent_recipient(text)', 'execute') then
    raise exception '0083: signoff_parent_recipient is reachable by authenticated';
  end if;
end
$$;
