-- =============================================================================
-- 0084  The panel's list keeps its order when the recipient changes
-- =============================================================================
--
-- REPORTED 3 Dec 2026, within an hour of the panel going into real use. A
-- student had Tara and Ryan recorded, in that order. The admin pressed "Make
-- recipient" on Ryan - the second row - and the two swapped places under the
-- cursor: Ryan to the top, Tara to the second line.
--
-- WHY. 0083 ordered this list `is_recipient desc, mapped_at, id`, so the
-- recipient was always the first row. That was a deliberate choice and it was
-- the wrong one: it made the list's order a FUNCTION OF THE THING THE BUTTON
-- CHANGES, so the one action that reorders the list is the one action performed
-- while reading it.
--
-- The cost is not cosmetic. An admin working down a student's relationships is
-- holding their place by position. Moving a row at the moment of the click
-- means the row now under the pointer is a DIFFERENT PERSON from the one that
-- was there a moment ago, and the next control pressed - "Remove", which sits
-- in the same column - acts on them. This is the same failure the portal
-- already fixed once for the roster, where linking a parent made the student
-- leave the view they were standing in (0080) and the row had to be pinned.
--
-- SO ORDER BY WHEN THEY WERE RECORDED, which is a fact about the relationship
-- that no button on this page changes. Making somebody the recipient updates
-- `is_recipient` and `updated_at`; it does not touch `mapped_at`, so the list
-- is stable across exactly the action that was moving it.
--
-- WHAT IS LOST, and why it does not matter. The recipient is no longer
-- guaranteed to be the first row. It did not need to be: every row says what it
-- is in its own text - "Tara Deegan - Parent - receives the form" - which is
-- the panel's answer to "where does this child's sign-off go", and reading it
-- does not depend on position. The ROSTER row, which does answer that question
-- by position, still shows the recipient and nothing else (0083's join is
-- `and sp.is_recipient`); it is unaffected by this file.
--
-- Safe to re-run.
-- =============================================================================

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
   -- RECORDING ORDER. Sorting the recipient to the top is what 0083 did and
   -- what this file exists to undo - see the header: it made the list reorder
   -- under the one button that changes which row receives. `id` breaks a tie,
   -- so two rows recorded in the same millisecond still come back in the same
   -- order on every call rather than in whatever order the planner produced.
   order by sp.mapped_at, sp.id
$$;

comment on function public.signoff_student_relations(text) is
  'Every relationship recorded for one student, in the order they were recorded '
  '(0084 - ordering the recipient first made the list reorder under the "Make '
  'recipient" button, moving a different person under the pointer at the moment '
  'of the click). The panel''s list. Admin-gated by app.current_is_admin(), and '
  'returns no rows rather than raising for a non-admin.';

revoke execute on function public.signoff_student_relations(text) from public, anon;
grant  execute on function public.signoff_student_relations(text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Guards
-- -----------------------------------------------------------------------------
do $$
declare
  n       int;
  v_body  text;
  v_order text;
begin
  select count(*) into n
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'public' and p.proname = 'signoff_student_relations';
  if n <> 1 then
    raise exception '0084: expected one signoff_student_relations, found % (overload)', n;
  end if;

  -- THE BUG THIS FILE EXISTS FOR. If the recipient is sorted to the top again,
  -- so is a list that rearranges itself under the admin's pointer.
  --
  -- READS THE ORDER BY, NOT THE WHOLE BODY, and that is not fussiness. The
  -- first version of this guard was `prosrc like '%is_recipient desc%'`, and it
  -- failed on its own apply: `prosrc` is the function's source INCLUDING its
  -- comments, and the comment above the ORDER BY explains the very phrase the
  -- guard was hunting for. An assertion that cannot tell code from the prose
  -- describing it will fire on a correct function, which is worse than not
  -- asserting - it teaches whoever hits it that the check is noise.
  --
  -- So: strip line comments, then look at the ORDER BY clause alone. Written
  -- with substring and position rather than a regex, because a regex here
  -- needs backslashes and this file has already been bitten once by text
  -- that does not survive the trip into the database.
  select coalesce(
           (select regexp_replace(p.prosrc, '--[^' || chr(10) || ']*', '', 'g')
              from pg_proc p
              join pg_namespace ns on ns.oid = p.pronamespace
             where ns.nspname = 'public'
               and p.proname  = 'signoff_student_relations'
             limit 1),
           '')
    into v_body;

  v_body := lower(v_body);
  v_order := case when position('order by' in v_body) = 0
                  then ''
                  else substring(v_body from position('order by' in v_body))
             end;

  if v_order like '%is_recipient%' then
    raise exception '0084: signoff_student_relations orders by is_recipient again';
  end if;

  -- 0080's lesson: `revoke ... from public` does not remove a role's own grant,
  -- and Supabase grants EXECUTE to anon on every new function in `public`.
  if has_function_privilege('anon', 'public.signoff_student_relations(text)', 'execute') then
    raise exception '0084: anon can execute signoff_student_relations';
  end if;

  if not has_function_privilege('authenticated', 'public.signoff_student_relations(text)', 'execute') then
    raise exception '0084: authenticated lost signoff_student_relations - the panel reads it';
  end if;
end
$$;
