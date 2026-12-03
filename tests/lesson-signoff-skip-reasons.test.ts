import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { SKIP_REASONS } from '../src/sync/lesson-signoff.js';

/**
 * The skip reasons the sync writes and the ones the table accepts are ONE list.
 *
 * ================== WHY THIS TEST EXISTS ==================
 * They were two. `lesson_signoff_skip_reason_check` was written in 0070 as
 * ('no-fi', 'multiple-fi', 'missing-detail') and never altered. Task 042 then
 * taught `chooseRecipient` to return 'no-parent' and `processLessonSignoff` to
 * write it straight into that column.
 *
 * Nothing connected the two, so nothing complained. The failure would have been
 * a check violation on the upsert for every student without a parent mapped -
 * 215 of 216 on 3 Dec 2026 - and NOT a held lesson: the row never lands, so the
 * lesson is neither sent nor recorded as skipped, nothing shows in the report,
 * and the hourly pass retries it forever.
 *
 * It sat undetected because the sign-off job had not run at full tilt since 042
 * landed. A type union cannot be compared with SQL at runtime, which is why
 * `SKIP_REASONS` is now an array with `SkipReason` derived from it.
 *
 * This is the same drift `app.signoff_can_sign()` exists to prevent for the
 * SIGNER list, where the rule lives in the database because two repositories
 * need the same answer.
 * ==========================================================
 */

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MIGRATIONS = join(ROOT, 'supabase', 'migrations');

/**
 * The values the LAST migration to define the constraint allows.
 *
 * The last one, not the first: migrations are applied in order, so the newest
 * definition is the one the live table carries. Reading 0070 alone would have
 * this test agreeing with the bug.
 */
function skipReasonsInSql(): string[] {
  const pattern = /check\s*\(\s*skip_reason\s+in\s*\(([^)]*)\)/gi;
  let latest: string | null = null;

  for (const name of readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith('.sql'))
    .sort()) {
    const sql = readFileSync(join(MIGRATIONS, name), 'utf8');
    for (const match of sql.matchAll(pattern)) {
      latest = match[1] ?? latest;
    }
  }

  if (latest === null) {
    throw new Error('no migration defines a skip_reason check - has the column been renamed?');
  }

  return [...latest.matchAll(/'([^']+)'/g)].map((m) => m[1] as string);
}

describe('skip reasons in TypeScript and in the database', () => {
  it('are the same set', () => {
    expect([...skipReasonsInSql()].sort()).toEqual([...SKIP_REASONS].sort());
  });

  // Stated on its own, because this is the one that was actually wrong and the
  // message should say so when it breaks again.
  it('include no-parent, which 042 writes and 0070 did not allow', () => {
    expect(SKIP_REASONS).toContain('no-parent');
    expect(skipReasonsInSql()).toContain('no-parent');
  });

  // The three from 0070 must survive 0085 dropping and re-adding the check.
  it('keep the three the table has always accepted', () => {
    const sql = skipReasonsInSql();
    for (const reason of ['no-fi', 'multiple-fi', 'missing-detail']) {
      expect(sql).toContain(reason);
      expect(SKIP_REASONS).toContain(reason);
    }
  });

  // A reason nobody writes is as much a drift as one nobody accepts: it means
  // the database is carrying a value the code has forgotten how to produce.
  it('has no value in SQL that the sync cannot produce', () => {
    for (const reason of skipReasonsInSql()) {
      expect(SKIP_REASONS).toContain(reason);
    }
  });
});
