-- =============================================================================
-- 0085  'no-parent' is a skip reason the database never learned about
-- =============================================================================
--
-- THE DEFECT. Task 042 taught the sync to hold a lesson whose student has no
-- parent mapped: `chooseRecipient` returns `{ skip: 'no-parent' }` and
-- `processLessonSignoff` writes that straight into `skip_reason`
-- (src/sync/lesson-signoff.ts). The constraint it writes into was defined once,
-- in 0070, and never touched again:
--
--     check (skip_reason in ('no-fi', 'multiple-fi', 'missing-detail'))
--
-- So the first lesson processed for an unmapped student fails the upsert on a
-- check violation. On 3 Dec 2026 that is 215 of 216 SDC students.
--
-- WHY IT IS WORSE THAN A HELD LESSON. The write fails, so the row never lands
-- at all. The lesson is not sent, and it is not recorded as skipped either - it
-- simply is not there. Nothing appears in the report, because the report reads
-- rows; the hourly pass picks the visit up again next hour and fails the same
-- way, forever. A held lesson tells an admin to go and map a parent. This tells
-- nobody anything.
--
-- WHY NOBODY HAS SEEN IT. The sign-off job has not run at full tilt since 042
-- landed, and 0075's mapping table was empty until the admin page shipped. It
-- has been waiting rather than failing.
--
-- THE REAL CAUSE IS TWO COPIES OF ONE LIST. The eligible skip reasons existed
-- as a TypeScript union AND as a SQL check, with nothing holding them together.
-- That is the exact failure app.signoff_can_sign() was put in the database to
-- prevent for the SIGNER list, and the lesson did not get carried across. This
-- migration fixes the data; `SKIP_REASONS` in lesson-signoff.ts and the test
-- that compares it with this file are what stop it recurring.
--
-- Safe to re-run.
-- =============================================================================

alter table public.lesson_signoff
  drop constraint if exists lesson_signoff_skip_reason_check;

alter table public.lesson_signoff
  add constraint lesson_signoff_skip_reason_check
  check (skip_reason in ('no-fi', 'multiple-fi', 'missing-detail', 'no-parent'));

comment on column public.lesson_signoff.skip_reason is
  'Why this lesson was not sent. no-fi / multiple-fi: the studio''s FI tagging '
  'is the queue. missing-detail: the lesson is missing a field the form needs. '
  'no-parent (0085): nobody is recorded as receiving this student''s sign-off, '
  'or the relationship that is recorded cannot sign - both wait on an admin in '
  'the portal. KEPT IN STEP WITH SKIP_REASONS in src/sync/lesson-signoff.ts by '
  'tests/lesson-signoff-skip-reasons.test.ts: two copies of one list is how '
  'this column came to reject a value the sync already wrote.';

-- -----------------------------------------------------------------------------
-- Guards
-- -----------------------------------------------------------------------------
do $$
declare
  v_def text;
begin
  select pg_get_constraintdef(c.oid) into v_def
    from pg_constraint c
   where c.conrelid = 'public.lesson_signoff'::regclass
     and c.conname  = 'lesson_signoff_skip_reason_check';

  if v_def is null then
    raise exception '0085: lesson_signoff_skip_reason_check is missing';
  end if;

  -- THE DEFECT THIS FILE EXISTS FOR, asserted rather than assumed. Reading the
  -- constraint back from the catalogue is the only way to know the value the
  -- sync writes is a value the table accepts.
  if position('no-parent' in v_def) = 0 then
    raise exception '0085: the skip_reason check still rejects no-parent: %', v_def;
  end if;

  -- The three it has always accepted must survive the replacement. Dropping and
  -- re-adding a constraint is the one moment they could quietly be lost.
  if position('no-fi' in v_def) = 0
     or position('multiple-fi' in v_def) = 0
     or position('missing-detail' in v_def) = 0 then
    raise exception '0085: the skip_reason check lost one of its original values: %', v_def;
  end if;

  -- The pairing 0070 set up still holds: a skipped row has a reason, and a row
  -- with a reason is skipped. Re-adding one check must not have disturbed it.
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.lesson_signoff'::regclass
       and conname  = 'lesson_signoff_skip_has_reason'
  ) then
    raise exception '0085: lesson_signoff_skip_has_reason is missing';
  end if;
end
$$;
