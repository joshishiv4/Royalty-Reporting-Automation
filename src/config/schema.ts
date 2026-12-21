import { z } from 'zod';
import { APP_ENVS, type AppEnv } from '../secrets/types.js';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * Markers used in .env.example and the local .env scaffold.
 *
 * Detected before any other rule so an unfilled slot is reported as "not filled
 * in yet" rather than as some incidental format failure.
 */
const PLACEHOLDER_PATTERN = /^(<.*>|FILL_ME|TODO|CHANGEME|X{3,}|\.{3})$/i;

const PLACEHOLDER_MESSAGE =
  'is still a placeholder - fill it in from the secrets manager (see docs/RUNBOOK.md)';

/**
 * A string that has actually been filled in. Innermost rule, so it runs first,
 * and the issue is fatal so an unfilled key reports once instead of also
 * failing every format rule downstream of it.
 */
const filledIn = z
  .string()
  // Trimmed before any other rule: a value that arrives with stray whitespace -
  // a copy-paste artefact, or a CRLF line ending in a hand-edited settings file
  // - must be judged on its content. Every provider trims as well; this is the
  // backstop for a future one that forgets.
  .transform((value) => value.trim())
  .superRefine((value, ctx) => {
    if (value.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'must not be empty', fatal: true });
      return z.NEVER;
    }
    if (PLACEHOLDER_PATTERN.test(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: PLACEHOLDER_MESSAGE, fatal: true });
      return z.NEVER;
    }
    return undefined;
  });

/**
 * A bare hostname: no scheme, no path, no trailing slash, no query.
 *
 * The scheme is added by the URL builder so a misconfigured value cannot
 * silently downgrade calls to http.
 */
const bareHost = filledIn
  .refine((v) => !v.includes('://'), { message: 'must not include a scheme (no "https://")' })
  .refine((v) => !v.includes('/'), {
    message: 'must be a bare host with no path or trailing slash',
  })
  .refine((v) => !/\s/.test(v), { message: 'must not contain whitespace' })
  .refine((v) => /^[a-z0-9.-]+$/i.test(v), { message: 'is not a valid hostname' });

/** An optional setting where an empty value means unset (see SMTP_HOST). */
const optionalText = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v === undefined || v.length === 0 ? undefined : v));

/**
 * WL names the studio's Jotform spells differently - confirmed by the studio,
 * 16 Dec 2026 (HRRAFEBAV-190). Left: WellnessLiving. Right: the form's option.
 * SIGNOFF_OPTION_ALIASES adds to these.
 */
export const DEFAULT_OPTION_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['Robert Sewall', 'Rob Sewall'],
  ['METROPOLITAN', 'METDEV'],
  ['Brightway Living & Learning', 'BLL'],
  // WL's spelling of this FI group carries a typo; the form's is the real name.
  ['Music Lee Inclided Guy', 'Music Lee Inclined Guy'],
];

/** WL region ids are small positive integers; they arrive as strings. */
const positiveIntFromString = filledIn
  .refine((v) => /^\d+$/.test(v), { message: 'must be a whole number' })
  .transform((v) => Number.parseInt(v, 10))
  .refine((v) => v > 0, { message: 'must be greater than zero' });

/**
 * Same, but zero is a legitimate answer meaning "off".
 *
 * Used where a count IS the switch, so turning a scheduled behaviour off is a
 * config change rather than an edit to vercel.json. A positive-only int would
 * force the cron itself to be deleted, which is a worse thing to have to undo.
 */
const nonNegativeIntFromString = filledIn
  .refine((v) => /^\d+$/.test(v), { message: 'must be a whole number' })
  .transform((v) => Number.parseInt(v, 10))
  .refine((v) => v >= 0, { message: 'must not be negative' });

/**
 * WL `k_` keys are stored and transmitted as text everywhere, never as numbers
 * (PRD M02). Validated as digits but kept a string.
 */
const wlKey = filledIn.refine((v) => /^\d+$/.test(v), {
  message: 'must be a numeric key expressed as text',
});

const httpsUrl = filledIn
  .refine((v) => v.startsWith('https://'), { message: 'must start with https://' })
  .refine(
    (v) => {
      try {
        new URL(v);
        return true;
      } catch {
        return false;
      }
    },
    { message: 'is not a valid URL' },
  )
  .transform((v) => v.replace(/\/+$/, ''));

