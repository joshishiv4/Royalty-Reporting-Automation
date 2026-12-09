-- =============================================================================
-- 0089  A name for the parent WellnessLiving does not have
-- =============================================================================
--
-- The studio asked (9 Dec 2026) to record the name of a parent who has no
-- WellnessLiving profile, alongside the address they type for them.
--
-- -----------------------------------------------------------------------------
-- THIS ADDS THE NAME COLUMN 0088 SAID THE TABLE DID NOT WANT. READ WHY.
-- -----------------------------------------------------------------------------
--
-- 0088 resolved the parent's first name live from `public.person` and wrote:
-- "`app.student_parent` has no name column and does not want one ... a name
-- copied into the mapping would be a second copy going stale the first time WL
-- corrects a spelling". That reasoning is intact and this file does not weaken
-- it. It rests on there BEING a `person` row whose spelling WL can correct.
--
-- 0088 itself names the case where there is not: "the typed-address fallback
-- (`parent_email` set, `parent_uid` null). WL has no client profile for that
-- person, so there is no `person` row to join and nothing to read a name from."
-- Nothing to read from is also nothing to go stale against. For that row a
-- stored name is not a second copy of a value WL owns - it is the ONLY copy of
-- a value WL has never held and cannot hold, because WL's Relationships
-- section cannot show a person who is not a client.
--
-- So the columns are allowed exactly where the live resolution is impossible,
-- and refused everywhere else. `student_parent_typed_name_check` is what makes
-- that a guarantee rather than a convention: a row with `parent_uid` may not
-- carry a name, so no mapping can ever hold a stale copy of a name WL owns.
-- The rule 0088 established is "never copy a name WL maintains", not "never
-- store a name".
--
-- -----------------------------------------------------------------------------
-- WHY TWO COLUMNS AND NOT ONE `parent_name`
-- -----------------------------------------------------------------------------
--
-- Because the email greets by FIRST name ("Hello Tara,", the studio's wording,
-- 3 Dec 2026) and the panel shows a full one. From a single typed "Tara Deegan"
-- the greeting would have to guess where the first name ends, and it would
-- guess wrongly for every compound given name and every name written
-- family-name-first. Two fields ask the admin once instead of guessing on every
-- send, and they mirror `public.person`, which is the shape the rest of this
-- schema already reads names in.
--
-- Both nullable, independently. A studio that knows only "Mrs Deegan" records
-- a last name and the email still greets "Hello," - which 0088 already made the
-- sender cope with. Refusing the mapping over a display name would hold a
-- child's lessons for the sake of a greeting.
--
-- -----------------------------------------------------------------------------
-- WHERE THE NAME IS READ, AND WHO STILL WINS
-- -----------------------------------------------------------------------------
--
-- Three functions resolve a parent's name, and all three now fall back to the
-- typed one AFTER the person row, never before:
--
--   public.signoff_parent_recipient   the sync's read - the greeting's name
--   public.signoff_student_relations  the panel's list
--   app.signoff_roster_rows           the roster row's Parent column
--
-- `coalesce(person, typed)` in that order is deliberate even though the check
-- constraint means only one can ever be set. It states which is authoritative,
-- so if the constraint were ever relaxed the behaviour would not silently
-- invert - and a reader of the expression learns the rule from it.
--
-- NORMALISED TO NULL, NOT ''. `signoff_student_relations` and
-- `signoff_roster_rows` built `parent_name` as
-- `btrim(coalesce(first,'') || ' ' || coalesce(last,''))`, which returns the
-- EMPTY STRING for a parent with no name rather than null - so the portal has
-- been rendering a blank where it means "nobody told us". Both now normalise
-- through nullif, matching what 0088 did for the greeting, so the portal has
-- one absent to test for instead of two.
--
-- -----------------------------------------------------------------------------
-- SAFE TO RE-RUN
-- -----------------------------------------------------------------------------
--
-- `add column if not exists`, a constraint added only when absent, and
-- `create or replace` on three functions with unchanged signatures and restated
-- grants. The returned shapes gain no keys and lose none - only the VALUE of
-- parent_name / parent_first_name changes, and only for rows that had nothing
-- there. A portal or sync deployed before this migration keeps working.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The columns.
-- -----------------------------------------------------------------------------
alter table app.student_parent
  add column if not exists parent_first_name text,
  add column if not exists parent_last_name  text;

