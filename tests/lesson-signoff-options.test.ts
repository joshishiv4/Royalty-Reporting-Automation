import { describe, expect, it, vi } from 'vitest';
import type { AppConfig, SignoffConfig } from '../src/config/schema.js';
import { DEFAULT_OPTION_ALIASES, runtimeOptionsSchema } from '../src/config/schema.js';
import type { JotformClient, JotformQuestion } from '../src/jotform/client.js';
import {
  formOption,
  loadFormOptions,
  optionKey,
  unmatchedDropdowns,
  withAlias,
  withFormOptions,
} from '../src/sync/lesson-signoff-options.js';

/**
 * A slice of the studio form's real options (read from form 263491914580463 on
 * 16 Dec 2026), enough to carry every case the studio confirmed.
 */
const OPTIONS = {
  teacherName: ['Jared Feldman', 'Kenyon Smith', 'Rob Sewall'],
  courseCode: [
    'DJ FOR EVERYONE - 60 MINUTES',
    'MUSIC FOR EVERYONE - IN HOME - 60 MINUTES',
    'MUSIC FOR EVERYONE - LIVE PERFORMANCE INSTRUCTION - IN HOME - 60 MINUTES',
  ],
  fi: [
    'BLL',
    'HALO',
    'METDEV',
    'SELF PAY',
    'F.R.E.E. SERVICES',
    'Music Lee Inclined Guy',
    "It's My Place",
  ],
};

describe('optionKey', () => {
  it('ignores capitals, hyphens and runs of spaces - nothing else', () => {
    expect(optionKey(' Music For  Everyone - IN-HOME ')).toBe(
      optionKey('MUSIC FOR EVERYONE - IN HOME'),
    );
    expect(optionKey('DJ FOR EVERYONE')).not.toBe(optionKey('MUSIC FOR EVERYONE'));
  });
});

describe('formOption - which option a WL value is on the form', () => {
  it('keeps an exact match as it is', () => {
    expect(formOption('HALO', OPTIONS.fi)).toBe('HALO');
  });

  // Measured 16 Dec 2026: the dropdown prefill is case-sensitive, so the link
  // must carry the FORM's capitals, not WL's.
  it("returns the form's spelling when only capitals differ", () => {
    expect(formOption('Self Pay', OPTIONS.fi)).toBe('SELF PAY');
    expect(formOption('F.R.E.E. Services', OPTIONS.fi)).toBe('F.R.E.E. SERVICES');
  });

  it("returns the form's spelling when only a hyphen differs", () => {
    expect(formOption('MUSIC FOR EVERYONE - IN-HOME - 60 MINUTES', OPTIONS.courseCode)).toBe(
      'MUSIC FOR EVERYONE - IN HOME - 60 MINUTES',
    );
  });

  it('follows an alias to a name that differs by more than spelling', () => {
    expect(formOption('Robert Sewall', OPTIONS.teacherName, DEFAULT_OPTION_ALIASES)).toBe(
      'Rob Sewall',
    );
  });

  it('is null when the form has no such option - never the nearest one', () => {
    expect(formOption('A New Teacher', OPTIONS.teacherName)).toBeNull();
    expect(formOption('MUSIC FOR EVERYONE - IN-HOME - 45 MINUTES', OPTIONS.courseCode)).toBeNull();
  });

  it('passes the (aliased) value through when no option list was read', () => {
    expect(formOption('Self Pay', null)).toBe('Self Pay');
    expect(formOption('Robert Sewall', undefined, DEFAULT_OPTION_ALIASES)).toBe('Rob Sewall');
  });
});

// THE FOUR THE STUDIO CONFIRMED (16 Dec 2026), against the form's real options.
describe('the confirmed aliases reach a real option', () => {
  it.each([
    ['Robert Sewall', 'teacherName', 'Rob Sewall'],
    ['METROPOLITAN', 'fi', 'METDEV'],
    ['Brightway Living & Learning', 'fi', 'BLL'],
    ['Music Lee Inclided Guy', 'fi', 'Music Lee Inclined Guy'],
  ] as const)('%s -> %s', (wl, field, form) => {
    expect(formOption(wl, OPTIONS[field], DEFAULT_OPTION_ALIASES)).toBe(form);
  });

  it('is matched case-insensitively on the WL side too', () => {
    expect(withAlias('robert  sewall', DEFAULT_OPTION_ALIASES)).toBe('Rob Sewall');
  });
});

