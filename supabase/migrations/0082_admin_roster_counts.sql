-- =============================================================================
-- 0082  Take the counts off the rows - an empty view was reporting an empty studio
-- =============================================================================
--
-- THE BUG, reported 2 Dec 2026. An admin removed the only parent link while
-- standing on the "Linked" tab. The page then said:
--
--     0 SDC students     0 still need attention     All 0     Linked 0
--
-- There are 216 students and 216 need attention. Every number on the screen was
-- wrong, and wrong in the most alarming direction: the screen claimed the
-- studio had no clients.
--
-- WHY. 0080 and 0081 returned the counts as window functions on each row, and
-- the portal read them off the first one (`roster[0].total_count`). The counts
-- were computed BEFORE the view filter, which is what made the tab labels
-- correct - but they were still SELECTED THROUGH it. A view that matches no
-- students returns no rows, and a count that travels on a row it no longer has
-- is not a zero, it is an absence that renders as a zero.
--
-- So the counts were correct exactly when they were least needed, and absent in
-- the three cases where the admin most needs to be told what is really there:
-- an empty "Linked" tab, an empty "Needs attention" tab, and a search that
-- matched nobody.
--
-- THE FIX IS STRUCTURAL, not a coalesce in the portal. A number describing the
-- whole roster must not be carried by a row from one page of one view of it.
-- Defaulting the absent value to 216 in TypeScript would have been a guess
-- about data the query had already discarded.
--
--   app.signoff_roster_rows(search)     ONE definition of a roster row and its
--                                       state, narrowed by the search
--   public.signoff_admin_roster(...)    pages one view of it. No counts.
--   public.signoff_admin_roster_counts  one row, ALWAYS - all / attention /
--                                       linked over the search
--
-- The counts function takes no filter: `all`, `attention` and `linked` are all
-- three of them, so the portal picks the one that paginates the view it is on.
-- A filter argument there would have been the view logic written a second time,
-- which is how the two drift apart.
--
-- Safe to re-run.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- The one definition. Both public functions below are views onto this.
--
-- Admin-gated HERE rather than in each caller: one gate that cannot be
-- forgotten by the next function that reads the roster. A non-admin gets no
-- rows, never an error - 0076's rule, so the page renders empty rather than
-- breaking for someone who simply is not an admin.
-- -----------------------------------------------------------------------------
drop function if exists app.signoff_roster_rows(text);

create or replace function app.signoff_roster_rows(p_search text default '')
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
  sort_last         text,
  sort_first        text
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
           -- THE ONE DEFINITION of a row's state (0078). Nothing re-derives it:
           -- not the counts, not the portal.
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
  )
  select b.*
    from base b, q
   where q.raw = ''
      or b.uid = q.raw
      or b.student_name ilike q.pattern
$$;

comment on function app.signoff_roster_rows(text) is
  'Every SDC student an admin may see, with the ONE definition of a row''s state, '
  'narrowed by an optional name-or-uid search. Admin-gated here so no caller can '
  'forget it. Not for the portal directly - public.signoff_admin_roster pages it '
  'and public.signoff_admin_roster_counts counts it.';

revoke execute on function app.signoff_roster_rows(text) from public, anon, authenticated;
grant  execute on function app.signoff_roster_rows(text) to service_role;

-- -----------------------------------------------------------------------------
-- One page of one view. The counts are gone from the return type.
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
  uid               text,
  student_name      text,
  fi_titles         text[],
  parent_uid        text,
  parent_name       text,
  parent_email      text,
  relationship_type text,
  can_sign          boolean,
  mapped_at         timestamptz,
  state             text
)
language sql
stable
security definer
set search_path = ''
as $$
  select r.uid, r.student_name, r.fi_titles, r.parent_uid, r.parent_name,
         r.parent_email, r.relationship_type, r.can_sign, r.mapped_at, r.state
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
  'and anything else means all. NO COUNTS: they are in '
  'signoff_admin_roster_counts, because a view with no rows cannot carry a '
  'number that describes the whole roster (0082). Admin-gated via '
  'app.signoff_roster_rows.';

