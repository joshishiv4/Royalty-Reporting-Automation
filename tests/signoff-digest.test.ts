import { describe, expect, it } from 'vitest';
import {
  buildSignoffDigest,
  outcomeOf,
  type DigestAttendance,
  type DigestDay,
  type DigestLesson,
} from '../src/notify/signoff-digest.js';
import { localDayWindowUtc } from '../src/notify/signoff-day.js';

const NO_ATTENDANCE: DigestAttendance = {
  received: 0,
  ineligible: 0,
  eligibleWithoutRow: [],
};

function lesson(over: Partial<DigestLesson> = {}): DigestLesson {
  return {
    student_name: 'Michelle Leriche',
    dtl_start_local: '2026-12-17T16:30:00',
    fi_title: 'ISS',
    status: 'pending',
    skip_reason: null,
    sent_at: null,
    reminder_count: 0,
    queue: null,
    ...over,
  };
}

function day(over: Partial<DigestDay> = {}): DigestDay {
  return {
    day: '2026-12-17',
    attendance: NO_ATTENDANCE,
    lessons: [],
    ...over,
  };
}

/**
 * THE DISTINCTION THIS WHOLE FEATURE EXISTS FOR.
 *
 * A failed send leaves the row `pending` with `sent_at` null, exactly like a
 * send that never happened. If these two collapse into one bucket the digest
 * reports a bounced email as "not sent yet" and nobody ever looks at it - which
 * is the failure mode task 049 was written to end.
 */
describe('a send that failed is not a send that never happened', () => {
  it('calls a lesson whose queue row died FAILED, not not-sent', () => {
    const row = lesson({ queue: { state: 'dead', attempt_count: 3 } });
    expect(outcomeOf(row)).toBe('failed');

    const digest = buildSignoffDigest(day({ lessons: [row] }));
    expect(digest.counts.failed).toBe(1);
    expect(digest.counts.notSent).toBe(0);
    expect(digest.text).toContain('COULD NOT BE SENT');
    expect(digest.text).not.toContain('NOT SENT YET');
  });

  it('calls a lesson still on the retry ladder RETRYING', () => {
    const row = lesson({ queue: { state: 'pending', attempt_count: 1 } });
    expect(outcomeOf(row)).toBe('retrying');

    const digest = buildSignoffDigest(day({ lessons: [row] }));
    expect(digest.counts.retrying).toBe(1);
    expect(digest.counts.failed).toBe(0);
    expect(digest.counts.notSent).toBe(0);
  });

  it('calls a lesson nothing has touched NOT SENT', () => {
    const row = lesson({ queue: null });
    expect(outcomeOf(row)).toBe('not-sent');

    const digest = buildSignoffDigest(day({ lessons: [row] }));
    expect(digest.counts.notSent).toBe(1);
    expect(digest.counts.failed).toBe(0);
    expect(digest.counts.retrying).toBe(0);
  });

  it('calls a queued-but-unattempted lesson NOT SENT, not retrying', () => {
    // attempt_count 0 means the item is waiting its first try: nothing has
    // failed yet, so reporting it as "being retried" would invent a failure.
    const row = lesson({ queue: { state: 'pending', attempt_count: 0 } });
    expect(outcomeOf(row)).toBe('not-sent');
  });

  it('keeps the three apart in one day', () => {
    const digest = buildSignoffDigest(
      day({
        lessons: [
          lesson({ student_name: 'A', queue: { state: 'dead', attempt_count: 3 } }),
          lesson({ student_name: 'B', queue: { state: 'pending', attempt_count: 2 } }),
          lesson({ student_name: 'C', queue: null }),
        ],
      }),
    );
    expect(digest.counts).toMatchObject({ failed: 1, retrying: 1, notSent: 1 });
  });
});

describe('the other outcomes come from the row, not the queue', () => {
  it('reads signed, sent and held off the status', () => {
    expect(outcomeOf(lesson({ status: 'signed' }))).toBe('signed');
    expect(outcomeOf(lesson({ status: 'sent', sent_at: '2026-12-17T20:00:00Z' }))).toBe(
      'awaiting-signature',
    );
    expect(outcomeOf(lesson({ status: 'skipped', skip_reason: 'no-parent' }))).toBe('held');
  });

  it('does not let a dead queue row override a signed lesson', () => {
    // A filing item can die after the parent has signed. The lesson is signed.
    const row = lesson({ status: 'signed', queue: { state: 'dead', attempt_count: 3 } });
    expect(outcomeOf(row)).toBe('signed');
  });

  it('names the students held for want of a parent', () => {
    const digest = buildSignoffDigest(
      day({
        lessons: [
          lesson({ student_name: 'Joshua Cevallos', status: 'skipped', skip_reason: 'no-parent' }),
          lesson({ student_name: 'Michael Guggino', status: 'skipped', skip_reason: 'no-parent' }),
          lesson({ student_name: 'Tyler Wang', status: 'skipped', skip_reason: 'multiple-fi' }),
        ],
      }),
    );
    expect(digest.counts.held).toBe(3);
    expect(digest.text).toContain('no parent is mapped to the student - 2');
    expect(digest.text).toContain('Joshua Cevallos');
    expect(digest.text).toContain('Michael Guggino');
    expect(digest.text).toContain('the student is in more than one FI group - 1');
  });
});