/**
 * A flag written the way an env file writes one.
 *
 * Accepts the four spellings people actually type. Anything else is rejected
 * rather than silently read as false: a typo that quietly disables logging is
 * the kind of thing only noticed when the log is needed.
 */
const booleanFromString = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

/**
 * A flag that is ON unless it is explicitly turned off.
 *
 * NOT `booleanFromString` with a different default, for two reasons that only
 * bite a flag pointing this way.
 *
 * EMPTY MUST MEAN THE DEFAULT. The GitHub workflow passes an unset secret as
 * "", and `z.enum` rejects "" - so a deployment that has never heard of this
 * setting would fail config validation and stop the whole sync. This is the
 * same trap SIGNOFF_CLASSES records above.
 *
 * A TYPO MUST NOT TURN IT OFF. "False", "no", "off" and "disabled" are all
 * read as errors rather than as false. For a flag whose default is off that
 * only costs a feature; for a gate standing between an automated email and a
 * child's parent, silently reading a misspelling as "send everything" is the
 * failure the gate exists to prevent.
 */
const flagDefaultOn = optionalText
  .refine((v) => v === undefined || ['true', 'false', '1', '0'].includes(v.toLowerCase()), {
    message: 'must be true, false, 1 or 0',
  })
  .transform((v) => v === undefined || v.toLowerCase() === 'true' || v === '1');

/**
 * A flag that is OFF unless it is explicitly turned on.
 *
 * THE OPPOSITE DEFAULT FROM `flagDefaultOn`, AND DELIBERATELY SO. Each flag
 * defaults to its safer side, and which side that is depends on what the flag
 * does. For the approval gate, safe means HOLD - a deployment that has not
 * heard of the setting must not start emailing parents. For an override that
 * redirects a child's lesson details away from their parent, safe means NOT
 * AVAILABLE - a deployment that has not heard of THAT setting must not offer it.
 *
 * Shares the rest of `flagDefaultOn`'s reasoning: empty means the default,
 * because the GitHub workflow passes an unset secret as ""; and a misspelling
 * is an error rather than a silent reading, because a typo that quietly changes
 * who receives an email is the kind only noticed afterwards.
 */
const flagDefaultOff = optionalText
  .refine((v) => v === undefined || ['true', 'false', '1', '0'].includes(v.toLowerCase()), {
    message: 'must be true, false, 1 or 0',
  })
  .transform((v) => v !== undefined && (v.toLowerCase() === 'true' || v === '1'));

const opaqueSecret = filledIn.refine((v) => v.length >= 8, {
  message: 'is too short to be a real credential',
});

/**
 * GoHighLevel's date-stamped API version, e.g. 2021-07-28.
 *
 * Shape-checked, not value-checked: a typo like "2021-7-28" (single-digit month)
 * fails here rather than at the first live call, where it comes back as an
 * uninformative 400. The value itself is intentionally not pinned - a rollout of
 * a new supported version must be a coordinated code + config bump, and pinning
 * the accepted list here would defeat the whole point of putting the version in
 * the bundle.
 */
const apiVersionDate = filledIn.refine((v) => /^\d{4}-\d{2}-\d{2}$/.test(v), {
  message: "must be an ISO date (YYYY-MM-DD), matching GoHighLevel's version scheme",
});

/** Shape of the resolved secret bundle, after validation and coercion. */
export const secretBundleSchema = z.object({
  WL_API_HOST: bareHost,
  WL_AUTH_HOST: bareHost,
  WL_ID_REGION: positiveIntFromString,
  WL_K_BUSINESS: wlKey,
  WL_CLIENT_ID: opaqueSecret,
  WL_CLIENT_SECRET: opaqueSecret,
  SUPABASE_URL: httpsUrl,
  SUPABASE_SERVICE_ROLE_KEY: opaqueSecret,
  GHL_API_HOST: bareHost,
  GHL_API_VERSION: apiVersionDate,
  GHL_API_TOKEN: opaqueSecret,
  GHL_LOCATION_ID: filledIn,
});

export type ValidatedSecrets = z.output<typeof secretBundleSchema>;

/**
 * Non-secret runtime tuning, read straight from the process environment.
 * Defaults match the architecture doc section 8 (5 concurrent, ~5 req/s).
 */
