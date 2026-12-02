-- =============================================================================
-- 0079  app.student_parent was never GRANTed to anybody
-- =============================================================================
--
-- THE BUG, as it reached a user (2 Dec 2026). An administrator opened the
-- mapping page, saw all 216 students, searched for a parent, pressed Save, and
-- was told "Only an administrator can record a parent." They were an
-- administrator. Nothing about the message was true except the word "parent".
--
-- WHAT HAD ACTUALLY HAPPENED. 0075 enabled RLS on app.student_parent and gave
-- it four policies, and stopped there. Those are two different permissions and
-- only one of them was granted:
--
--   GRANT  decides whether a role may touch the table AT ALL.
--   POLICY decides WHICH ROWS it may touch once it may.
--
-- With no GRANT, `authenticated` never reached the policies - Postgres refused
-- at the table and raised 42501, "permission denied for table student_parent".
-- 0056 got this right for app.teacher_note and is the precedent this file
-- follows; 0075 simply did not look at it.
--
-- WHY IT LOOKED LIKE IT WORKED. Every READ on that page goes through
-- signoff_admin_roster(), which is SECURITY DEFINER (0076/0078) and therefore
-- runs as the owner - past the missing grant and past RLS alike. So the roster
-- filled, the counts were right, the badges were right, and the only thing that
-- failed was the one path that touches the table as the viewer: the write. A
-- page that reads through a definer function and writes through RLS will hide
-- exactly this mistake until somebody presses the button.
--
-- AND 42501 IS AMBIGUOUS, which is why the message was so confidently wrong.
-- Postgres raises it both for "permission denied for table" and for "new row
-- violates row-level security policy". The route mapped the code to the second
-- and said so; the fix there is to stop guessing and report what the database
-- actually said.
--
-- Safe to re-run.
-- =============================================================================

-- The four the portal performs: it inserts a mapping, upserts over it when the
-- admin changes one (which needs UPDATE as well as INSERT), deletes on unmap,
-- and the policies' USING clauses need SELECT to evaluate at all.
grant select, insert, update, delete on app.student_parent to authenticated;
grant select, insert, update, delete on app.student_parent to service_role;

-- -----------------------------------------------------------------------------
-- Guards. Asserted rather than assumed, because the symptom of getting this
-- wrong is a page that looks entirely healthy until somebody saves.
-- -----------------------------------------------------------------------------
do $$
declare
  missing text[] := array[]::text[];
  priv    text;
begin
  foreach priv in array array['select', 'insert', 'update', 'delete'] loop
    if not has_table_privilege('authenticated', 'app.student_parent', priv) then
      missing := missing || priv;
    end if;
  end loop;

  if array_length(missing, 1) is not null then
    raise exception '0079: authenticated still lacks % on app.student_parent',
      array_to_string(missing, ', ');
  end if;

  -- RLS must still be the thing deciding WHICH rows. A grant without policies
  -- would be the opposite mistake and a far worse one: every signed-in student
  -- reading every parent's address.
  if not (select relrowsecurity from pg_class where oid = 'app.student_parent'::regclass) then
    raise exception '0079: RLS is no longer enabled on app.student_parent';
  end if;

  if (select count(*) from pg_policies
       where schemaname = 'app' and tablename = 'student_parent') <> 4 then
    raise exception '0079: app.student_parent no longer has its four policies';
  end if;
end
$$;