comment on column app.student_parent.parent_first_name is
  'The first name of a parent with NO WellnessLiving profile, as the admin '
  'typed it. Permitted only where parent_uid is null - see '
  'student_parent_typed_name_check. Where WL has the person, their name is read '
  'live from public.person (0088) and this stays null, so no mapping can hold a '
  'stale copy of a name WellnessLiving maintains.';

comment on column app.student_parent.parent_last_name is
  'The last name of a parent with no WellnessLiving profile. Separate from '
  'parent_first_name because the sign-off email greets by first name and '
  'splitting one typed field would guess wrongly for compound given names.';

-- -----------------------------------------------------------------------------
-- 2. The names belong to the typed fallback, and nowhere else.
--
-- WITHOUT THIS the column is a suggestion. An admin who picks a WL client and
-- also types a name would create exactly the stale second copy 0088 refused,
-- and the live resolution would mask it: the person's own name is read first,
-- so the typed one would sit in the table being wrong and never being shown.
-- Discovered the day WL corrected a spelling and the two disagreed, with no
-- symptom in between.
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'app.student_parent'::regclass
       and conname  = 'student_parent_typed_name_check'
  ) then
    alter table app.student_parent
      add constraint student_parent_typed_name_check check (
        parent_uid is null
        or (parent_first_name is null and parent_last_name is null)
      );
  end if;
end
$$;

-- -----------------------------------------------------------------------------
-- 3. The sync's read: the greeting's first name.
--
-- Unchanged in every other respect from 0088, including the shape and the
-- grants. The only difference is the fallback.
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
             coalesce(
               nullif(btrim(p.first_name), ''),
               nullif(btrim(sp.parent_first_name), '')
             ) as parent_first_name,
             app.signoff_can_sign(sp.relationship_type) as can_sign
        from app.student_parent sp
        left join public.person p on p.uid = sp.parent_uid
       where sp.uid = p_uid
         and sp.is_recipient
    ) r
$$;

comment on function public.signoff_parent_recipient(text) is
  'One student''s chosen recipient: the address and the first name, resolved '
  'live from public.person where WL has the parent and read from the mapping '
  'where it does not (0089). NULL when nobody receives; parent_first_name is '
  'NULL when neither source has one, and the sender greets "Hello,". For the '
  'sync, whose client addresses `public` only.';

revoke execute on function public.signoff_parent_recipient(text) from public, anon, authenticated;
grant  execute on function public.signoff_parent_recipient(text) to service_role;

