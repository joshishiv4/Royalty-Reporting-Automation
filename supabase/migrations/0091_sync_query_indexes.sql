-- =============================================================================
-- 0091  two indexes the hourly sync has been timing out without
--       purchase  (k_business, k_purchase) where m_total is null
--       attendance (k_business, dt_start_utc) where id_visit = '3'
--
-- WHAT FAILED
-- -----------------------------------------------------------------------------
-- Three scheduled `sync` runs in a row went red, 14-16 Dec 2026 (Actions runs
-- #337, #338, #339), each on `57014: canceling statement due to statement
-- timeout`. Two of the statements that timed out are covered here:
--
--   receipt_sync          [table=purchase]    #337 and #339
--   lesson_signoff_sync   [table=attendance]  #337 (and 3 Dec - STATUS.md,
--                                             "The hourly backstop is failing too")
--
-- The third, on sync_queue, is that table's bloat, and its cure is operational
-- (RUNBOOK §8h: VACUUM FULL, then 0074) - not an index.
--
-- receipt_sync's seed reads the purchases that have no total yet:
--
--   k_business = ? and m_total is null  order by k_purchase
--
-- and nothing indexed it - purchase has single-column indexes on k_business,
-- dt_add and the two uids (0002). Measured 16 Dec 2026 on an IDLE database,
-- through PostgREST: 4.9 s for the first page, on a 24,024-row table. A
-- scheduled run starts about 24 passes at once; under that load the same read
-- crossed the statement timeout. Partial on `m_total is null`, because that is
-- the set this read wants and it only shrinks as receipts are priced: the index
-- costs almost nothing once pricing has caught up. k_purchase follows
-- k_business so the order - and the keyset paging that replaces offset in the
-- same change (src/sync/pass.ts) - is a walk of the index, not a sort.
--
-- lesson_signoff_sync's candidate read is
--
--   k_business = ? and id_visit = '3' and k_visit is not null
--     and dt_start_utc >= <SIGNOFF_START_DATE>
--
-- over attendance (50,053 rows, planned count, 16 Dec), which has only a uid
-- index for it (0004/0016). '3' is WellnessLiving's "attended" (ID_VISIT_ATTENDED,
-- src/sync/lesson-signoff.ts); partial on it because the read never asks for
-- any other outcome, and dt_start_utc follows as the range. The result is a few
-- hundred rows, sorted in memory.
--
-- WHY NOT CREATE INDEX CONCURRENTLY: the reason 0050 and 0073 give. It cannot
-- run in a transaction, and a failed concurrent build leaves an INVALID index
-- that `if not exists` then skips for ever. A plain build blocks writes on the
-- table while it runs - seconds at these sizes. **Apply this while the sync is
-- idle** (no `sync` run in progress in GitHub Actions).
--
-- Safe to re-run.
-- =============================================================================

-- A timeout would roll a build back and look like nothing happened.
set statement_timeout = '10min';

create index if not exists purchase_unpriced_idx
  on public.purchase (k_business, k_purchase)
  where m_total is null;

comment on index public.purchase_unpriced_idx is
  'receipt_sync seed: purchases with no total yet, in k_purchase order for keyset '
  'paging. Partial on m_total is null, so it shrinks as receipts are priced. Added '
  'after 57014 statement timeouts on this read failed the hourly sync, 14 and 16 Dec 2026.';

create index if not exists attendance_attended_idx
  on public.attendance (k_business, dt_start_utc)
  where id_visit = '3';

comment on index public.attendance_attended_idx is
  'lesson_signoff_sync candidates: attended visits (id_visit 3) from a date. Added '
  'after 57014 statement timeouts on this read, 3 and 14 Dec 2026.';

reset statement_timeout;
