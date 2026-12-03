-- =============================================================================
-- 0086  Nothing is emailed to a parent until an admin has approved the lesson
-- =============================================================================
--
-- TASK 044, subtask HRRAFEBAV-182. Task 042 made the sign-off form go straight
-- to the student's mapped parent: WellnessLiving marks attendance, the sync
-- resolves the parent and emails the prefilled Jotform link within the minute.
-- Nothing pauses for a human.
--
-- The 216 student->parent mappings were entered by hand, and the resulting
-- email reaches a family with a child's lesson details in it. Before trusting
-- that end to end, the studio wants a person to see each one first.
--
-- This is a TESTING-PHASE GATE, not a permanent workflow. That shapes every
-- decision below: the phase has to end by changing a setting, never by writing
-- another migration.
--
-- -----------------------------------------------------------------------------
-- WHY APPROVAL IS A COLUMN AND NOT A NEW `status` VALUE
-- -----------------------------------------------------------------------------
--
-- The obvious design is `status = 'awaiting-approval'`, and it was the first one
-- written down. It is wrong here, for a reason worth keeping:
--
--   `status = 'pending'` ALREADY MEANS "row written, email not sent" (0070).
--
-- A lesson waiting for an admin is a pending lesson that has not been approved.
-- So "awaiting approval" is `status = 'pending' and approved_at is null`, and it
-- needs no new value in lesson_signoff_status_check.
--
-- What that buys is the thing the ticket insists on. With the gate as a column,
-- turning it off is `SIGNOFF_REQUIRE_APPROVAL=false` and nothing else: every
-- existing row is already in a state the old code understands, because
-- `pending` is what it always was. With the gate as a status value, ending the
-- testing phase would mean a SECOND MIGRATION to walk every held row back to
-- `pending` - and a migration is exactly what "ends by flipping a setting" was
-- promised not to need. The report's "Awaiting approval" is therefore a DERIVED
-- label, computed from these two columns, never stored.
--
-- -----------------------------------------------------------------------------
-- WHY A FUNCTION AND NOT A POLICY
-- -----------------------------------------------------------------------------
--
-- public.lesson_signoff has RLS enabled and NO policies (0070 line 131, 0071),
-- which is to say: service_role only. That is the right setting for a table the
-- sync owns, and it should stay.
--
-- The portal needs to record one fact in it. Two ways to allow that:
--
--   a) an RLS policy letting an admin update the table, or
--   b) one SECURITY DEFINER function that sets exactly two columns.
--
-- (b), because a policy is a door into the whole row - an admin who may write
-- `approved_at` under a policy may also write `status`, `sent_at` or
-- `skip_reason` unless every column is fenced off separately, and the fence
-- would then be the thing to keep correct forever. The function can only do
-- what its body does.
--
-- SECURITY DEFINER is not a choice here but a consequence: an invoker-rights
-- function reading this table as an admin sees nothing at all, because RLS with
-- no policies denies every row. So the function runs as owner and asks
-- `app.current_is_admin()` itself, in its own body. That check IS the
-- permission boundary - unlike 0083's `signoff_set_recipient`, which could be
-- SECURITY INVOKER precisely because app.student_parent has policies to lean on.
--
-- -----------------------------------------------------------------------------
-- Safe to re-run.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- The two columns
-- -----------------------------------------------------------------------------
alter table public.lesson_signoff
  add column if not exists approved_at timestamptz,
  add column if not exists approved_by uuid;

comment on column public.lesson_signoff.approved_at is
  'When an admin released this lesson to be emailed. NULL on a pending row means '
  'awaiting approval - that pair of facts is what the queue and the report read, '
  'and it is why there is no ''awaiting-approval'' status value (0086). Ignored '
  'entirely when SIGNOFF_REQUIRE_APPROVAL is off, so the column needs no '
  'backfill and no migration to retire.';

comment on column public.lesson_signoff.approved_by is
  'The auth user id of the admin who approved it - auth.uid() as seen by '
  'signoff_approve. DELIBERATELY NO FOREIGN KEY to auth.users: who approved a '
  'child''s form going out is a record that must outlive the approver''s account. '
  'A plain reference would block the account''s removal and `on delete set null` '
  'would quietly erase the answer, which is the one thing this column exists to '
  'keep.';

-- The send pass asks exactly one question: which pending lessons are approved?
-- lesson_signoff_status_idx (status, dt_start_utc) answers "which are pending"
-- and then discards most of them, which is the whole table during the testing
-- phase. This partial index is the approved set itself.
create index if not exists lesson_signoff_approved_unsent_idx
  on public.lesson_signoff (dt_start_utc)
  where status = 'pending' and approved_at is not null;

