-- =============================================================================
-- 0087  Record where a sign-off goes, when an admin chose somewhere other than
--       the mapped parent
-- =============================================================================
--
-- TASK 045. Task 044 gated the sign-off behind an admin, and its subtask 184
-- asks for one lesson verified end to end. Pressing Send emails a real family,
-- so the studio wants to point one send at an address of their own first.
--
-- The send itself is unchanged - same approval, same re-checks, same builder,
-- same move to `sent`. Only the recipient differs.
--
-- -----------------------------------------------------------------------------
-- WHY THE ADDRESS IS STORED WITH THE APPROVAL, AND NOT PASSED TO THE SEND
-- -----------------------------------------------------------------------------
--
-- The first version of this passed the address to the service as a query
-- parameter on the send-now endpoint. It was wrong, and the way it was wrong is
-- worth keeping, because the design it broke is 0086's.
--
-- 0086 made the stored approval authoritative and the immediate HTTP send an
-- OPTIMISATION: the portal records the approval first so that a failed call -
-- a cold start, a network blip - loses nothing, because `lesson_signoff_release`
-- picks the lesson up on its next pass. That backstop is the whole reason the
-- admin's click can never be lost.
--
-- An address living only in the HTTP call is not covered by it. The approval
-- would be stored, the call would time out, and the hourly pass would send the
-- form TO THE MAPPED PARENT - while the portal told the admin their test send
-- was queued. The one failure this feature exists to prevent, arriving an hour
-- late through the backstop that was supposed to make the feature safe.
--
-- So the chosen address is part of the approval. An approval that says "release
-- this lesson" now also says WHERE, every path reads the same row, and the
-- backstop cannot contradict the decision it is backing up.
--
-- -----------------------------------------------------------------------------
-- WHY THIS COLUMN AT ALL, WHEN 0070 DELIBERATELY DID NOT STORE THE RECIPIENT
-- -----------------------------------------------------------------------------
--
-- 0070 says the recipient address is "rebuilt from configuration whenever it is
-- needed", and that was right: the address was DERIVABLE. Storing it would have
-- been a second copy of a fact that already had one home, free to drift from it.
--
-- A chosen address breaks the derivation. Once a send can go somewhere the
-- mapping does not name, nothing in the row answers "to whom" - and for a gate
-- whose whole purpose is accountability, a row that cannot say where a child's
-- lesson details went is a gap, not a saving.
--
-- -----------------------------------------------------------------------------
-- WHY NULL MEANS "THE MAPPED PARENT" RATHER THAN BEING BACKFILLED
-- -----------------------------------------------------------------------------
--
-- The tempting version writes the column on every approval, so it is always
-- populated and reads are uniform. That would break something that works today.
--
-- `processReminder` re-resolves the parent from the mapping on every reminder,
-- and lesson-signoff-remind.ts records why: an admin who notices a form went to
-- the wrong household fixes the mapping, and the reminders must follow the
-- correction instead of repeating the mistake three more times. A column
-- written on every send would freeze the first address and silently disable
-- that correction.
--
-- Null therefore keeps its meaning - "wherever the mapping says, resolved
-- fresh" - and both the send and the reminders consult `sent_to` only when it
-- is set. A lesson an admin addressed keeps its whole thread pointed at one
-- address; every other lesson behaves exactly as it did before this migration.
--
-- Rows approved or sent before this migration are null, which is already
-- correct for them: they went to the mapped parent.
--
-- Re-runnable: `add column if not exists`, and the function is replaced.
-- =============================================================================

alter table public.lesson_signoff
  add column if not exists sent_to varchar(255);

comment on column public.lesson_signoff.sent_to is
  'The address this sign-off is addressed to, set ONLY when an admin chose one '
  'instead of the mapped parent (task 045, SIGNOFF_ALLOW_TEST_RECIPIENT). '
  'Written by signoff_approve at approval time, so the hourly release pass '
  'honours it too and can never fall back to the parent; read again after the '
  'send as the record of where it went. Null means the mapped parent, resolved '
  'fresh - which is what the send and the reminders then do, so a corrected '
  'mapping still redirects them. When set it wins, because no mapping '
  'correction applies to an address a human chose deliberately.';

-- -----------------------------------------------------------------------------
-- signoff_approve, now recording where the lesson is addressed
-- -----------------------------------------------------------------------------
--
-- DROPPED AND RECREATED rather than overloaded. A second function with a
-- defaulted argument would leave `signoff_approve(p_id => ...)` ambiguous -
-- Postgres cannot choose between the one-argument version and the two-argument
-- one with a default, and every existing caller passes exactly that. The
-- portal's call is unchanged by this: it names `p_id` and omits `p_to`.

drop function if exists public.signoff_approve(uuid);

create or replace function public.signoff_approve(p_id uuid, p_to varchar default null)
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

  -- Checked HERE as well as in the portal and the service, because this is the
  -- durable record: an address that reaches this column is one some later pass
  -- will hand to SMTP without asking anybody again.
  if p_to is not null and p_to !~ '^[^[:space:]@]+@[^[:space:]@]+$' then
    raise exception 'signoff_approve: not an email address'
      using errcode = 'check_violation';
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
  --
  -- WHICH MEANS A SECOND CLICK DOES NOT CHANGE THE ADDRESS EITHER. Deliberate:
  -- the lesson is already released and a pass may be sending it this second, so
  -- "change where it goes" is not a thing this function can honestly offer.
  if v_approved_at is not null then
    select to_jsonb(ls) into v_row from public.lesson_signoff ls where ls.id = p_id;
    return v_row;
  end if;

  update public.lesson_signoff
     set approved_at = now(),
         approved_by = auth.uid(),
         -- Null leaves null: the ordinary approval does not write this column
         -- at all, so null keeps meaning "ask the mapping".
         sent_to     = p_to
   where id = p_id
  returning to_jsonb(lesson_signoff) into v_row;

  return v_row;
end
$$;

comment on function public.signoff_approve(uuid, varchar) is
  'Record that an admin released one pending lesson to be emailed, and return '
  'the row. SECURITY DEFINER because lesson_signoff is RLS-on with no policies, '
  'so the app.current_is_admin() check in its body is the permission boundary, '
  'not a backstop. Sets approved_at, approved_by and sent_to and nothing else. '
  'p_to is the address an admin chose instead of the mapped parent (task 045); '
  'null, the ordinary case, leaves the recipient to the mapping. Stored rather '
  'than passed to the send, so the hourly release pass honours the same choice '
  'the admin made - see 0087. Idempotent: a second approval changes nothing, '
  'the address included.';

revoke execute on function public.signoff_approve(uuid, varchar) from public;
grant  execute on function public.signoff_approve(uuid, varchar) to authenticated;

-- -----------------------------------------------------------------------------
-- Guards
-- -----------------------------------------------------------------------------

do $$
begin
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'public'
       and table_name = 'lesson_signoff'
       and column_name = 'sent_to'
  ) then
    raise exception '0087: lesson_signoff.sent_to is missing';
  end if;

  -- The one-argument form must be GONE, or every existing caller breaks on an
  -- ambiguous overload rather than on anything this migration can see.
  if exists (
    select 1 from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname = 'signoff_approve'
       and p.pronargs = 1
  ) then
    raise exception '0087: the one-argument signoff_approve still exists';
  end if;
end
$$;
