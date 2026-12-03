-- =============================================================================
-- 0076  The three reads the admin mapping page needs
-- =============================================================================
--
-- WHY THIS EXISTS AT ALL. 0075 gave an admin a table to write. The portal page
-- that writes it needs to show three things first, and all three live in the
-- WellnessLiving mirror: who is in the SDC group, what FI groups a student
-- belongs to, and which person is the parent they are about to point at.
--
-- AND THE PORTAL CANNOT READ THE MIRROR. That is 0047's whole point, stated in
-- its header: with two schemas "the portal's schema is the one that is reachable
-- and the mirror is not addressable at all". `person`, `member_group` and
-- `member_group_member` carry RLS with NO policies, so a viewer's session reads
-- exactly nothing from them.
--
-- THE TWO ALTERNATIVES, AND WHY NOT. Opening the mirror with admin policies
-- would reverse 0047 for the sake of one page - and `person` sits beside
-- `purchase` and `pay_transaction`, which is precisely the neighbourhood 0047
-- did not want reachable. Handing the page a service-role client would work and
-- is what `app/lib/supabase.ts` already warns about: that client "takes a
-- studentId from the caller and asks nobody who they are", which is the hole
-- that file records as still open. Neither trade is worth making twice.
--
-- So: three SECURITY DEFINER functions that check app.current_is_admin()
-- THEMSELVES. The caller cannot be trusted to have checked, so none of them
-- trusts the caller. A non-admin gets no rows - never an error, because an error
-- that distinguishes "not allowed" from "nothing there" is a probe.
--
-- Depends on 0075 (app.student_parent, app.current_is_admin, signoff_can_sign).
-- Safe to re-run.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The roster the page lists.
--
-- ONE ROW PER SDC STUDENT, mapped or not, with everything a row on the page
-- shows. Built here rather than in TypeScript because the alternative is the
-- page reading three tables it is not allowed to read and joining them itself.
--
-- `fi_titles` is an ARRAY, not a string. A student with two FI groups is a real
-- and reported state (measured 2 Dec 2026: 2 of 217), and flattening it to
-- "ISS, Self Pay" here would force the page to split it back apart to show that
-- it is a problem.
--
-- UNMAPPED FIRST is in the ORDER BY, not left to the page. It is the whole point
-- of the screen - the admin opens it to find what still needs doing - and a sort
-- that lives in the query cannot be lost by a refactor of the component.
-- -----------------------------------------------------------------------------
create or replace function public.signoff_admin_roster()
returns table (
  uid               text,
  student_name      text,
  fi_titles         text[],
  parent_uid        text,
  parent_name       text,
  parent_email      text,
  relationship_type text,
  can_sign          boolean,
  mapped_at         timestamptz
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
  )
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
         sp.mapped_at
    from eligible s
    left join public.person p        on p.uid  = s.uid
    left join app.student_parent sp  on sp.uid = s.uid
    left join public.person pp       on pp.uid = sp.parent_uid
   where app.current_is_admin()
   order by (sp.uid is not null),            -- unmapped first
            btrim(coalesce(p.last_name, '')),
            btrim(coalesce(p.first_name, ''))
$$;

comment on function public.signoff_admin_roster() is
  'The SDC students and their recorded parent, for the portal admin page. '
  'SECURITY DEFINER because the portal cannot read the WellnessLiving mirror at '
  'all (0047) - and it checks app.current_is_admin() itself rather than trusting '
  'the page to have done it. Unmapped students sort first: that is what the '
  'screen is for. fi_titles stays an array so two FI groups still look like two.';

