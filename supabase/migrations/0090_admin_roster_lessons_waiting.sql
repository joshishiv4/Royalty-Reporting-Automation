-- 0090 — which students on the roster have lessons actually waiting on them
--
-- WHAT THIS IS FOR
--
-- The parent-mapping roster says who has no parent recorded: 131 of 218
-- students on 10 Dec 2026. It does not say which of them is holding up an
-- email, and that is the only part of the list that is urgent — measured the
-- same day, **7 of those 131 students had attended lessons waiting, 12 lessons
-- between them**. The other 124 are children nobody has taught yet, and the
-- page gave both groups identical weight.
--
-- The approvals page already shows those 12 lessons (task 047). This puts the
-- same fact on the page where the work is actually done.
--
-- WHY IN SQL AND NOT OVER HTTP. The portal's approvals page learns this by
-- asking the royalty service, which resolves a mapping per student over the
-- network and takes 3–6 seconds. `lesson_signoff` is in `public`, in this
-- database, beside the mirror `signoff_roster_rows` already reads — so the
-- roster can count them in the query it is already running, for nothing.
--
-- THE COUNT IS ZERO FOR A STUDENT WHO CAN BE SIGNED FOR, whatever the stored
-- `skip_reason` says. That column records what was true when the lesson was
-- processed and nothing rewrites it until the sync runs again, which with the
-- workflow off is never: of the 64 students holding skipped lessons that day,
-- **57 had been mapped since**. Gating on the row's own `state` — the one
-- definition, from 0078 — is what makes this page agree with the approvals
-- page instead of sending an admin to map a parent who is already mapped.
-- Those students are waiting on a sync run, not on a human.
--
-- ONE STUDIO IS ASSUMED. `lesson_signoff` carries `k_business`; the roster has
-- no business parameter, because the group it is built from ("SDC clients") has
-- no notion of one. Counting across businesses is therefore right today and
-- wrong the day a second studio is synced into this database — so the guard at
-- the foot of this file raises if any one student ever holds lessons from more
-- than one business, which is the exact condition that would make this count a
-- lie. Fixing it then means a business parameter, not a filter invented here.
--
-- Re-runnable: every object is dropped and recreated, and nothing is written.

-- -----------------------------------------------------------------------------
-- 1. The rows, now carrying what each student is holding.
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
  held_lesson_count  bigint,
  held_since         date,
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
  -- Every student's held lessons, counted ONCE for the whole roster rather than
  -- once per row: a correlated subquery per student is 218 index scans on a
  -- page that already pays for the mirror joins.
  held as (
    select ls.uid,
           count(*)                       as held_lesson_count,
           min(ls.dtl_start_local)::date  as held_since
      from public.lesson_signoff ls
     where ls.status      = 'skipped'
       and ls.skip_reason = 'no-parent'
     group by ls.uid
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
           coalesce(h.held_lesson_count, 0) as held_lesson_count,
           h.held_since,
           btrim(coalesce(p.last_name, ''))  as sort_last,
           btrim(coalesce(p.first_name, '')) as sort_first
      from eligible s
      left join public.person p       on p.uid  = s.uid
      left join app.student_parent sp on sp.uid = s.uid and sp.is_recipient
      left join public.person pp      on pp.uid = sp.parent_uid
      left join held h                on h.uid  = s.uid
     where app.current_is_admin()
  )
  -- THE GATE, APPLIED ONCE AND HERE. Every caller - the page, the counts, the
  -- ordering, the filter - reads the same gated number, so none of them can
  -- disagree about who is waiting. A student who can be signed for holds
  -- nothing that a human can act on, whatever the stored reason still says.
  select b.uid, b.student_name, b.fi_titles, b.parent_uid, b.parent_name,
         b.parent_email, b.relationship_type, b.can_sign, b.mapped_at,
         b.relationship_count, b.state,
         case when b.state = 'ready' then 0::bigint else b.held_lesson_count end,
         case when b.state = 'ready' then null::date else b.held_since end,
         b.sort_last, b.sort_first
    from base b, q
   where q.raw = ''
      or b.uid = q.raw
      or b.student_name ilike q.pattern
$$;

comment on function app.signoff_roster_rows(text) is
  'Every SDC student an admin may see, with the ONE definition of a row''s state, '
  'narrowed by an optional name-or-uid search. Since 0083 the joined relationship '
  'is THE RECIPIENT, never merely the first recorded, and relationship_count says '
  'how many the student has in total. Since 0090 it also says how many attended '
  'lessons are held for want of a signable parent, and since when - ZERO for a '
  'student who is ready, whatever skip_reason still says about rows written '
  'before they were mapped. Admin-gated here so no caller can forget it.';

revoke execute on function app.signoff_roster_rows(text) from public, anon, authenticated;
grant  execute on function app.signoff_roster_rows(text) to service_role;

