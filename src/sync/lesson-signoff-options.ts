import type { AppConfig, SignoffConfig } from '../config/schema.js';
import { JotformClient } from '../jotform/client.js';

/**
 * The studio form's dropdown options, and how a WellnessLiving value finds its
 * option (HRRAFEBAV-190).
 *
 * WHY THIS EXISTS. The form's Teacher Name, Course Code and FI are dropdowns, and
 * a dropdown is prefilled only by an EXACT, case-sensitive match with one of its
 * options (measured 16 Dec 2026). WL and the form disagree in three ways:
 *   capitals   "Self Pay"                  / "SELF PAY"
 *   hyphens    "MUSIC FOR EVERYONE - IN-HOME - 60 MINUTES" / "... - IN HOME - ..."
 *   names      "Robert Sewall"             / "Rob Sewall"
 * The first two are matched by rule; the third by `SignoffConfig.optionAliases`,
 * whose defaults the studio confirmed. The link then carries the FORM's spelling,
 * so the parent sees the option already chosen. WL's spelling stays in
 * lesson_signoff, the report and the email - only the form and its PDF change.
 *
 * THE OPTIONS ARE READ FROM THE FORM, not copied here: the studio edits its own
 * dropdowns, and a list in this repository would be a second copy that goes
 * stale silently - the symptom being blank boxes on a parent's screen.
 */

/** The three dropdowns whose values come from WellnessLiving, by unique name. */
export const DROPDOWN_FIELDS = ['teacherName', 'courseCode', 'fi'] as const;
export type DropdownField = (typeof DROPDOWN_FIELDS)[number];

/** A form's dropdown options by field unique name. */
export type FormOptions = Readonly<Record<string, readonly string[]>>;

/** WL text -> form option pairs, as SignoffConfig.optionAliases carries them. */
export type OptionAliases = ReadonlyArray<readonly [string, string]>;

/**
 * The comparison key of an option: capitals, hyphens and runs of spaces do not
 * count. "IN-HOME" and "In Home" are one key; "DJ" and "MUSIC" are not.
 */
export function optionKey(text: string): string {
  return text.toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
}

/** The alias target for a WL value, or the value itself when it has none. */
export function withAlias(value: string, aliases: OptionAliases = []): string {
  const key = optionKey(value);
  const hit = aliases.find(([from]) => optionKey(from) === key);
  return hit === undefined ? value : hit[1];
}

/**
 * The form's option for a WL value, or null when the form has none.
 *
 * In order: the alias, then an exact match, then a match on `optionKey`. With no
 * option list (not read), the aliased value is returned as it is - the
 * behaviour before options were read, never a guess.
 */
export function formOption(
  value: string,
  options: readonly string[] | null | undefined,
  aliases: OptionAliases = [],
): string | null {
  const target = withAlias(value, aliases);
  if (options === null || options === undefined) return target;
  if (options.includes(target)) return target;
  const key = optionKey(target);
  return options.find((o) => optionKey(o) === key) ?? null;
}

/** The dropdown values of one lesson, by field unique name. */
export interface DropdownValues {
  readonly teacherName: string;
  readonly courseCode: string;
  readonly fi: string;
}

/** The dropdown values of a lesson's form fields (SignoffFields' names). */
export function dropdownValues(fields: {
  readonly teacherName: string;
  readonly courseCode: string;
  readonly fiTitle: string;
}): DropdownValues {
  return { teacherName: fields.teacherName, courseCode: fields.courseCode, fi: fields.fiTitle };
}

/**
 * The dropdowns whose WL value has no option on the form - empty when every one
 * has, or when the options were not read (nothing to say "no" with).
 *
 * A lesson with any of these is HELD rather than sent: the parent would meet a
 * required dropdown on "Please Select", and whatever they picked would be a
 * guess the check then refuses. The fix is the studio's - add the option to the
 * form, or an alias - and the next hourly run sends it.
 */
export function unmatchedDropdowns(
  values: DropdownValues,
  signoff: Pick<SignoffConfig, 'formOptions' | 'optionAliases'>,
): DropdownField[] {
  const options = signoff.formOptions;
  if (options === null || options === undefined) return [];
  return DROPDOWN_FIELDS.filter(
    (f) =>
      options[f] !== undefined && formOption(values[f], options[f], signoff.optionAliases) === null,
  );
}

/**
 * Reads the form's dropdown options: one `GET /form/{id}/questions`.
 *
 * A dropdown the form does not have is left out, and its values pass through
 * unchanged - the same as before options were read.
 */
export async function loadFormOptions(
  jotform: Pick<JotformClient, 'getQuestions'>,
  formId: string,
): Promise<FormOptions> {
  const questions = await jotform.getQuestions(formId);
  const out: Record<string, readonly string[]> = {};
  for (const q of questions) {
    if (q.type !== 'control_dropdown') continue;
    if (!(DROPDOWN_FIELDS as readonly string[]).includes(q.name)) continue;
    out[q.name] = (q.options ?? '')
      .split('|')
      .map((o) => o.trim())
      .filter((o) => o.length > 0);
  }
  return out;
}

/**
 * The sign-off config with the form's options read in, for one run.
 *
 * FAILS OPEN, deliberately and visibly. With no Jotform API configured, or the
 * read failing, `formOptions` is null: links carry WL's text (aliases applied)
 * exactly as before this existed, and nothing is held for want of a list. An
 * API outage must not stop every sign-off; a missing option still shows up -
 * as a blank dropdown, and as a mismatch the check refuses. The reason is
 * returned so the caller can log it.
 */
export async function withFormOptions(
  config: Pick<AppConfig, 'signoff' | 'runtime'>,
  jotform?: Pick<JotformClient, 'getQuestions'>,
): Promise<{ signoff: SignoffConfig; problem: string | null }> {
  const s = config.signoff;
  if (s.formId === null || s.apiHost === null || s.apiKey === null) {
    return { signoff: { ...s, formOptions: null }, problem: 'Jotform API not configured' };
  }
  const client =
    jotform ??
    new JotformClient(
      { apiHost: s.apiHost, apiKey: s.apiKey },
      { timeoutMs: config.runtime.httpTimeoutMs },
    );
  try {
    return {
      signoff: { ...s, formOptions: await loadFormOptions(client, s.formId) },
      problem: null,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    return { signoff: { ...s, formOptions: null }, problem: `form options not read: ${reason}` };
  }
}
