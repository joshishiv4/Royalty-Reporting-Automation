-- =============================================================================
-- 0081  Search the roster by student
-- =============================================================================
--
-- WHY. 216 students over nine pages, and an admin who wants one of them has to
-- remember which page they were on. The WellnessLiving tab in front of them
-- names the student; typing that name should be the way back to their row.
--
-- WHAT THE SEARCH DOES TO THE COUNTS, which is the only part worth thinking
-- about. 0080 computes the tab counts before the view filter so they describe
-- the whole roster. A search has to narrow them: "Needs attention 215" sitting
-- beside a single search result is not a summary, it is a contradiction.
--
-- So the order is now: search narrows the universe, the tab counts describe
-- what is left, and the view filter splits that. Three levels, each counting
-- the right thing:
--
--   searched   the roster, narrowed by the search box
--   counted    + attention_count / linked_count over THAT
--   outer      + total_count over the view, which pages it
--
-- MATCHES NAME OR uid, because those are the two things visible on the WL
-- profile the admin is reading from. Escaped for LIKE once, in the CTE, as
-- 0076's person search is - a name containing % must search for itself.
--
-- Replaces 0080's three-argument function. Safe to re-run.
-- =============================================================================

-- Dropped first: a new argument WITH A DEFAULT creates an overload rather than
-- replacing, and PostgREST would then refuse the call as ambiguous (0078).
drop function if exists public.signoff_admin_roster(int, int, text);

create or replace function public.signoff_admin_roster(
  p_limit  int  default 25,
  p_offset int  default 0,
  p_filter text default 'all',
  p_search text default ''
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
  searched as (
    select b.*
      from base b, q
     where q.raw = ''
        or b.uid = q.raw
        or b.student_name ilike q.pattern
  ),
  counted as (
    -- Over the SEARCH RESULTS and before the view filter: these label the tabs,
    -- and a tab must describe what the search left rather than the whole roster.
    select s.*,
           count(*) filter (where s.state <> 'ready') over () as attention_count,
           count(*) filter (where s.state =  'ready') over () as linked_count
      from searched s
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
   order by (c.state = 'ready'), c.sort_last, c.sort_first, c.uid
   limit  greatest(1, least(coalesce(p_limit, 25), 200))
  offset greatest(0, coalesce(p_offset, 0))
$$;

comment on function public.signoff_admin_roster(int, int, text, text) is
  'One page of one view of the SDC roster, optionally narrowed by a student name '
  'or uid. The search narrows the universe, attention_count / linked_count '
  'describe WHAT THE SEARCH LEFT (so a tab never contradicts the result it sits '
  'beside), and total_count counts the view, which pages it. p_filter is '
  'all | attention | linked and anything else means all. `state` is decided here '
  'and rendered by the portal (0078). Admin-gated: a non-admin gets no rows, '
  'never an error.';

revoke execute on function public.signoff_admin_roster(int, int, text, text) from public, anon;
grant  execute on function public.signoff_admin_roster(int, int, text, text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Guards. The same set 0080 settled on, against the new signature.
-- -----------------------------------------------------------------------------
do $$
declare n int;
begin
  select count(*) into n
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'public' and p.proname = 'signoff_admin_roster';
  if n <> 1 then
    raise exception '0081: expected one signoff_admin_roster, found % (overload)', n;
  end if;

  if not exists (
    select 1 from pg_proc p
    join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public'
      and p.proname = 'signoff_admin_roster'
      and p.prosecdef
      and coalesce(array_to_string(p.proconfig, ','), '') like '%search_path%'
  ) then
    raise exception '0081: signoff_admin_roster is no longer a pinned SECURITY DEFINER';
  end if;

  -- 0080's lesson: `revoke ... from public` does not remove a role's own grant,
  -- and Supabase grants EXECUTE to anon on every new function in `public`.
  if has_function_privilege('anon', 'public.signoff_admin_roster(int, int, text, text)', 'execute') then
    raise exception '0081: anon can execute signoff_admin_roster';
  end if;

  if not has_function_privilege('authenticated', 'public.signoff_admin_roster(int, int, text, text)', 'execute') then
    raise exception '0081: authenticated lost signoff_admin_roster - the portal reads it';
  end if;
end
$$;
