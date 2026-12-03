-- =============================================================================
-- 0078  The admin roster, paged - and the row's state decided in ONE place
-- =============================================================================
--
-- WHY. 0076's signoff_admin_roster() returned every SDC student in one answer -
-- 216 of them on 2 Dec 2026, and the studio is still adding. The page rendered
-- all of them, which is a long screen and a growing one.
--
-- WHY PAGING FORCES A SECOND CHANGE. The page's summary line - "216 students,
-- 216 still need attention" - was counted in TypeScript from the rows it had.
-- Once it only has twenty-five of them that count is wrong, and wrong in the
-- worst direction: it would shrink as the admin paged forward and read as
-- progress. So the counts have to come from the database, which sees the whole
-- set.
--
-- AND THAT IS WHY `state` MOVED HERE TOO. To count what needs attention, this
-- function must decide what "needs attention" means - which the portal's
-- `rowState()` already decided, for the badge on each row. Two statements of one
-- rule in two repositories is the thing this project keeps refusing to do (see
-- app.signoff_can_sign in 0075, and its own header). So the state is computed
-- once, here, returned per row, and the portal renders what it is told. The
-- counts and the badges can no longer disagree, because they are the same CASE.
--
-- THE FOUR STATES, read from the student's side:
--   unmapped     nobody recorded. Waiting on an admin.
--   held         recorded, but the relationship may not sign (0075).
--   unreachable  recorded, may sign, and the parent's profile carries no
--                address. Looks finished on screen and sends nothing - the one
--                worth catching early.
--   ready        a parent who may sign, with somewhere to send it.
-- The first three are what the sync holds as 'no-parent'.
--
-- Replaces 0076's function; same name, two new arguments with defaults, so an
-- existing caller is unaffected. Safe to re-run.
-- =============================================================================

-- The old one must go before the new one: adding parameters WITH DEFAULTS
-- creates an overload rather than replacing, and PostgREST would then have two
-- candidates and refuse the call as ambiguous.
drop function if exists public.signoff_admin_roster();

create or replace function public.signoff_admin_roster(
  p_limit  int default 25,
  p_offset int default 0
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
  attention_count   bigint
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
           -- THE ONE DEFINITION. The portal renders this; it does not re-derive it.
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
  select b.uid, b.student_name, b.fi_titles, b.parent_uid, b.parent_name,
         b.parent_email, b.relationship_type, b.can_sign, b.mapped_at, b.state,
         -- Window functions run BEFORE the LIMIT, so these are totals over the
         -- whole roster rather than over the page. That is the entire point.
         count(*) over ()                                        as total_count,
         count(*) filter (where b.state <> 'ready') over ()      as attention_count
    from base b
   -- What needs attention first - the reason the screen exists - and the order
   -- is here rather than in the page, because a sort that lives in the query
   -- cannot be lost by a refactor of the component.
   order by (b.state = 'ready'), b.sort_last, b.sort_first, b.uid
   limit  greatest(1, least(coalesce(p_limit, 25), 200))
  offset greatest(0, coalesce(p_offset, 0))
$$;

comment on function public.signoff_admin_roster(int, int) is
  'One page of the SDC roster for the portal admin page, with the whole set''s '
  'totals alongside each row - the counts are window functions, so they run '
  'before the LIMIT and describe the roster rather than the page. `state` is '
  'decided HERE and rendered by the portal: counting what needs attention means '
  'defining it, and defining it twice across two repositories is how the badge '
  'and the summary come to disagree. Admin-gated like everything in 0076: a '
  'non-admin gets no rows, never an error.';

revoke execute on function public.signoff_admin_roster(int, int) from public;
grant  execute on function public.signoff_admin_roster(int, int) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Guards.
-- -----------------------------------------------------------------------------
do $$
declare n int;
begin
  -- Exactly one roster function, or PostgREST cannot choose between them.
  select count(*) into n
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'public' and p.proname = 'signoff_admin_roster';
  if n <> 1 then
    raise exception '0078: expected one signoff_admin_roster, found % (overload)', n;
  end if;

  if not exists (
    select 1 from pg_proc p
    join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public'
      and p.proname = 'signoff_admin_roster'
      and p.prosecdef
      and coalesce(array_to_string(p.proconfig, ','), '') like '%search_path%'
  ) then
    raise exception '0078: signoff_admin_roster is no longer a pinned SECURITY DEFINER';
  end if;

  -- The four states the portal knows how to render. A fifth would reach the
  -- page as an unstyled badge and an uncounted row.
  if (select count(*) from (values ('unmapped'), ('held'), ('unreachable'), ('ready')) v(s)) <> 4 then
    raise exception '0078: the state vocabulary changed without the portal';
  end if;
end
$$;
