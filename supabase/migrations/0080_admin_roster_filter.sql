-- =============================================================================
-- 0080  The admin roster, filtered - and `anon` revoked from every sign-off
--       function, one of which was leaking a parent's email address
-- =============================================================================
--
-- TWO THINGS, and the second was found by the first. The filter below is the
-- feature; its trailing check "anon cannot execute this" failed on apply, which
-- uncovered that `anon` could execute ALL of these - including one with no
-- admin gate that returns a parent's address. See the second section.
--
--
-- WHY. 0078 pages the roster and sorts what needs attention first. Both are
-- right, and together they hide the work: the moment an admin links a parent,
-- that row leaves the page they are working on and reappears at the far end of
-- the list. Measured 2 Dec 2026 with one mapping recorded - the linked student
-- was row 216 of 216, on page 9, while the admin was on page 2. The only
-- feedback that anything had happened was a counter going 216 -> 215.
--
-- For a backfill of 216 students that is the difference between seeing your
-- work and guessing at it. So the roster can now be asked for one of three
-- views, and the page offers them as tabs.
--
-- THE COUNTS ARE THE AWKWARD PART, and the reason this is a migration rather
-- than a line of TypeScript. Three numbers are needed at once:
--
--   * how many rows match THIS view            - to page through them
--   * how many need attention, over the WHOLE roster  - for the tab
--   * how many are linked, over the WHOLE roster      - for the other tab
--
-- A window function sees whatever the WHERE left behind, so all three cannot
-- come from one level. `counted` computes the two roster-wide figures BEFORE
-- the filter; the outer select counts what survived it. Getting this wrong is
-- not loud: the tabs would simply show the size of the view you are already
-- looking at, which reads as plausible and is useless.
--
-- Replaces 0078's two-argument function. Same name, one more argument with a
-- default, so an existing caller is unaffected. Safe to re-run.
-- =============================================================================

-- Dropped first, for the reason 0078 gives: a new argument WITH A DEFAULT
-- creates an overload rather than replacing, and PostgREST would then have two
-- candidates and refuse the call as ambiguous.
drop function if exists public.signoff_admin_roster(int, int);