-- -----------------------------------------------------------------------------
-- 2. One page of one view, with a fourth view.
-- -----------------------------------------------------------------------------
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
  state              text,
  held_lesson_count  bigint,
  held_since         date
)
language sql
stable
security definer
set search_path = ''
as $$
  select r.uid, r.student_name, r.fi_titles, r.parent_uid, r.parent_name,
         r.parent_email, r.relationship_type, r.can_sign, r.mapped_at,
         r.relationship_count, r.state, r.held_lesson_count, r.held_since
    from app.signoff_roster_rows(p_search) r
   -- An unknown filter shows everything rather than nothing. A typo in a query
   -- string must not look like an empty roster.
   where case lower(btrim(coalesce(p_filter, 'all')))
           when 'attention' then r.state <> 'ready'
           when 'linked'    then r.state =  'ready'
           -- 0090. The subset of 'attention' that is actually holding an email
           -- up: 7 students of 131 the day this was written.
           when 'waiting'   then r.held_lesson_count > 0
           else true
         end
   -- Students needing attention first: that is where the work is. Within that,
   -- the ones holding lessons, most first - one mapping releases all of them -
   -- and then by name, so a row keeps its place between visits.
   order by (r.state = 'ready'),
            (r.held_lesson_count = 0),
            r.held_lesson_count desc,
            r.sort_last, r.sort_first, r.uid
   limit  greatest(1, least(coalesce(p_limit, 25), 200))
  offset greatest(0, coalesce(p_offset, 0))
$$;

comment on function public.signoff_admin_roster(int, int, text, text) is
  'One page of one view of the SDC roster. p_filter is all | attention | linked '
  '| waiting (0090) and anything else means all. The relationship shown is THE '
  'RECIPIENT (0083), with relationship_count saying how many the student has, '
  'and held_lesson_count how many attended lessons are stuck behind the missing '
  'mapping. Still NO roster-wide counts - those are in '
  'signoff_admin_roster_counts, because a view with no rows cannot carry a '
  'number that describes the whole roster (0082).';

revoke execute on function public.signoff_admin_roster(int, int, text, text) from public, anon;
grant  execute on function public.signoff_admin_roster(int, int, text, text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. The counts, with the only one that is urgent.
-- -----------------------------------------------------------------------------
drop function if exists public.signoff_admin_roster_counts(text);

create or replace function public.signoff_admin_roster_counts(p_search text default '')
returns table (
  all_count            bigint,
  attention_count      bigint,
  linked_count         bigint,
  waiting_count        bigint,
  waiting_lesson_count bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)                                            as all_count,
         count(*) filter (where r.state <> 'ready')          as attention_count,
         count(*) filter (where r.state =  'ready')          as linked_count,
         -- STUDENTS, and then LESSONS. The first is how many mappings would
         -- clear the backlog; the second is how big the backlog is. Showing
         -- only the second invites "12 things to do" when it is seven.
         count(*) filter (where r.held_lesson_count > 0)     as waiting_count,
         coalesce(sum(r.held_lesson_count), 0)               as waiting_lesson_count
    from app.signoff_roster_rows(p_search) r
$$;

comment on function public.signoff_admin_roster_counts(text) is
  'How many students the search leaves, split by whether they are ready, and '
  'since 0090 how many of them are holding attended lessons (and how many '
  'lessons that is). ALWAYS returns exactly one row, including when the count '
  'is zero and when the caller is not an admin - so the portal never has to '
  'guess at a number the query discarded (0082). Takes no filter: the views are '
  'all of them, and the caller picks the one that pages the view it is on.';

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
    raise exception '0090: expected one signoff_admin_roster, found % (overload)', n;
  end if;

  select count(*) into n
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'public' and p.proname = 'signoff_admin_roster_counts';
  if n <> 1 then
    raise exception '0090: expected one signoff_admin_roster_counts, found % (overload)', n;
  end if;

  select count(*) into n
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'app' and p.proname = 'signoff_roster_rows';
  if n <> 1 then
    raise exception '0090: expected one signoff_roster_rows, found % (overload)', n;
  end if;

  -- THE ASSUMPTION THIS FILE MAKES, stated as a check rather than as a comment.
  -- The count ignores k_business because the roster has no notion of one. That
  -- is true while one studio is synced here and false the moment a second is,
  -- and the failure would be silent: a student's lessons from another business
  -- counted against this roster. The answer then is a business parameter.
  select count(*) into n
    from (
      select ls.uid
        from public.lesson_signoff ls
       group by ls.uid
      having count(distinct ls.k_business) > 1
    ) multi;
  if n <> 0 then
    raise exception
      '0090: % student(s) hold lessons from more than one business - this count '
      'ignores k_business and needs a business parameter before it is trusted', n;
  end if;
end $$;