revoke execute on function public.signoff_admin_roster() from public;
grant  execute on function public.signoff_admin_roster() to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2. The parent search.
--
-- WHY A SEARCH AND NOT A DROPDOWN. This business has tens of thousands of
-- person rows. The admin already knows who they are looking for - they are
-- reading the WL profile in the next tab - so the useful shape is "type it and
-- confirm", not "scroll until you find it".
--
-- NAME, EMAIL OR uid. Three because the admin has whichever one the profile in
-- front of them makes easy to copy, and because a name alone does not separate
-- two people called the same thing - the address does, and it is the very field
-- the sign-off will be sent to.
--
-- THE QUERY IS A LITERAL, NOT A PATTERN. It is escaped for LIKE once, in the
-- CTE, so a name or address containing % or _ searches for itself instead of
-- matching half the studio - and so the escaping cannot be got right in one
-- branch and wrong in another.
--
-- It returns the EMAIL, because the admin has to be able to see that the person
-- they are about to pick is reachable - a parent whose row carries no address
-- produces a mapping that holds every lesson, and finding that out now is much
-- cheaper than finding it out from a month-end report.
-- -----------------------------------------------------------------------------
create or replace function public.signoff_admin_person_search(p_query text, p_limit int default 20)
returns table (
  uid        text,
  full_name  text,
  email      text,
  phone      text
)
language sql
stable
security definer
set search_path = ''
as $$
  with q as (
    select btrim(coalesce(p_query, '')) as raw,
           '%' ||
           replace(replace(replace(btrim(coalesce(p_query, '')), '\', '\\'), '%', '\%'), '_', '\_')
           || '%' as pattern
  )
  select p.uid,
         btrim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) as full_name,
         p.email::text,
         p.phone::text
    from public.person p, q
   where app.current_is_admin()
     and q.raw <> ''
     and (
       p.uid = q.raw
       or btrim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) ilike q.pattern
       -- BY EMAIL TOO. The admin is reading the parent's profile in the next
       -- tab, and the address is on it - often more distinctive than the name,
       -- and the only way to tell two people called the same thing apart.
       or p.email ilike q.pattern
     )
   order by btrim(coalesce(p.last_name, '')), btrim(coalesce(p.first_name, ''))
   limit greatest(1, least(coalesce(p_limit, 20), 50))
$$;

comment on function public.signoff_admin_person_search(text, int) is
  'Find a WellnessLiving client by name, email or uid, so an admin can point at '
  'the parent instead of typing an address. Admin-gated and capped. The query is '
  'LIKE-escaped here, not by the caller: a name containing % must search for '
  'itself. Returns the email so an unreachable parent is obvious before the '
  'mapping is saved rather than at month end.';

revoke execute on function public.signoff_admin_person_search(text, int) from public;
grant  execute on function public.signoff_admin_person_search(text, int) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. The relationship types, from the database rather than from the page.
--
-- The page must offer exactly WL's ten, and must know which of them may sign.
-- Both facts already exist here - the check constraint on
-- app.student_parent.relationship_type and app.signoff_can_sign() - and a list
-- retyped in TypeScript is a list that will disagree with the constraint the
-- first time either changes. The page would then offer an option that fails on
-- save, or quietly stop offering one that is still valid.
-- -----------------------------------------------------------------------------
create or replace function public.signoff_relationship_types()
returns table (value text, can_sign boolean)
language sql
stable
set search_path = ''
as $$
  select t.value, app.signoff_can_sign(t.value)
    from (values ('parent'), ('guardian'), ('spouse'), ('sibling'), ('child'),
                 ('dependent'), ('friend'), ('caregiver'), ('care_receiver'),
                 ('other')) as t(value)
$$;

comment on function public.signoff_relationship_types() is
  'WellnessLiving''s ten relationship types and whether each may sign, so the '
  'portal offers exactly what app.student_parent''s check constraint accepts. '
  'Not admin-gated: it is a vocabulary, and it names no client.';

grant execute on function public.signoff_relationship_types() to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. Guards.
-- -----------------------------------------------------------------------------
do $$
declare n int;
begin
  -- Every type the page can offer must be one the table will accept. If these
  -- ever part company the page breaks on save, which is the worst place to
  -- find out.
  select count(*) into n from public.signoff_relationship_types();
  if n <> 10 then
    raise exception '0076: expected WellnessLiving''s ten relationship types, found %', n;
  end if;

  begin
    insert into app.student_parent (uid, parent_email, relationship_type)
    values ('0076-probe', 'probe@example.invalid', 'not-a-real-type');
    raise exception '0076: the relationship_type check constraint did not refuse an unknown type';
  exception
    when check_violation then null;          -- what must happen
    when foreign_key_violation then null;    -- refused earlier, for another reason
  end;

  select count(*) into n from public.signoff_relationship_types() where can_sign;
  if n <> 2 then
    raise exception '0076: expected exactly two signing types, found %', n;
  end if;
end
$$;