create or replace function public.signoff_admin_roster(
  p_limit  int  default 25,
  p_offset int  default 0,
  p_filter text default 'all'
)
returns table (
  uid               text,
  student_name      text,
  fi_titles         text[],
  parent_uid        text,
  parent_name       text,
  parent_email      text,
  relationship_type text,
  can_sign          boolean,
  mapped_at         timestamptz,
  state             text,
  total_count       bigint,
  attention_count   bigint,
  linked_count      bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  with eligible as (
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
           -- THE ONE DEFINITION (0078). The portal renders this; it does not
           -- re-derive it, and neither do the counts below.
           case
             when sp.relationship_type is null then 'unmapped'
             when not app.signoff_can_sign(sp.relationship_type) then 'held'
             when btrim(coalesce(pp.email, sp.parent_email, '')) = '' then 'unreachable'
             else 'ready'
           end as state,
           btrim(coalesce(p.last_name, ''))  as sort_last,
           btrim(coalesce(p.first_name, '')) as sort_first
      from eligible s
      left join public.person p        on p.uid  = s.uid
      left join app.student_parent sp  on sp.uid = s.uid
      left join public.person pp       on pp.uid = sp.parent_uid
     where app.current_is_admin()
  ),
  counted as (
    -- Before the filter, so these describe the roster and not the tab.
    select b.*,
           count(*) filter (where b.state <> 'ready') over () as attention_count,
           count(*) filter (where b.state =  'ready') over () as linked_count
      from base b
  )
  select c.uid, c.student_name, c.fi_titles, c.parent_uid, c.parent_name,
         c.parent_email, c.relationship_type, c.can_sign, c.mapped_at, c.state,
         -- After the filter: this one pages the view the admin is looking at.
         count(*) over () as total_count,
         c.attention_count,
         c.linked_count
    from counted c
   -- An unknown filter shows everything rather than nothing. A typo in a query
   -- string should not look like an empty roster, which is the one thing this
   -- screen must never claim falsely.
   where case lower(btrim(coalesce(p_filter, 'all')))
           when 'attention' then c.state <> 'ready'
           when 'linked'    then c.state =  'ready'
           else true
         end
   -- What needs attention first, as 0078 set it. Within the 'linked' view every
   -- row is ready, so this falls through to the name.
   order by (c.state = 'ready'), c.sort_last, c.sort_first, c.uid
   limit  greatest(1, least(coalesce(p_limit, 25), 200))
  offset greatest(0, coalesce(p_offset, 0))
$$;

comment on function public.signoff_admin_roster(int, int, text) is
  'One page of one view of the SDC roster: p_filter is all | attention | linked, '
  'and anything else is treated as all - a typo in a query string must not look '
  'like an empty roster. total_count counts the VIEW (it pages it); '
  'attention_count and linked_count are computed before the filter and count the '
  'WHOLE roster, because they label the tabs you are not currently on. `state` is '
  'decided here and rendered by the portal (0078). Admin-gated: a non-admin gets '
  'no rows, never an error.';

revoke execute on function public.signoff_admin_roster(int, int, text) from public, anon;
grant  execute on function public.signoff_admin_roster(int, int, text) to authenticated, service_role;

-- =============================================================================
-- `anon` COULD EXECUTE ALL OF THESE, AND ONE OF THEM LEAKED
-- =============================================================================
-- FOUND 2 DEC 2026, by this migration's own trailing check failing on apply.
--
-- `revoke execute ... from public` does NOT remove a grant held directly by a
-- role. Supabase's bootstrap sets default privileges on schema `public` that
-- grant EXECUTE to `anon` and `authenticated` on every function created there -
-- so each of 0075's, 0076's and 0078's functions was granted to `anon` the
-- moment it was created, and the revoke from PUBLIC left that grant standing.
-- 0047 set no such default privileges on schema `app`, which is why the
-- functions over there were never exposed and why this was easy to miss.
--
-- THREE OF THE FOUR WERE HARMLESS: signoff_admin_roster and
-- signoff_admin_person_search check app.current_is_admin() themselves and
-- answer an anonymous caller with zero rows, and signoff_relationship_types is
-- a vocabulary that names no client.
--
-- THE FOURTH WAS NOT. public.signoff_parent_recipient(uid) is SECURITY DEFINER
-- and has NO admin gate, because its only intended caller is the sync holding
-- the service-role key. Reproduced against dev with the public anon key - the
-- one that ships in the browser - and it returned a real parent's address:
--
--     POST /rest/v1/rpc/signoff_parent_recipient  {"p_uid": "<student uid>"}
--     -> 200 {"parent_email": "<a parent's address>", ...}
--
-- Student uids are numeric and sit in page source, so that is an enumerable
-- harvest of parents' email addresses by anyone at all. Defence in depth did
-- not save it: the policies on app.student_parent were never consulted, because
-- SECURITY DEFINER runs as the owner.
--
-- Stated per function rather than looped, and asserted below rather than
-- described, because the failure is silent: the function keeps working for its
-- real caller whether or not anon can also reach it.
-- =============================================================================
revoke execute on function public.signoff_parent_recipient(text)    from public, anon, authenticated;
revoke execute on function public.signoff_admin_person_search(text, int) from public, anon;
revoke execute on function public.signoff_relationship_types()      from public, anon;

grant execute on function public.signoff_parent_recipient(text)          to service_role;
grant execute on function public.signoff_admin_person_search(text, int)  to authenticated, service_role;
grant execute on function public.signoff_relationship_types()            to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Guards.
-- -----------------------------------------------------------------------------
do $$
declare n int;
begin
  -- Exactly one, or PostgREST cannot choose between them.
  select count(*) into n
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'public' and p.proname = 'signoff_admin_roster';
  if n <> 1 then
    raise exception '0080: expected one signoff_admin_roster, found % (overload)', n;
  end if;

  if not exists (
    select 1 from pg_proc p
    join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public'
      and p.proname = 'signoff_admin_roster'
      and p.prosecdef
      and coalesce(array_to_string(p.proconfig, ','), '') like '%search_path%'
  ) then
    raise exception '0080: signoff_admin_roster is no longer a pinned SECURITY DEFINER';
  end if;

  -- Every sign-off function in `public`, not just the one this migration
  -- replaces. The leak above was found by exactly this assertion, so it is
  -- widened rather than satisfied.
  if has_function_privilege('anon', 'public.signoff_admin_roster(int, int, text)', 'execute') then
    raise exception '0080: anon can execute signoff_admin_roster';
  end if;

  if has_function_privilege('anon', 'public.signoff_parent_recipient(text)', 'execute') then
    raise exception '0080: anon can execute signoff_parent_recipient - it returns a parent address';
  end if;

  if has_function_privilege('authenticated', 'public.signoff_parent_recipient(text)', 'execute') then
    raise exception '0080: authenticated can execute signoff_parent_recipient - service_role only';
  end if;

  if has_function_privilege('anon', 'public.signoff_admin_person_search(text, int)', 'execute') then
    raise exception '0080: anon can execute signoff_admin_person_search';
  end if;

  if has_function_privilege('anon', 'public.signoff_relationship_types()', 'execute') then
    raise exception '0080: anon can execute signoff_relationship_types';
  end if;

  -- The sync must keep its own access, or the hourly pass stops resolving
  -- recipients and every lesson quietly holds.
  if not has_function_privilege('service_role', 'public.signoff_parent_recipient(text)', 'execute') then
    raise exception '0080: service_role lost signoff_parent_recipient';
  end if;

  if not has_function_privilege('authenticated', 'public.signoff_admin_roster(int, int, text)', 'execute') then
    raise exception '0080: authenticated lost signoff_admin_roster - the portal reads it';
  end if;
end
$$;
