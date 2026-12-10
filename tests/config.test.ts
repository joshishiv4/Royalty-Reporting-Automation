import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/index.js';
import { ConfigValidationError } from '../src/config/schema.js';
import { MissingSecretsError } from '../src/secrets/types.js';
import { FAKE_BUNDLES, FakeProvider, StaticProvider } from './helpers/fixtures.js';

describe('loadConfig', () => {
  it('switches host, region and business id when APP_ENV changes', async () => {
    const provider = new FakeProvider();

    const dev = await loadConfig({ processEnv: { APP_ENV: 'dev' }, provider });
    const prod = await loadConfig({ processEnv: { APP_ENV: 'prod' }, provider });

    // The acceptance criterion: one env var, three different values, no code change.
    expect(dev.wl.host).not.toBe(prod.wl.host);
    expect(dev.wl.idRegion).not.toBe(prod.wl.idRegion);
    expect(dev.wl.kBusiness).not.toBe(prod.wl.kBusiness);
    expect(dev.supabase.url).not.toBe(prod.supabase.url);
    expect(provider.calls).toEqual(['dev', 'prod']);
  });

  it('derives baseUrl as https from the bare host', async () => {
    const config = await loadConfig({
      processEnv: { APP_ENV: 'dev' },
      provider: new FakeProvider(),
    });
    expect(config.wl.baseUrl).toBe(`https://${FAKE_BUNDLES.dev.WL_API_HOST}`);
  });

  it('keeps k_business as text and id_region as a number', async () => {
    const config = await loadConfig({
      processEnv: { APP_ENV: 'prod' },
      provider: new FakeProvider(),
    });
    expect(typeof config.wl.kBusiness).toBe('string');
    expect(typeof config.wl.idRegion).toBe('number');
  });

  it('rejects an unknown or missing APP_ENV', async () => {
    await expect(loadConfig({ processEnv: {}, provider: new FakeProvider() })).rejects.toThrow(
      ConfigValidationError,
    );
    await expect(
      loadConfig({ processEnv: { APP_ENV: 'staging' }, provider: new FakeProvider() }),
    ).rejects.toThrow(/APP_ENV/);
  });

  it('lists every missing key instead of failing on the first', async () => {
    const partial = { ...FAKE_BUNDLES.dev };
    delete (partial as Record<string, unknown>).WL_K_BUSINESS;
    delete (partial as Record<string, unknown>).GHL_API_TOKEN;

    const error = await loadConfig({
      processEnv: { APP_ENV: 'dev' },
      provider: new StaticProvider(partial),
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MissingSecretsError);
    expect((error as MissingSecretsError).missing).toEqual(['WL_K_BUSINESS', 'GHL_API_TOKEN']);
  });

  it('rejects a host that carries a scheme or a path', async () => {
    for (const host of ['https://wl.example.test', 'wl.example.test/v1', 'wl.example.test/']) {
      const error = await loadConfig({
        processEnv: { APP_ENV: 'dev' },
        provider: new StaticProvider({ ...FAKE_BUNDLES.dev, WL_API_HOST: host }),
      }).catch((e: unknown) => e);
      expect(error, host).toBeInstanceOf(ConfigValidationError);
      expect((error as ConfigValidationError).message).toContain('WL_API_HOST');
    }
  });

  it('rejects a non-numeric region and a non-numeric business key', async () => {
    await expect(
      loadConfig({
        processEnv: { APP_ENV: 'dev' },
        provider: new StaticProvider({ ...FAKE_BUNDLES.dev, WL_ID_REGION: 'two' }),
      }),
    ).rejects.toThrow(/WL_ID_REGION/);

    await expect(
      loadConfig({
        processEnv: { APP_ENV: 'dev' },
        provider: new StaticProvider({ ...FAKE_BUNDLES.dev, WL_K_BUSINESS: 'abc' }),
      }),
    ).rejects.toThrow(/WL_K_BUSINESS/);
  });

  it('rejects a value still left as an .env.example placeholder', async () => {
    const error = await loadConfig({
      processEnv: { APP_ENV: 'dev' },
      provider: new StaticProvider({
        ...FAKE_BUNDLES.dev,
        SUPABASE_SERVICE_ROLE_KEY: '<supabase-service-role-key>',
      }),
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConfigValidationError);
    expect((error as ConfigValidationError).message).toMatch(/placeholder/);
  });

  it.each(['FILL_ME', 'TODO', 'CHANGEME', '<wl-k-business>'])(
    'names %s as an unfilled placeholder rather than a format error',
    async (marker) => {
      const error = await loadConfig({
        processEnv: { APP_ENV: 'dev' },
        provider: new StaticProvider({ ...FAKE_BUNDLES.dev, WL_K_BUSINESS: marker }),
      }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConfigValidationError);
      expect((error as ConfigValidationError).message).toMatch(/WL_K_BUSINESS.*placeholder/);
    },
  );

  it('never echoes a rejected value in the error message', async () => {
    const secret = 'a-real-looking-secret-value';
    const error = await loadConfig({
      processEnv: { APP_ENV: 'dev' },
      provider: new StaticProvider({ ...FAKE_BUNDLES.dev, WL_ID_REGION: secret }),
    }).catch((e: unknown) => e);

    expect((error as Error).message).not.toContain(secret);
  });

  it('applies runtime defaults and honours overrides', async () => {
    const defaults = await loadConfig({
      processEnv: { APP_ENV: 'dev' },
      provider: new FakeProvider(),
    });
    expect(defaults.runtime).toMatchObject({
      logLevel: 'info',
      maxConcurrency: 5,
    });

    const tuned = await loadConfig({
      processEnv: {
        APP_ENV: 'dev',
        LOG_LEVEL: 'debug',
        WL_MAX_CONCURRENCY: '2',
      },
      provider: new FakeProvider(),
    });
    expect(tuned.runtime).toMatchObject({
      logLevel: 'debug',
      maxConcurrency: 2,
    });
  });

  it('treats an unset, empty or whitespace SMTP_HOST as notifications OFF', async () => {
    // The empty case is the one that bites. `vercel env add SMTP_HOST <env>`
    // with a blank value prompt stores "", and an empty string that reaches
    // `smtp.host` as "" rather than null makes the notifier believe it is
    // configured - so every run opens a connection to nowhere. Whitespace is
    // the same mistake with a space bar involved.
    for (const SMTP_HOST of [undefined, '', '   ']) {
      const config = await loadConfig({
        processEnv: { APP_ENV: 'dev', ...(SMTP_HOST === undefined ? {} : { SMTP_HOST }) },
        provider: new FakeProvider(),
      });
      expect(config.smtp.host).toBeNull();
    }
  });

  it('switches notifications on when SMTP_HOST has a value', async () => {
    const config = await loadConfig({
      processEnv: { APP_ENV: 'dev', SMTP_HOST: 'smtp.example.test', SMTP_PORT: '465' },
      provider: new FakeProvider(),
    });
    expect(config.smtp.host).toBe('smtp.example.test');
    expect(config.smtp.port).toBe(465);
    // Recipient survives with no env var at all - a fresh install still reaches
    // somebody rather than silently mailing nobody.
    expect(config.smtp.to.length).toBeGreaterThan(0);
  });

  it('returns a frozen config so nothing can mutate it mid-run', async () => {
    const config = await loadConfig({
      processEnv: { APP_ENV: 'dev' },
      provider: new FakeProvider(),
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.wl)).toBe(true);
  });

  // TASK 044. The gate's default is a safety property, not a convenience: a
  // deployment that has never heard of this setting must HOLD rather than email
  // a child's parent. Default-off would mean the gate protects only the
  // environments somebody remembered to configure.
  it('holds sign-offs by default - SIGNOFF_REQUIRE_APPROVAL unset means on', async () => {
    const config = await loadConfig({
      processEnv: { APP_ENV: 'dev' },
      provider: new FakeProvider(),
    });
    expect(config.signoff.requireApproval).toBe(true);
  });

  // The GitHub workflow passes an unset secret as "". Read literally by a
  // z.enum that is the whole sync failing config validation, so empty has to
  // mean the default - the same trap SIGNOFF_CLASSES records.
  it('reads an empty SIGNOFF_REQUIRE_APPROVAL as the default, not as an error', async () => {
    const config = await loadConfig({
      processEnv: { APP_ENV: 'dev', SIGNOFF_REQUIRE_APPROVAL: '' },
      provider: new FakeProvider(),
    });
    expect(config.signoff.requireApproval).toBe(true);
  });

  it('turns the gate off only on an explicit false or 0', async () => {
    for (const v of ['false', '0', 'FALSE']) {
      const config = await loadConfig({
        processEnv: { APP_ENV: 'dev', SIGNOFF_REQUIRE_APPROVAL: v },
        provider: new FakeProvider(),
      });
      expect(config.signoff.requireApproval, v).toBe(false);
    }
    for (const v of ['true', '1', 'True']) {
      const config = await loadConfig({
        processEnv: { APP_ENV: 'dev', SIGNOFF_REQUIRE_APPROVAL: v },
        provider: new FakeProvider(),
      });
      expect(config.signoff.requireApproval, v).toBe(true);
    }
  });

  // A TYPO MUST NOT TURN THE GATE OFF. "no", "off" and "disabled" all read as
  // config errors rather than as false: for a gate standing between an
  // automated email and a family, silently reading a misspelling as "send
  // everything" is the failure the gate exists to prevent.
  it('rejects a misspelled SIGNOFF_REQUIRE_APPROVAL instead of reading it as off', async () => {
    for (const v of ['no', 'off', 'disabled', 'nope']) {
      const error: unknown = await loadConfig({
        processEnv: { APP_ENV: 'dev', SIGNOFF_REQUIRE_APPROVAL: v },
        provider: new FakeProvider(),
      }).catch((e: unknown) => e);
      expect(error, v).toBeInstanceOf(ConfigValidationError);
      expect((error as ConfigValidationError).message, v).toContain('SIGNOFF_REQUIRE_APPROVAL');
    }
  });
});

describe('SIGNOFF_ALLOW_TEST_RECIPIENT - the chosen recipient (task 045)', () => {
  // THE OPPOSITE DEFAULT FROM THE GATE, and for the same reason: each flag
  // defaults to its safer side. A deployment that has never heard of this
  // setting must not offer a way to point a child's lesson details away from
  // their parent.
  it('is off by default', async () => {
    const config = await loadConfig({
      processEnv: { APP_ENV: 'dev' },
      provider: new FakeProvider(),
    });
    expect(config.signoff.allowTestRecipient).toBe(false);
  });

  it('reads an empty value as the default, not as an error', async () => {
    const config = await loadConfig({
      processEnv: { APP_ENV: 'dev', SIGNOFF_ALLOW_TEST_RECIPIENT: '' },
      provider: new FakeProvider(),
    });
    expect(config.signoff.allowTestRecipient).toBe(false);
  });

  // Also proves the value is MAPPED in config/index.ts. A flag declared in the
  // schema and never mapped reads as false forever, which looks exactly like
  // "the feature is off" - the quietest way for a setting to do nothing.
  it('turns on only on an explicit true or 1', async () => {
    for (const v of ['true', '1', 'True']) {
      const config = await loadConfig({
        processEnv: { APP_ENV: 'dev', SIGNOFF_ALLOW_TEST_RECIPIENT: v },
        provider: new FakeProvider(),
      });
      expect(config.signoff.allowTestRecipient, v).toBe(true);
    }
    for (const v of ['false', '0', 'FALSE']) {
      const config = await loadConfig({
        processEnv: { APP_ENV: 'dev', SIGNOFF_ALLOW_TEST_RECIPIENT: v },
        provider: new FakeProvider(),
      });
      expect(config.signoff.allowTestRecipient, v).toBe(false);
    }
  });

  it('rejects a misspelling instead of reading it as on', async () => {
    for (const v of ['yes', 'on', 'enabled']) {
      const error: unknown = await loadConfig({
        processEnv: { APP_ENV: 'dev', SIGNOFF_ALLOW_TEST_RECIPIENT: v },
        provider: new FakeProvider(),
      }).catch((e: unknown) => e);
      expect(error, v).toBeInstanceOf(ConfigValidationError);
      expect((error as ConfigValidationError).message, v).toContain('SIGNOFF_ALLOW_TEST_RECIPIENT');
    }
  });
});

describe('SIGNOFF_PAUSE_REMINDERS - reminders off entirely (10 Dec 2026)', () => {
  // OFF BY DEFAULT, which is NOT the "safer side" argument the two flags above
  // make - it is the opposite one. Reminders are the intended behaviour, so a
  // deployment that has never heard of this setting must keep sending them.
  // Default-on would have stopped production reminding anybody the moment this
  // landed, and the symptom of that is an email nobody receives: invisible.
  it('is off by default', async () => {
    const config = await loadConfig({
      processEnv: { APP_ENV: 'dev' },
      provider: new FakeProvider(),
    });
    expect(config.signoff.pauseReminders).toBe(false);
  });

  it('reads an empty value as the default, not as an error', async () => {
    const config = await loadConfig({
      processEnv: { APP_ENV: 'dev', SIGNOFF_PAUSE_REMINDERS: '' },
      provider: new FakeProvider(),
    });
    expect(config.signoff.pauseReminders).toBe(false);
  });

  // Also proves the value is MAPPED in config/index.ts: a flag declared and
  // never mapped reads as false forever, which here means "reminders still go
  // out" while the operator who set it believes they have stopped.
  it('turns on only on an explicit true or 1', async () => {
    for (const v of ['true', '1', 'True']) {
      const config = await loadConfig({
        processEnv: { APP_ENV: 'dev', SIGNOFF_PAUSE_REMINDERS: v },
        provider: new FakeProvider(),
      });
      expect(config.signoff.pauseReminders, v).toBe(true);
    }
    for (const v of ['false', '0', 'FALSE']) {
      const config = await loadConfig({
        processEnv: { APP_ENV: 'dev', SIGNOFF_PAUSE_REMINDERS: v },
        provider: new FakeProvider(),
      });
      expect(config.signoff.pauseReminders, v).toBe(false);
    }
  });

  it('rejects a misspelling instead of reading it as off', async () => {
    for (const v of ['yes', 'on', 'paused']) {
      const error: unknown = await loadConfig({
        processEnv: { APP_ENV: 'dev', SIGNOFF_PAUSE_REMINDERS: v },
        provider: new FakeProvider(),
      }).catch((e: unknown) => e);
      expect(error, v).toBeInstanceOf(ConfigValidationError);
      expect((error as ConfigValidationError).message, v).toContain('SIGNOFF_PAUSE_REMINDERS');
    }
  });
});

describe('STUDIO_SMTP_* - the studio mailbox (4 Dec 2026)', () => {
  const STUDIO = {
    STUDIO_SMTP_HOST: 'smtp.studio.test',
    STUDIO_SMTP_PORT: '587',
    STUDIO_SMTP_USER: 'studio@studio.test',
    STUDIO_SMTP_PASSWORD: 'studio-app-password',
    STUDIO_SMTP_FROM: 'studio@studio.test',
  };

  it('is unconfigured by default, which means fall back to the operator mailbox', async () => {
    const config = await loadConfig({
      processEnv: { APP_ENV: 'dev' },
      provider: new FakeProvider(),
    });
    expect(config.studioSmtp.host).toBeNull();
  });

  // Also proves all five are MAPPED in config/index.ts. A variable declared in
  // the schema and never forwarded reads as unset forever, which looks exactly
  // like "not configured yet" - and has shipped twice in this project already
  // (SIGNOFF_REQUIRE_APPROVAL, SIGNOFF_ALLOW_TEST_RECIPIENT).
  it('reads all five through to the config object', async () => {
    const config = await loadConfig({
      processEnv: { APP_ENV: 'dev', ...STUDIO },
      provider: new FakeProvider(),
    });
    expect(config.studioSmtp).toEqual({
      host: 'smtp.studio.test',
      port: 587,
      user: 'studio@studio.test',
      password: 'studio-app-password',
      from: 'studio@studio.test',
    });
  });

  // THE CASE GOOGLE MAKES INVISIBLE. Set the From and forget the credentials,
  // and a fallback would send a parent's sign-off from the operator's address
  // while the deployment believed it was the studio - with Google rewriting
  // rather than refusing, so nothing fails. Refusing to start is the only
  // honest answer.
  it('refuses to start when the block is half set, naming what is missing', async () => {
    await expect(
      loadConfig({
        processEnv: { APP_ENV: 'dev', STUDIO_SMTP_FROM: 'studio@studio.test' },
        provider: new FakeProvider(),
      }),
    ).rejects.toThrow(/STUDIO_SMTP_PASSWORD/);
  });

  it('refuses on any one missing field, not just the obvious ones', async () => {
    for (const key of Object.keys(STUDIO)) {
      const partial: Record<string, string> = { APP_ENV: 'dev', ...STUDIO };
      delete partial[key];
      await expect(
        loadConfig({ processEnv: partial, provider: new FakeProvider() }),
        key,
      ).rejects.toThrow(new RegExp(key));
    }
  });

  it('rejects a From that is not an email address', async () => {
    await expect(
      loadConfig({
        processEnv: { APP_ENV: 'dev', ...STUDIO, STUDIO_SMTP_FROM: 'not-an-address' },
        provider: new FakeProvider(),
      }),
    ).rejects.toThrow(/STUDIO_SMTP_FROM/);
  });

  // Empty is unset, as everywhere else here: an unset GitHub secret arrives as
  // "" rather than as absent, so "" must not count as "set" and trip the
  // half-configured refusal on a deployment that never configured any of it.
  it('treats empty strings as unset, so unset secrets do not look half set', async () => {
    const config = await loadConfig({
      processEnv: {
        APP_ENV: 'dev',
        STUDIO_SMTP_HOST: '',
        STUDIO_SMTP_USER: '',
        STUDIO_SMTP_PASSWORD: '',
        STUDIO_SMTP_FROM: '',
      },
      provider: new FakeProvider(),
    });
    expect(config.studioSmtp.host).toBeNull();
  });
});
