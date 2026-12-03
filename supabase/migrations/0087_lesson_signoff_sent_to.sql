-- =============================================================================
-- 0087  Record where a sign-off was actually emailed, when it was not the parent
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
-- WHY THIS COLUMN NOW, WHEN 0070 DELIBERATELY DID NOT STORE THE RECIPIENT
-- -----------------------------------------------------------------------------
--
-- 0070 says the recipient address is "rebuilt from configuration whenever it is
-- needed", and that was right: the address was DERIVABLE. Storing it would have
-- been a second copy of a fact that already had one home, free to drift from it.
--
-- An override breaks the derivation. Once a send could have gone somewhere the
-- mapping does not name, `status = 'sent'` no longer answers "to whom" - and
-- for a gate whose whole purpose is accountability, a row that cannot say where
-- a child's lesson details were emailed is a gap, not a saving.
--
-- So the column exists for the case the mapping cannot reconstruct, and ONLY
-- for that case.
--
-- -----------------------------------------------------------------------------
-- WHY NULL MEANS "THE MAPPED PARENT" RATHER THAN BEING BACKFILLED
-- -----------------------------------------------------------------------------
--
-- The tempting version writes `sent_to` on every send, override or not, so the
-- column is always populated and reads are uniform. That would break something
-- that works today.
--
-- `processReminder` re-resolves the parent from the mapping on every reminder,
-- and lesson-signoff-remind.ts records why: an admin who notices a form went to
-- the wrong household fixes the mapping, and the reminders must follow the
-- correction instead of repeating the mistake three more times. A `sent_to`
-- written on every send would freeze the first address and silently disable
-- that correction.
--
-- Null therefore keeps its meaning - "wherever the mapping says, resolved
-- fresh" - and reminders prefer `sent_to` only when it is set. An overridden
-- lesson keeps its whole thread pointed at one address; every other lesson
-- behaves exactly as it did before this migration.
--
-- Rows sent before this migration are null, which is already correct for them:
-- they went to the mapped parent.
--
-- Re-runnable: `add column if not exists`.
-- =============================================================================

alter table public.lesson_signoff
  add column if not exists sent_to varchar(255);

comment on column public.lesson_signoff.sent_to is
  'The address this sign-off was actually emailed to, set ONLY when an admin '
  'overrode the recipient (task 045, SIGNOFF_ALLOW_TEST_RECIPIENT). Null means '
  'the mapped parent, resolved fresh - which is what reminders then do, so a '
  'corrected mapping still redirects them. When set it wins, because no mapping '
  'correction applies to an address a human chose deliberately.';