describe('unmatchedDropdowns - what would reach the parent blank', () => {
  const values = {
    teacherName: 'Kenyon Smith',
    courseCode: 'DJ FOR EVERYONE - 60 MINUTES',
    fi: 'Self Pay',
  };

  it('is empty when every value has an option', () => {
    expect(unmatchedDropdowns(values, { formOptions: OPTIONS })).toEqual([]);
  });

  it('names each dropdown the form has no option for', () => {
    expect(
      unmatchedDropdowns(
        { ...values, teacherName: 'A New Teacher', fi: 'NOT A GROUP' },
        { formOptions: OPTIONS },
      ),
    ).toEqual(['teacherName', 'fi']);
  });

  it('counts an alias as a match', () => {
    expect(
      unmatchedDropdowns(
        { ...values, teacherName: 'Robert Sewall', fi: 'METROPOLITAN' },
        { formOptions: OPTIONS, optionAliases: DEFAULT_OPTION_ALIASES },
      ),
    ).toEqual([]);
  });

  // Nothing read means nothing to say "no" with: holding every lesson for want
  // of a list would turn a Jotform outage into a sign-off outage.
  it('holds nothing when the options were not read', () => {
    expect(
      unmatchedDropdowns({ ...values, teacherName: 'A New Teacher' }, { formOptions: null }),
    ).toEqual([]);
  });

  it('ignores a dropdown the form does not have', () => {
    expect(
      unmatchedDropdowns(
        { ...values, fi: 'anything' },
        { formOptions: { teacherName: OPTIONS.teacherName, courseCode: OPTIONS.courseCode } },
      ),
    ).toEqual([]);
  });
});

/** A Jotform client whose questions are the ones given. */
function questions(qs: JotformQuestion[]): Pick<JotformClient, 'getQuestions'> {
  return { getQuestions: vi.fn().mockResolvedValue(qs) };
}

describe('loadFormOptions', () => {
  it('keeps the three dropdowns, split on "|" and trimmed', async () => {
    const opts = await loadFormOptions(
      questions([
        { name: 'teacherName', type: 'control_dropdown', options: 'Jared Feldman| Kenyon Smith ' },
        { name: 'fi', type: 'control_dropdown', options: 'HALO|SELF PAY||' },
        { name: 'courseCode', type: 'control_dropdown', options: 'DJ FOR EVERYONE - 60 MINUTES' },
        { name: 'student', type: 'control_fullname' },
        { name: 'other', type: 'control_dropdown', options: 'x|y' },
        { name: 'teacherName2', type: 'control_textbox', options: 'z' },
      ]),
      '42',
    );
    expect(opts).toEqual({
      teacherName: ['Jared Feldman', 'Kenyon Smith'],
      fi: ['HALO', 'SELF PAY'],
      courseCode: ['DJ FOR EVERYONE - 60 MINUTES'],
    });
  });
});

describe('withFormOptions', () => {
  const SIGNOFF = {
    formId: '42',
    apiHost: 'api.example.test',
    apiKey: 'test-jotform-key',
  } as SignoffConfig;
  const config = (s: Partial<SignoffConfig> = {}) =>
    ({ signoff: { ...SIGNOFF, ...s }, runtime: { httpTimeoutMs: 1000 } }) as unknown as AppConfig;

  it('reads the options into the sign-off config', async () => {
    const r = await withFormOptions(
      config(),
      questions([{ name: 'fi', type: 'control_dropdown', options: 'HALO' }]),
    );
    expect(r.problem).toBeNull();
    expect(r.signoff.formOptions).toEqual({ fi: ['HALO'] });
    expect(r.signoff.apiKey).toBe('test-jotform-key');
  });

  it('makes no call and says why when the API is not configured', async () => {
    const jotform = questions([]);
    const r = await withFormOptions(config({ apiKey: null }), jotform);
    expect(r.signoff.formOptions).toBeNull();
    expect(r.problem).toContain('not configured');
    expect(jotform.getQuestions).not.toHaveBeenCalled();
  });

  // FAILS OPEN: an outage must not stop sign-offs, and must not throw.
  it('leaves the options null when the read fails, and does not throw', async () => {
    const failing = { getQuestions: vi.fn().mockRejectedValue(new Error('Jotform error 401')) };
    const r = await withFormOptions(config(), failing);
    expect(r.signoff.formOptions).toBeNull();
    expect(r.problem).toContain('Jotform error 401');
  });
});

describe('SIGNOFF_OPTION_ALIASES', () => {
  it('is the four confirmed aliases when unset or empty', () => {
    expect(runtimeOptionsSchema.parse({}).SIGNOFF_OPTION_ALIASES).toEqual(DEFAULT_OPTION_ALIASES);
    expect(
      runtimeOptionsSchema.parse({ SIGNOFF_OPTION_ALIASES: '' }).SIGNOFF_OPTION_ALIASES,
    ).toEqual(DEFAULT_OPTION_ALIASES);
  });

  it('adds to the defaults, and overrides one it names', () => {
    const parsed = runtimeOptionsSchema.parse({
      SIGNOFF_OPTION_ALIASES: ' New Teacher = N. Teacher | METROPOLITAN=MNY ',
    }).SIGNOFF_OPTION_ALIASES;
    expect(parsed).toContainEqual(['New Teacher', 'N. Teacher']);
    expect(parsed).toContainEqual(['METROPOLITAN', 'MNY']);
    expect(parsed).not.toContainEqual(['METROPOLITAN', 'METDEV']);
    expect(parsed).toContainEqual(['Robert Sewall', 'Rob Sewall']);
  });

  it.each(['no equals sign', 'Left only=', '=Right only', 'a=b=c', 'ok=fine|broken'])(
    'refuses a malformed value: %j',
    (value) => {
      expect(() => runtimeOptionsSchema.parse({ SIGNOFF_OPTION_ALIASES: value })).toThrow(
        /SIGNOFF_OPTION_ALIASES/,
      );
    },
  );
});