revoke execute on function public.signoff_admin_roster(int, int, text, text) from public, anon;
grant  execute on function public.signoff_admin_roster(int, int, text, text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- The counts. ALWAYS ONE ROW, which is the entire point of this migration:
-- aggregates with no GROUP BY return a row even over an empty input, so an
-- empty tab now reports a true zero instead of nothing at all.
-- -----------------------------------------------------------------------------
create or replace function public.signoff_admin_roster_counts(p_search text default '')
returns table (
  all_count       bigint,
  attention_count bigint,
  linked_count    bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)                                    as all_count,
         count(*) filter (where r.state <> 'ready')  as attention_count,
         count(*) filter (where r.state =  'ready')  as linked_count
    from app.signoff_roster_rows(p_search) r
$$;

comment on function public.signoff_admin_roster_counts(text) is
  'How many students the search leaves, split by whether they are ready. ALWAYS '
  'returns exactly one row, including when the count is zero and when the caller '
  'is not an admin - so the portal never has to guess at a number the query '
  'discarded (0082). Takes no filter: all / attention / linked are all three, '
  'and the caller picks the one that pages the view it is on.';

revoke execute on function public.signoff_admin_roster_counts(text) from public, anon;
grant  execute on function public.signoff_admin_roster_counts(text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Guards
-- -----------------------------------------------------------------------------
do $$
declare n int;
begin
  -- PostgREST refuses an ambiguous call, so an overload left behind by a
  -- signature change breaks the page rather than shadowing quietly (0078).
  select count(*) into n
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'public' and p.proname = 'signoff_admin_roster';
  if n <> 1 then
    raise exception '0082: expected one signoff_admin_roster, found % (overload)', n;
  end if;

  select count(*) into n
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'public' and p.proname = 'signoff_admin_roster_counts';
  if n <> 1 then
    raise exception '0082: expected one signoff_admin_roster_counts, found %', n;
  end if;

  -- THE BUG THIS MIGRATION EXISTS FOR. The counts must no longer be reachable
  -- on a roster row: if they come back, so does a screen that reports an empty
  -- studio whenever a tab happens to be empty.
  if exists (
    select 1
      from pg_proc p
      join pg_namespace ns on ns.oid = p.pronamespace,
           unnest(p.proargnames) as arg
     where ns.nspname = 'public'
       and p.proname = 'signoff_admin_roster'
       and arg in ('total_count', 'attention_count', 'linked_count')
  ) then
    raise exception '0082: signoff_admin_roster returns a count again - an empty view cannot carry one';
  end if;

  for n in
    select 1 from (values
      ('public.signoff_admin_roster(int, int, text, text)'),
      ('public.signoff_admin_roster_counts(text)')
    ) as f(sig)
    where not exists (
      select 1 from pg_proc p
      join pg_namespace ns on ns.oid = p.pronamespace
      where ns.nspname = 'public'
        and p.oid = f.sig::regprocedure
        and p.prosecdef
        and coalesce(array_to_string(p.proconfig, ','), '') like '%search_path%'
    )
  loop
    raise exception '0082: a roster function is no longer a pinned SECURITY DEFINER';
  end loop;

  -- 0080's lesson: `revoke ... from public` does not remove a role's own grant,
  -- and Supabase grants EXECUTE to anon on every new function in `public`.
  if has_function_privilege('anon', 'public.signoff_admin_roster(int, int, text, text)', 'execute')
     or has_function_privilege('anon', 'public.signoff_admin_roster_counts(text)', 'execute') then
    raise exception '0082: anon can execute a roster function';
  end if;

  -- app.signoff_roster_rows carries the admin gate and is reachable only through
  -- the two wrappers, which are SECURITY DEFINER and owned by the same role.
  if has_function_privilege('anon', 'app.signoff_roster_rows(text)', 'execute')
     or has_function_privilege('authenticated', 'app.signoff_roster_rows(text)', 'execute') then
    raise exception '0082: app.signoff_roster_rows is exposed - it is an internal row source';
  end if;

  if not has_function_privilege('authenticated', 'public.signoff_admin_roster(int, int, text, text)', 'execute')
     or not has_function_privilege('authenticated', 'public.signoff_admin_roster_counts(text)', 'execute') then
    raise exception '0082: authenticated lost a roster function - the portal reads both';
  end if;
end
$$;