export const runtimeOptionsSchema = z.object({
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  WL_MAX_CONCURRENCY: positiveIntFromString.default('5'),
  HTTP_TIMEOUT_MS: positiveIntFromString.default('30000'),
  // Off by default: on Vercel the filesystem is read-only apart from /tmp, and
  // /tmp does not survive the invocation. Deployed environments read the
  // platform log stream; file logs are for local runs and long-lived hosts.
  LOG_TO_FILE: booleanFromString,
  LOG_DIR: z.string().trim().min(1).default('logs'),

  /**
   * How far back the first visit sync reaches. `YYYY-MM-DD`.
   *
   * Config, not a constant: it is a business decision about how much history is
   * worth paying for, and the studio's answer (1980) is older than the studio.
   * Measured against the portal on 31 Aug 2026, the real span is ~38,839
   * appointments and 435 classes, so the floor only has to be early enough - it
   * costs nothing to be earlier than the data.
   */
  SYNC_HISTORY_START: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'SYNC_HISTORY_START must be YYYY-MM-DD')
    .default('1980-01-01'),

  /**
   * Days of overlap the DAILY visit sync re-reads.
   *
   * Not 1. A session's outcome is settled after it runs, not when it is booked,
   * and WL may leave it PENDING for staff for a while - so a one-day window can
   * miss the moment the answer arrives. Every write is an upsert on a WL key, so
   * the overlap is free of consequence.
   *
   * Not 2 either, observed live: at exactly 2 days, an outcome that WL settled
   * more than 24 hours after the session ran fell OUT of the next day's window
   * before the daily run picked it up, and no later run ever re-fetched that
   * date. Three days catches the same slip without adding meaningful cost - the
   * upserts converge, only the number of stale re-reads changes.
   */
  SYNC_DAILY_LOOKBACK_DAYS: positiveIntFromString.default('3'),

  /**
   * How many calendar months the MONTHLY run re-reads, counting the current one.
   *
   * WHY THIS EXISTS. The daily run's windows are short by design - three days
   * for appointments, seven back for the class schedule - because their job is
   * to catch an outcome that settled late, not to re-read history. That leaves
   * one real gap: a session edited retroactively, weeks after it ran, falls
   * outside every daily window and is never re-read. Nothing else has this
   * problem - purchases, people, money, reference lists and attendance carry no
   * date window at all and are enumerated in full every night.
   *
   * So the monthly run closes exactly that gap. At the default of 2, firing on
   * the 1st, the window is the whole of the previous month plus the first day of
   * the new one: every month gets re-read once, in full, shortly after it ends.
   * Raise it to re-read further back; 0 turns the behaviour off and returns the
   * monthly run to doing nothing unless a range is explicitly requested.
   *
   * A manual request always wins over this. See runHistoricalScheduleSyncPass.
   */
  SYNC_MONTHLY_LOOKBACK_MONTHS: nonNegativeIntFromString.default('2'),

  // --- SMTP notification of dead-letter items --------------------------------
  // Every field is optional. If SMTP_HOST is unset, the whole notifier stays
  // OFF: buildDigest still runs and its verdict is available to a caller, but
  // no mail is ever sent - a quiet dev environment must not need SMTP running.
  //
  // EMPTY IS UNSET, and that distinction is not academic. `vercel env add
  // SMTP_HOST production` with the value prompt left blank stores an empty
  // string - it happened on this project's first attempt. Without this
  // transform the empty string is not `undefined`, so the notifier reads as
  // CONFIGURED and every run tries to open a connection to a host of "",
  // failing once per pass forever. Rejecting it instead (`.min(1)`) would be
  // worse still: a blank variable would fail config validation and take the
  // whole sync down, when the operator's evident intent was "off".
  SMTP_HOST: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v === undefined || v.length === 0 ? undefined : v)),
  SMTP_PORT: z
    .string()
    .trim()
    .regex(/^\d+$/, 'SMTP_PORT must be a whole number')
    .transform((v) => Number.parseInt(v, 10))
    .refine((v) => v > 0 && v < 65_536, { message: 'SMTP_PORT is out of range' })
    .optional(),
  SMTP_USER: z.string().trim().optional(),
  SMTP_PASSWORD: z.string().trim().optional(),
  SMTP_FROM: z.string().trim().optional(),
  /**
   * The default recipient. Overridable via env, but hardcoded here so a fresh
   * install still notifies the person who owns the load without touching env.
   */
  SMTP_TO: z.string().trim().default('shiv.joshi@aliansoftware.net'),

  // --- The studio's own mailbox (4 Dec 2026) --------------------------------
  //
  // A SECOND MAILBOX, NOT A SECOND From. Google sends only as an address the
  // authenticated account owns, and its behaviour on a mismatch is to REWRITE
  // the From to the authenticated user rather than to reject the message. So a
  // studio From on the existing connection would not fail - it would quietly
  // arrive from the operator's address, in a parent's inbox, looking correct
  // from this side. The studio mailbox therefore authenticates as itself.
  //
  // ALL OPTIONAL, AND JUDGED TOGETHER. Unset, the studio sends fall back to the
  // operator's connection, which is what every deployment did before this
  // existed. PARTIALLY set is an error, not a fallback: see studioSmtpProblem().
  STUDIO_SMTP_HOST: optionalText,
  STUDIO_SMTP_PORT: z
    .string()
    .trim()
    .regex(/^\d+$/, 'STUDIO_SMTP_PORT must be a whole number')
    .transform((v) => Number.parseInt(v, 10))
    .refine((v) => v > 0 && v < 65_536, { message: 'STUDIO_SMTP_PORT is out of range' })
    .optional(),
  STUDIO_SMTP_USER: optionalText,
  STUDIO_SMTP_PASSWORD: optionalText,
  STUDIO_SMTP_FROM: optionalText.refine((v) => v === undefined || /^[^\s@]+@[^\s@]+$/.test(v), {
    message: 'STUDIO_SMTP_FROM must be an email address',
  }),

  // --- Lesson sign-off (task 038) ------------------------------------------
  // All optional: until SIGNOFF_TO, SIGNOFF_START_DATE, JOTFORM_FORM_HOST and
  // JOTFORM_FORM_ID are all set (and SMTP is on), lesson_signoff_sync creates
  // nothing and says which are missing. Empty is unset, as for SMTP_HOST above.
  /** Where every sign-off link is emailed. One address for now: the admin. */
  SIGNOFF_TO: optionalText.refine((v) => v === undefined || /^[^\s@]+@[^\s@]+$/.test(v), {
    message: 'SIGNOFF_TO must be an email address',
  }),
  /**
   * `YYYY-MM-DD`, local lesson date. Lessons before it never get a sign-off.
   * Without it the first run would email every attended SDC lesson on record.
   */
  SIGNOFF_START_DATE: optionalText.refine((v) => v === undefined || /^\d{4}-\d{2}-\d{2}$/.test(v), {
    message: 'SIGNOFF_START_DATE must be YYYY-MM-DD',
  }),
  /**
   * Comma-separated class names. A lesson qualifies when the first part of its
   * WL title (before the first " | ") is one of these, ignoring case - so
   * "Music For Everyone | In-Home | 45 Minutes" and the Live Performance
   * Instruction variants match "Music For Everyone".
   *
   * The default is every family on the studio's "Reimbursement Billing Prices
   * 2025" sheet (checked 30 Nov 2026): the three agreed on 25 Nov, plus Media,
   * Podcasting, A Joyful Noise and Video Production, added 30 Nov because they
   * are reimbursable too. DJ Private, Music Private and the other Private and
   * Group Institutional classes are not on the sheet and stay out.
   *
   * EMPTY MEANS THE DEFAULT, not "no classes". The GitHub workflow passes an
   * unset secret as "" - read literally, that would switch sign-offs off
   * without a word.
   */
  SIGNOFF_CLASSES: optionalText.transform((v) =>
    (
      v ??
      'Music For Everyone,DJ For Everyone,Music Production For Everyone,' +
        'Media For Everyone,Podcasting For Everyone,A Joyful Noise,Video Production For Everyone'
    )
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  ),
  /**
   * The WL client group whose members need sign-offs. Every OTHER group they are
   * in is their FI. Empty means the default - a `.min(1)` here would turn an unset
   * GitHub secret into a config error that stops the whole sync.
   */
  SIGNOFF_GROUP: optionalText.transform((v) => v ?? 'SDC Clients'),
  /**
   * WL's name for a teacher, course or FI -> the studio form's name for the same
   * thing (HRRAFEBAV-190), for the ones that differ by more than capitals,
   * spacing and hyphens (those are matched without help). Pairs as
   * `WL name=Form option`, separated by `|`.
   *
   * THE DEFAULT IS ALWAYS APPLIED, and this ADDS to it or overrides one of its
   * entries - the four the studio confirmed on 16 Dec 2026. Empty means the
   * default alone; a pair without both halves is a config error rather than a
   * quietly ignored mapping.
   */
  SIGNOFF_OPTION_ALIASES: optionalText
    .refine(
      (v) =>
        v === undefined ||
        v.split('|').every((pair) => /^[^=]*[^=\s][^=]*=[^=]*[^=\s][^=]*$/.test(pair.trim())),
      {
        message: 'SIGNOFF_OPTION_ALIASES must be "WL name=Form option" pairs separated by "|"',
      },
    )
    .transform((v) => {
      const pairs = new Map<string, string>(DEFAULT_OPTION_ALIASES);
      for (const pair of v === undefined ? [] : v.split('|')) {
        const [from, to] = pair.split('=');
        pairs.set((from as string).trim(), (to as string).trim());
      }
      return [...pairs] as ReadonlyArray<readonly [string, string]>;
    }),
  /**
   * The host the Jotform form is served from - `form.jotform.com` normally, a
   * different one on Jotform's HIPAA or EU servers. Configuration, like every host.
   */
  JOTFORM_FORM_HOST: optionalText.refine((v) => v === undefined || /^[a-z0-9.-]+$/i.test(v), {
    message: 'JOTFORM_FORM_HOST must be a bare host, e.g. form.jotform.com',
  }),
  /** The master lesson form's id - the number in its URL. */
  JOTFORM_FORM_ID: optionalText.refine((v) => v === undefined || /^\d+$/.test(v), {
    message: 'JOTFORM_FORM_ID must be the numeric form id',
  }),
  /**
   * Jotform's REST API host - `api.jotform.com`, or `eu-api.` / `hipaa-api.` for
   * accounts on those servers. Phase 2 (signature detection) reads submissions here.
   */
  JOTFORM_API_HOST: optionalText.refine((v) => v === undefined || /^[a-z0-9.-]+$/i.test(v), {
    message: 'JOTFORM_API_HOST must be a bare host, e.g. api.jotform.com',
  }),
  /** Jotform → Settings → API. A credential: redacted from every log line. */
  JOTFORM_API_KEY: optionalText,
  /**
   * The studio's IANA timezone. "3 days before month end" and the month-end list
   * are the STUDIO's month end, not the runner's (UTC) one. Default America/New_York:
   * measured 25 Nov 2026, lessons store 17:30 local against 22:30 UTC (UTC-5).
   * Empty means the default, like SIGNOFF_GROUP.
   */
  SIGNOFF_TIMEZONE: optionalText
    .transform((v) => v ?? 'America/New_York')
    .refine(isTimeZone, {
      message: 'SIGNOFF_TIMEZONE must be an IANA timezone, e.g. America/New_York',
    }),
  /**
   * Hold every sign-off until an admin releases it in the portal (task 044).
   *
   * ON BY DEFAULT, and that is the point. The 216 student->parent mappings were
   * entered by hand and the email reaches a family with a child's lesson
   * details in it, so a deployment that has not been told about this setting
   * must hold rather than send. Default-off would mean the gate protects only
   * the environments somebody remembered to configure.
   *
   * Off restores task 042's behaviour exactly: the sync emails the parent in
   * the same pass that sees the attendance. The testing phase ends by setting
   * this to false and nothing else - no migration, which is why approval is a
   * column rather than a status value (0086).
   */
  SIGNOFF_REQUIRE_APPROVAL: flagDefaultOn,

  /**
   * Allow an admin to send a sign-off to an address they type, instead of to
   * the student's mapped parent (task 045).
   *
   * OFF unless explicitly on. This is testing scaffolding: it exists so one
   * lesson can be verified end to end without a real family receiving the first
   * one, and it is deleted when the phase ends. The SERVICE enforces it - the
   * portal hiding the field is a convenience, not a guarantee.
   */
  SIGNOFF_ALLOW_TEST_RECIPIENT: flagDefaultOff,

  /**
   * Send no reminder at all, to anybody, on this deployment.
   *
   * OFF unless explicitly on, which is the opposite default from the approval
   * gate beside it. The gate defaults to its safer side because an environment
   * that has not heard of it must not start emailing parents; reminders are the
   * INTENDED behaviour and pausing them is the exception, so an environment
   * that has not heard of this one must keep chasing signatures. Default-on
   * would silently stop production from reminding anybody the moment this
   * landed - a failure nobody notices, because its symptom is an email that
   * does not arrive.
   *
   * IT PAUSES, IT DOES NOT CANCEL. `reminder_count` is not advanced while this
   * is on, so every reminder that falls due meanwhile stays due and goes out on
   * the first pass after it is turned off. Turning it back off is therefore the
   * dangerous move, not turning it on. To stop a reminder from ever being sent,
   * the row has to say so - this flag cannot.
   *
   * Testing scaffolding, like SIGNOFF_ALLOW_TEST_RECIPIENT above: it exists so
   * the flow can be exercised end to end while no family is chased by a
   * schedule nobody is watching, and it is deleted when that phase ends.
   */
  SIGNOFF_PAUSE_REMINDERS: flagDefaultOff,

  /**
   * Where the end-of-day digest goes (task 049). Unset means no digest at all.
   *
   * DELIBERATELY NOT `SMTP_TO`. The alert channel mails only when something is
   * wrong, because a channel that mails on healthy days stops being read; the
   * digest mails every day there were lessons, because "all 23 went out" is the
   * answer it exists to give. They are different kinds of message and a reader
   * who gets both in one inbox learns to skim both. Pointing this at the alert
   * address is therefore a configuration mistake, not a shortcut.
   */
  SIGNOFF_DIGEST_TO: optionalText.refine((v) => v === undefined || /^[^\s@]+@[^\s@]+$/.test(v), {
    message: 'SIGNOFF_DIGEST_TO must be an email address',
  }),

  // --- Lesson sign-off, phase 3: Google Drive filing -------------------------
  // All optional: until every one is set, lesson_signoff_file is 'skipped' and
  // names what is missing. RUNBOOK.md has the setup. Hosts are configuration.
  /** Google's OAuth token host - the refresh token is exchanged there. */
  GOOGLE_OAUTH_HOST: optionalText.refine((v) => v === undefined || /^[a-z0-9.-]+$/i.test(v), {
    message: 'GOOGLE_OAUTH_HOST must be a bare host, no scheme or path',
  }),
  /** The Drive API host. */
  GOOGLE_DRIVE_API_HOST: optionalText.refine((v) => v === undefined || /^[a-z0-9.-]+$/i.test(v), {
    message: 'GOOGLE_DRIVE_API_HOST must be a bare host, no scheme or path',
  }),
  /**
   * The Sheets API host (task 040, the monthly sign-off report). Optional: unset,
   * the month-end email carries the text list instead of a link to the sheet.
   */
  GOOGLE_SHEETS_API_HOST: optionalText.refine((v) => v === undefined || /^[a-z0-9.-]+$/i.test(v), {
    message: 'GOOGLE_SHEETS_API_HOST must be a bare host, no scheme or path',
  }),
  /** The OAuth client the studio created in Google Cloud. Redacted from logs. */
  GOOGLE_CLIENT_ID: optionalText,
  /** That client's secret. A credential. */
  GOOGLE_CLIENT_SECRET: optionalText,
  /** The studio user's consent, made once (RUNBOOK.md). A credential - full Drive access. */
  GOOGLE_REFRESH_TOKEN: optionalText,
  /** The folder Jotform's Drive integration drops every submission PDF into. */
  GOOGLE_DRIVE_INBOX_FOLDER_ID: optionalText.refine(
    (v) => v === undefined || /^[A-Za-z0-9_-]+$/.test(v),
    { message: 'GOOGLE_DRIVE_INBOX_FOLDER_ID must be the id from the folder URL, not the URL' },
  ),
  /** The folder the "<MONTH YEAR>" folders live in. */
  GOOGLE_DRIVE_ROOT_FOLDER_ID: optionalText.refine(
    (v) => v === undefined || /^[A-Za-z0-9_-]+$/.test(v),
    { message: 'GOOGLE_DRIVE_ROOT_FOLDER_ID must be the id from the folder URL, not the URL' },
  ),
});

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const appEnvSchema = z.enum(APP_ENVS);

