import { describe, expect, it } from 'vitest';
import { studioSmtpProblem } from '../src/config/schema.js';
import { chooseStudioMailbox, studioSmtpClient, type MailboxConfig } from '../src/notify/smtp.js';

/**
 * Two mailboxes, from 4 Dec 2026: the studio's sends everything a family or the
 * studio reads, the operator's keeps the alert sweep.
 *
 * WHAT THESE TESTS ARE REALLY GUARDING. Google sends only as an address the
 * authenticated account owns, and on a mismatch it REWRITES the From to the
 * authenticated user rather than refusing. So every way of getting this wrong
 * looks like success from inside the process: the mail goes out, nodemailer is
 * happy, and a parent sees the operator's personal address. Nothing downstream
 * can detect it. That is why the half-configured case is a startup error rather
 * than a fallback, and why it is tested here instead of left to a comment.
 */

const OPERATOR: MailboxConfig = {
  host: 'smtp.operator.test',
  port: 587,
  user: 'ops@operator.test',
  password: 'operator-app-password',
  from: 'ops@operator.test',
};

const STUDIO: MailboxConfig = {
  host: 'smtp.studio.test',
  port: 587,
  user: 'studio@studio.test',
  password: 'studio-app-password',
  from: 'studio@studio.test',
};

const unset: MailboxConfig = { host: null, port: 587, user: '', password: '', from: '' };

describe('chooseStudioMailbox - which mailbox sends parent mail', () => {
  // ASSERTED ON THE DECISION, NOT THE CLIENT. A transport built from the studio
  // mailbox and one built from the operator's are indistinguishable from
  // outside, so an assertion about the returned client passes whichever was
  // picked - it cannot fail, and a test that cannot fail is not a test. Found by
  // mutation: hardwiring the operator mailbox left the first version green.
  it('picks the studio mailbox when it is configured', () => {
    expect(chooseStudioMailbox({ smtp: OPERATOR, studioSmtp: STUDIO })).toBe(STUDIO);
  });

  // THE FALLBACK IS THE PRE-4-DEC BEHAVIOUR. Without it, applying this release
  // before setting the studio variables would stop every parent email - a
  // deployment that silently breaks the feature it is meant to improve.
  it('falls back to the operator mailbox when the studio one is unset', () => {
    expect(chooseStudioMailbox({ smtp: OPERATOR, studioSmtp: unset })).toBe(OPERATOR);
  });

  it('picks nothing when neither is configured', () => {
    expect(chooseStudioMailbox({ smtp: unset, studioSmtp: unset })).toBeNull();
  });

  // Neither configured is the no-op mailer, as it has always been: the pass
  // still runs so its verdict is logged, and nothing is sent.
  it('is a no-op mailer when neither mailbox is configured', async () => {
    const client = studioSmtpClient({ smtp: unset, studioSmtp: unset });
    expect(await client.send({ to: 'a@b.test', subject: 's', text: 't' })).toEqual({ ok: true });
  });
});

describe('studioSmtpProblem - a half-configured mailbox refuses to start', () => {
  const all = { host: 'h', port: 587, user: 'u', password: 'p', from: 'f@g.test' };

  it('accepts all five set', () => {
    expect(studioSmtpProblem(all)).toBeNull();
  });

  it('accepts none set - that is the documented fallback', () => {
    expect(studioSmtpProblem({})).toBeNull();
  });

  // EACH field missing on its own. A loop, because the failure mode is one
  // forgotten variable and the message has to name which.
  it('refuses any one field missing, and names it', () => {
    for (const key of ['host', 'port', 'user', 'password', 'from'] as const) {
      const partial = { ...all };
      delete (partial as Record<string, unknown>)[key];
      const problem = studioSmtpProblem(partial);
      expect(problem, key).not.toBeNull();
      expect(problem, key).toContain(`STUDIO_SMTP_${key.toUpperCase()}`);
    }
  });

  // The single most likely mistake: the address set, the credentials not. This
  // is the case Google turns into a silent rewrite, so it must never fall back.
  it('refuses the From alone, which is the case Google would silently rewrite', () => {
    const problem = studioSmtpProblem({ from: 'studio@studio.test' });
    expect(problem).toContain('STUDIO_SMTP_FROM set');
    expect(problem).toContain('STUDIO_SMTP_PASSWORD');
  });

  it('says what to do about it, not just what is wrong', () => {
    expect(studioSmtpProblem({ host: 'h' })).toContain('all five or none');
  });

  // The message is read off a crashed deployment's logs. It must not carry the
  // password it is complaining about.
  it('never echoes a value', () => {
    const problem = studioSmtpProblem({ host: 'secret-host', password: 'secret-password' });
    expect(problem).not.toContain('secret-host');
    expect(problem).not.toContain('secret-password');
  });
});