-- -----------------------------------------------------------------------------
-- The setter
-- -----------------------------------------------------------------------------
create or replace function public.signoff_approve(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status      text;
  v_approved_at timestamptz;
  v_row         jsonb;
begin
  -- THE PERMISSION BOUNDARY. There is no RLS policy behind this to catch a
  -- mistake here: the function runs as owner, so this `if` is the only thing
  -- between a signed-in student and the approval of somebody else's lesson.
  if not app.current_is_admin() then
    raise exception 'signoff_approve: not an administrator'
      using errcode = 'insufficient_privilege';
  end if;

  select ls.status, ls.approved_at
    into v_status, v_approved_at
    from public.lesson_signoff ls
   where ls.id = p_id;

  if v_status is null then
    raise exception 'signoff_approve: no such lesson'
      using errcode = 'no_data_found';
  end if;

  -- Only a pending lesson can be released. A sent or signed one has already
  -- gone; a skipped one has nobody to send it to, and approving it would record
  -- a decision that no pass will ever act on.
  if v_status <> 'pending' then
    raise exception 'signoff_approve: lesson is %, not pending', v_status
      using errcode = 'check_violation';
  end if;

  -- IDEMPOTENT ON PURPOSE. The portal records the approval and THEN calls the
  -- service to send; when that HTTP call fails the admin clicks again, and a
  -- second click must not be an error. Re-approving also must not move
  -- approved_at, or "approved at 09:02, sent at 09:40" becomes unreadable.
  if v_approved_at is not null then
    select to_jsonb(ls) into v_row from public.lesson_signoff ls where ls.id = p_id;
    return v_row;
  end if;

  update public.lesson_signoff
     set approved_at = now(),
         approved_by = auth.uid()
   where id = p_id
  returning to_jsonb(lesson_signoff) into v_row;

  return v_row;
end
$$;

comment on function public.signoff_approve(uuid) is
  'Record that an admin released one pending lesson to be emailed, and return '
  'the row. SECURITY DEFINER because public.lesson_signoff is RLS-on with no '
  'policies (service_role only) - so the app.current_is_admin() check in the '
  'body is the permission boundary, not a backstop. Sets approved_at and '
  'approved_by and nothing else: that is why this is a function rather than an '
  'update policy. Idempotent, because the portal approves first and sends '
  'second, and a retried click is not an error (0086).';

-- 0080's lesson: `revoke ... from public` does not remove a role's own grant,
-- and Supabase grants EXECUTE to anon on every new function in `public`.
revoke execute on function public.signoff_approve(uuid) from public, anon;
grant  execute on function public.signoff_approve(uuid) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Guards
-- -----------------------------------------------------------------------------
do $$
declare
  n      int;
  v_def  text;
begin
  -- The columns.
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'lesson_signoff'
       and column_name = 'approved_at'
  ) then
    raise exception '0086: lesson_signoff.approved_at is missing';
  end if;

  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'lesson_signoff'
       and column_name = 'approved_by'
  ) then
    raise exception '0086: lesson_signoff.approved_by is missing';
  end if;

  -- THE POINT OF THE FILE. If a later migration adds an 'awaiting-approval'
  -- status value, the header's whole argument has been undone and ending the
  -- testing phase needs a migration again. 0085 was bitten by reading a
  -- function's source including its comments, so this reads the constraint
  -- definition, which has none.
  select pg_get_constraintdef(c.oid) into v_def
    from pg_constraint c
    join pg_class t  on t.oid = c.conrelid
    join pg_namespace ns on ns.oid = t.relnamespace
   where ns.nspname = 'public'
     and t.relname  = 'lesson_signoff'
     and c.conname  = 'lesson_signoff_status_check';

  if v_def is null then
    raise exception '0086: lesson_signoff_status_check is gone';
  end if;
  if position('approval' in v_def) <> 0 then
    raise exception '0086: status gained an approval value - see the header, the gate is a column';
  end if;

  -- One function, not an overload set: PostgREST refuses an ambiguous call, so
  -- a second signature would break the portal rather than extend it.
  select count(*) into n
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'public' and p.proname = 'signoff_approve';
  if n <> 1 then
    raise exception '0086: expected one signoff_approve, found % (overload)', n;
  end if;

  -- SECURITY DEFINER is load-bearing here, not incidental: as INVOKER this
  -- function sees no rows at all and every approval would fail as "no such
  -- lesson".
  if not exists (
    select 1 from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
     where ns.nspname = 'public' and p.proname = 'signoff_approve' and p.prosecdef
  ) then
    raise exception '0086: signoff_approve is not SECURITY DEFINER';
  end if;

  if has_function_privilege('anon', 'public.signoff_approve(uuid)', 'execute') then
    raise exception '0086: anon can execute signoff_approve';
  end if;

  if not has_function_privilege('authenticated', 'public.signoff_approve(uuid)', 'execute') then
    raise exception '0086: authenticated lost signoff_approve - the portal calls it';
  end if;

  -- The table must still be service-role-only. A policy appearing here would
  -- mean the hole this function exists to avoid was opened anyway.
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'lesson_signoff') then
    raise exception '0086: lesson_signoff gained an RLS policy - signoff_approve exists so it would not need one';
  end if;

  if not (select relrowsecurity from pg_class where oid = 'public.lesson_signoff'::regclass) then
    raise exception '0086: RLS is off on lesson_signoff';
  end if;
end
$$;