describe('attendance that produced no sign-off', () => {
  it('separates an ineligible student from a lesson that went missing', () => {
    const digest = buildSignoffDigest(
      day({
        attendance: { received: 10, ineligible: 7, eligibleWithoutRow: ['Vincent Perri'] },
        lessons: [lesson({ status: 'signed' })],
      }),
    );
    expect(digest.counts.eligibleWithoutRow).toBe(1);
    expect(digest.text).toContain('NO SIGN-OFF WAS CREATED');
    expect(digest.text).toContain('Vincent Perri');
    // The ineligible seven are reported as normal, not as a problem.
    expect(digest.text).toContain('Not eligible for a sign-off: 7');
    expect(digest.subject).toContain('need attention');
  });

  it('says the figure is unavailable rather than inventing one', () => {
    const digest = buildSignoffDigest(
      day({
        attendance: { received: null, ineligible: 0, eligibleWithoutRow: [] },
        lessons: [lesson({ status: 'signed' })],
      }),
    );
    expect(digest.text).toContain('not available');
    // The lesson count must not be passed off as the attendance count.
    expect(digest.text).not.toContain('Attendance received from WellnessLiving: 1');
  });
});

describe('when it sends', () => {
  it('sends on a clean day that had lessons', () => {
    const digest = buildSignoffDigest(
      day({
        attendance: { received: 1, ineligible: 0, eligibleWithoutRow: [] },
        lessons: [lesson({ status: 'signed' })],
      }),
    );
    expect(digest.send).toBe(true);
    expect(digest.subject).toContain('all clear');
  });

  it('sends nothing on a day with no lessons at all', () => {
    expect(buildSignoffDigest(day()).send).toBe(false);
  });

  it('never claims the parent received anything', () => {
    const digest = buildSignoffDigest(
      day({
        attendance: { received: 1, ineligible: 0, eligibleWithoutRow: [] },
        lessons: [lesson({ status: 'sent', sent_at: '2026-12-17T20:00:00Z' })],
      }),
    );
    expect(digest.text).toContain('does not confirm the parent received it');
  });

  it('keeps sids, status codes and trace ids out of the body', () => {
    const digest = buildSignoffDigest(
      day({
        attendance: { received: 1, ineligible: 0, eligibleWithoutRow: [] },
        lessons: [lesson({ queue: { state: 'dead', attempt_count: 3 } })],
      }),
    );
    expect(digest.text).not.toMatch(/\b(sid|HTTP|trace)\b/i);
  });
});

/**
 * The studio's day, not the runner's. A GitHub runner is on UTC, and a 4:30pm
 * New York lesson is 21:30 UTC - so a UTC-day window would file the studio's
 * evening under the next day and the digest would report a day nobody had.
 */
describe('the studio-local day', () => {
  it('covers midnight to midnight in the studio timezone', () => {
    const w = localDayWindowUtc('2026-12-17', 'America/New_York');
    expect(w.from).toBe('2026-12-17T05:00:00.000Z');
    expect(w.to).toBe('2026-12-18T05:00:00.000Z');
  });

  it('is 24 hours of UTC in summer too, at a different offset', () => {
    const w = localDayWindowUtc('2026-07-17', 'America/New_York');
    expect(w.from).toBe('2026-07-17T04:00:00.000Z');
    expect(w.to).toBe('2026-07-18T04:00:00.000Z');
  });

  it('is 23 hours long on the spring-forward day', () => {
    // 8 March 2026: New York loses an hour. A fixed 24-hour window would spill
    // into the next studio day.
    const w = localDayWindowUtc('2026-03-08', 'America/New_York');
    expect(Date.parse(w.to) - Date.parse(w.from)).toBe(23 * 3_600_000);
  });

  it('settles an offset that is itself a function of the instant', () => {
    // Auckland, 27 Sep 2026: DST starts. Midnight as-if-UTC falls on the OTHER
    // side of the transition from the real instant, so correcting by the offset
    // once lands an hour out and the day starts at 11:00Z instead of 12:00Z.
    // One pass is not enough; two converge.
    const w = localDayWindowUtc('2026-09-27', 'Pacific/Auckland');
    expect(w.from).toBe('2026-09-26T12:00:00.000Z');
  });

  it('refuses a day it cannot read', () => {
    expect(() => localDayWindowUtc('17-12-2026', 'America/New_York')).toThrow();
  });
});