export interface WlConfig {
  /** Bare DATA host, e.g. the value of WL_API_HOST for this environment. */
  readonly host: string;
  /** `https://<host>` with no trailing slash. Data endpoints only. */
  readonly baseUrl: string;
  /** Bare AUTH host. WL serves /oauth2/token from a different host than data. */
  readonly authHost: string;
  /** `https://<authHost>` with no trailing slash. Token endpoint only. */
  readonly authBaseUrl: string;
  readonly idRegion: number;
  readonly kBusiness: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

/** How far back each visit sync reaches. See src/sync/visit-window.ts. */
/**
 * SMTP notification config, kept beside the rest of the runtime bundle.
 *
 * Every field is optional except `to`, which has a hardcoded default. When
 * `host` is null, the SMTP client is a no-op and no mail is sent - the digest
 * still runs so its verdict can be logged.
 */
export interface SmtpConfig {
  readonly host: string | null;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly from: string;
  readonly to: string;
}

/**
 * The studio's own mailbox, for mail a FAMILY or the studio reads: the sign-off
 * form, its reminders, the month-end report, and the missing-PDF notice. The
 * operator's `smtp` block keeps the alert sweep.
 *
 * WHY A WHOLE SECOND CONNECTION and not just another From: Google sends only as
 * an address the authenticated account owns, and on a mismatch it REWRITES the
 * From to the authenticated user instead of refusing. A studio From on the
 * operator's connection would therefore reach parents looking like the
 * operator's personal address, with nothing failing to say so.
 *
 * `host` null means not configured, and the studio sends fall back to `smtp` -
 * which is what every deployment did before 4 Dec 2026. There is no `to`: this
 * block only ever SENDS. Who receives is `SIGNOFF_TO` and the mapped parent,
 * unchanged.
 */
export interface StudioSmtpConfig {
  readonly host: string | null;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly from: string;
}

/**
 * Lesson sign-off settings (task 038). Null fields are unset; the pass checks
 * them together and reports which are missing rather than half-running.
 */
export interface SignoffConfig {
  readonly to: string | null;
  /** `YYYY-MM-DD`, compared against the lesson's local start date. */
  readonly startDate: string | null;
  readonly classes: readonly string[];
  readonly eligibleGroup: string;
  readonly formHost: string | null;
  readonly formId: string | null;
  /**
   * `[WL name, form option]` pairs for names the form spells differently
   * (SIGNOFF_OPTION_ALIASES plus the confirmed defaults). Optional so a config
   * built by hand - a test - needs none.
   */
  readonly optionAliases?: ReadonlyArray<readonly [string, string]>;
  /**
   * The form's dropdown options by field unique name, read from Jotform at the
   * start of a run (lesson-signoff-options.ts). NOT from the environment: null or
   * absent means "not read", and links then carry WL's text unchanged.
   */
  readonly formOptions?: Readonly<Record<string, readonly string[]>> | null;
  /** Jotform REST API host (phase 2). */
  readonly apiHost: string | null;
  /** Jotform API key (phase 2). A credential. */
  readonly apiKey: string | null;
  /** The studio's IANA timezone, for month-end reminders. */
  readonly timeZone: string;
  /**
   * Hold every sign-off until an admin approves it. True unless explicitly off:
   * a deployment that has not heard of the setting holds rather than sends.
   */
  readonly requireApproval: boolean;
  /**
   * Allow a send to be pointed at an address an admin types, instead of the
   * mapped parent. False unless explicitly on - testing scaffolding, enforced
   * by the service rather than by the portal that hides the field.
   */
  readonly allowTestRecipient: boolean;
  /**
   * Send no reminder to anybody. False unless explicitly on. Pauses rather than
   * cancels: what falls due meanwhile goes out once it is off again.
   */
  readonly pauseReminders: boolean;
  /**
   * Where the end-of-day digest goes (task 049). Null is unset, and unset means
   * the digest is built but not sent - never an error, so a deployment that has
   * not opted in runs the command green and silently.
   */
  readonly digestTo: string | null;
  /** Google Drive filing (phase 3). */
  readonly drive: SignoffDriveConfig;
}

/** Phase 3's Google settings. Null is unset; the pass names what is missing. */
export interface SignoffDriveConfig {
  readonly oauthHost: string | null;
  readonly apiHost: string | null;
  /** Credential. */
  readonly clientId: string | null;
  /** Credential. */
  readonly clientSecret: string | null;
  /** Credential. */
  readonly refreshToken: string | null;
  readonly inboxFolderId: string | null;
  readonly rootFolderId: string | null;
  /** Sheets API host (task 040). Unset = no report sheet; the email carries the list. */
  readonly sheetsApiHost: string | null;
}

export interface SyncConfig {
  /** `YYYY-MM-DD`. The floor for the very first (backfill) run. */
  readonly historyStart: string;
  /** Days of overlap re-read on every run after the first clean drain. */
  readonly dailyLookbackDays: number;
  /** Calendar months the monthly run re-reads, counting the current one. 0 = off. */
  readonly monthlyLookbackMonths: number;
}

export interface SupabaseConfig {
  readonly url: string;
  readonly serviceRoleKey: string;
}

export interface GhlConfig {
  /** Bare host, e.g. the value of GHL_API_HOST for this environment. */
  readonly host: string;
  /** `https://<host>` with no trailing slash. */
  readonly baseUrl: string;
  /**
   * Date-stamped API contract this build parses, sent as the `Version` header
   * on every call. Kept beside the host in the same bundle because the parsers
   * in this build are pinned to it: bumping this without a code change is a
   * silent shape drift, and pinning it without a config change would freeze the
   * whole fleet at whatever version was hardcoded.
   */
  readonly version: string;
  readonly apiToken: string;
  readonly locationId: string;
}

export interface RuntimeConfig {
  readonly logLevel: LogLevel;
  readonly maxConcurrency: number;
  readonly httpTimeoutMs: number;
  /** Whether to also append every line to files under `logDir`. */
  readonly logToFile: boolean;
  /** Directory for app.log and error.log. Relative paths resolve from cwd. */
  readonly logDir: string;
}

export interface AppConfig {
  readonly env: AppEnv;
  /** Which provider supplied the secrets, for health output and logs. */
  readonly secretsProviderName: string;
  readonly wl: WlConfig;
  readonly supabase: SupabaseConfig;
  readonly ghl: GhlConfig;
  readonly runtime: RuntimeConfig;
  readonly sync: SyncConfig;
  readonly smtp: SmtpConfig;
  /** The studio mailbox, for parent- and studio-facing mail. */
  readonly studioSmtp: StudioSmtpConfig;
  readonly signoff: SignoffConfig;
}

/**
 * What is wrong with the studio mailbox's settings, or null if nothing is.
 *
 * ALL OR NOTHING, AND A HALF IS AN ERROR. Every other optional block in this
 * project degrades: unset SMTP means no mail, unset sign-off settings mean the
 * pass creates nothing and says which are missing. This one must not degrade
 * the same way, because the thing it degrades INTO is wrong in a way nobody can
 * see from here.
 *
 * Suppose STUDIO_SMTP_FROM is set and STUDIO_SMTP_PASSWORD is not. Falling back
 * to the operator's connection would send a parent's sign-off from the
 * operator's address while the deployment believed it was configured as the
 * studio - and Google, asked to send as an address the connection does not own,
 * rewrites rather than refuses, so no error ever appears. The mail is wrong and
 * everything reports success.
 *
 * So: all five unset is "not configured", use the operator's mailbox. All five
 * set is "configured", use the studio's. Anything between is a configuration
 * error, named field by field, and the process refuses to start.
 */
export function studioSmtpProblem(values: {
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly user?: string | undefined;
  readonly password?: string | undefined;
  readonly from?: string | undefined;
}): string | null {
  const present: string[] = [];
  const missing: string[] = [];
  for (const [name, value] of [
    ['STUDIO_SMTP_HOST', values.host],
    ['STUDIO_SMTP_PORT', values.port],
    ['STUDIO_SMTP_USER', values.user],
    ['STUDIO_SMTP_PASSWORD', values.password],
    ['STUDIO_SMTP_FROM', values.from],
  ] as const) {
    (value === undefined ? missing : present).push(name);
  }
  if (present.length === 0 || missing.length === 0) return null;
  return (
    `the studio mailbox is half configured: ${present.join(', ')} set, ` +
    `${missing.join(', ')} not. Set all five or none - a partial block would send ` +
    `parent mail from the operator's address while appearing configured`
  );
}

/** Thrown when resolved values are present but invalid. Never echoes a value. */
export class ConfigValidationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigValidationError';
  }
}

/**
 * Formats zod issues as `KEY: message`.
 *
 * Built by hand rather than using zod's own formatter because that one can
 * include the received value, and these values are credentials.
 */
export function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const key = issue.path.join('.') || '(root)';
    return `${key}: ${issue.message}`;
  });
}