-- -----------------------------------------------------------------------------
-- 4. The panel's list.
--
-- Order and gate untouched (0084's recording order, app.current_is_admin()).
-- -----------------------------------------------------------------------------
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
         coalesce(
           nullif(btrim(coalesce(pp.first_name, '') || ' ' || coalesce(pp.last_name, '')), ''),
           nullif(btrim(coalesce(sp.parent_first_name, '') || ' ' || coalesce(sp.parent_last_name, '')), '')
         ) as parent_name,
         coalesce(pp.email, sp.parent_email)::text as parent_email,
         sp.relationship_type,
         app.signoff_can_sign(sp.relationship_type) as can_sign,
         sp.is_recipient,
         sp.mapped_at
    from app.student_parent sp
    left join public.person pp on pp.uid = sp.parent_uid
   where sp.uid = p_uid
     and app.current_is_admin()
   order by sp.mapped_at, sp.id
$$;

comment on function public.signoff_student_relations(text) is
  'Every relationship recorded for one student, in recording order (0084). '
  'parent_name is read live from public.person, or from the mapping for a '
  'typed-address parent WL does not have (0089), and is NULL rather than '
  'the empty string when neither has a name.';

revoke execute on function public.signoff_student_relations(text) from public, anon;
grant  execute on function public.signoff_student_relations(text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 5. The roster row's Parent column.
--
-- Everything else in this function is 0083's, including the ONE definition of
-- `state` - which is untouched on purpose. A name has never decided whether a
-- row is ready: `unreachable` is about the ADDRESS, and a nameless parent with
-- an address is still `ready` because the form reaches them.
-- -----------------------------------------------------------------------------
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
           coalesce(
             nullif(btrim(coalesce(pp.first_name, '') || ' ' || coalesce(pp.last_name, '')), ''),
             nullif(btrim(coalesce(sp.parent_first_name, '') || ' ' || coalesce(sp.parent_last_name, '')), '')
           ) as parent_name,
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
  'Every SDC student an admin may see, with the ONE definition of a row''s '
  'state, narrowed by an optional name-or-uid search. The joined relationship '
  'is THE RECIPIENT (0083); parent_name falls back to the typed name of a '
  'parent WL does not have (0089). Admin-gated here so no caller can forget it.';

revoke execute on function app.signoff_roster_rows(text) from public, anon, authenticated;
grant  execute on function app.signoff_roster_rows(text) to service_role;

-- -----------------------------------------------------------------------------
-- 6. Guards. Each one fails the migration rather than leaving a half-state.
-- -----------------------------------------------------------------------------
do $$
declare
  probe_student text;
  probe_parent  text;
begin
  -- The constraint exists at all. Without it the columns are a suggestion.
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'app.student_parent'::regclass
       and conname  = 'student_parent_typed_name_check'
  ) then
    raise exception '0089: student_parent_typed_name_check was not created';
  end if;

  -- And it refuses what it exists to refuse: a name beside a parent_uid.
  --
  -- Probed against TWO REAL and DIFFERENT people, and both halves of that
  -- matter. An invented uid is refused by the foreign key before the check is
  -- ever reached, and naming one person as their own parent is refused by
  -- student_parent_not_self_check - which is ALSO a check_violation, so the
  -- handler below would swallow it and this guard would pass having proven
  -- nothing. With fewer than two people there is nothing to probe with, and the
  -- constraint's presence above is all that can be asserted.
  select uid into probe_student from public.person order by uid limit 1;
  select uid into probe_parent  from public.person
   where uid <> coalesce(probe_student, '') order by uid limit 1;

  if probe_student is null or probe_parent is null then
    raise notice '0089: fewer than two person rows - typed-name refusal not exercised';
  else
    begin
      insert into app.student_parent
             (uid, parent_uid, relationship_type, parent_first_name)
      values (probe_student, probe_parent, 'parent', 'Probe');
      raise exception
        '0089: a name was accepted beside parent_uid - the check constraint is not holding';
    exception
      when check_violation then null;          -- what must happen
      when foreign_key_violation then null;    -- refused earlier, for another reason
      when unique_violation then null;         -- ditto
    end;
  end if;

  -- The empty string must not survive as a name. Both list functions build
  -- parent_name by concatenation, so two nulls produce ' ' before btrim and ''
  -- after it; the portal tests for null.
  if nullif(btrim(coalesce(null::text, '') || ' ' || coalesce(null::text, '')), '') is not null then
    raise exception '0089: a nameless parent does not normalise to NULL';
  end if;

  -- The typed name actually reaches the greeting. Only exercisable where such a
  -- mapping exists; 0 of them do on the day this ships, by construction.
  if exists (
    select 1 from app.student_parent
     where is_recipient
       and parent_uid is null
       and nullif(btrim(coalesce(parent_first_name, '')), '') is not null
  ) and not exists (
    select 1
      from app.student_parent sp
     where sp.is_recipient
       and sp.parent_uid is null
       and nullif(btrim(coalesce(sp.parent_first_name, '')), '') is not null
       and public.signoff_parent_recipient(sp.uid) ->> 'parent_first_name'
           = btrim(sp.parent_first_name)
  ) then
    raise exception '0089: a typed first name is not reaching signoff_parent_recipient';
  end if;

  -- The grants each function had before this file still hold. `create or
  -- replace` keeps them, but a fresh database has none to keep.
  if not has_function_privilege('service_role', 'public.signoff_parent_recipient(text)', 'execute') then
    raise exception '0089: service_role lost signoff_parent_recipient';
  end if;
  if has_function_privilege('authenticated', 'public.signoff_parent_recipient(text)', 'execute') then
    raise exception '0089: signoff_parent_recipient became reachable by authenticated';
  end if;
  if not has_function_privilege('authenticated', 'public.signoff_student_relations(text)', 'execute') then
    raise exception '0089: authenticated lost signoff_student_relations';
  end if;
  if has_function_privilege('authenticated', 'app.signoff_roster_rows(text)', 'execute') then
    raise exception '0089: app.signoff_roster_rows became reachable by authenticated';
  end if;
end
$$;
