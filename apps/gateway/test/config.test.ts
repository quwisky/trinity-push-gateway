import { describe, expect, it, vi } from 'vitest';
import { ConfigError, parseConfig, parseVapid } from '../src/config';

const validSa = {
  type: 'service_account',
  project_id: 'p1',
  client_email: 'gw@p1.iam.gserviceaccount.com',
  private_key: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n',
};

const apps = { 'dev.trinityproject.trinity.android': { kind: 'fcm' } };

function parse(
  overrides: {
    APPS?: unknown;
    FCM_SERVICE_ACCOUNT?: unknown;
    VAPID_PRIVATE_KEY?: unknown;
    VAPID_SUBJECT?: unknown;
  } = {},
) {
  return parseConfig({
    APPS: apps,
    FCM_SERVICE_ACCOUNT: JSON.stringify(validSa),
    ...overrides,
  });
}

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as ConfigError).message;
  }
  throw new Error('expected parseConfig to throw');
}

describe('parseConfig', () => {
  it('parses APPS and service account', () => {
    expect(parse()).toEqual({
      apps,
      serviceAccount: {
        projectId: 'p1',
        clientEmail: 'gw@p1.iam.gserviceaccount.com',
        privateKey: validSa.private_key,
      },
    });
  });

  it('rejects an unknown kind', () => {
    expect(messageOf(() => parse({ APPS: { a: { kind: 'apns' } } }))).toContain(
      'APPS',
    );
  });

  it('rejects an array APPS', () => {
    expect(() => parse({ APPS: [{ kind: 'fcm' }] })).toThrow(ConfigError);
    expect(messageOf(() => parse({ APPS: [{ kind: 'fcm' }] }))).toContain(
      'APPS',
    );
  });

  it('rejects empty APPS', () => {
    expect(messageOf(() => parse({ APPS: {} }))).toBe('invalid APPS');
  });

  it('rejects a missing secret', () => {
    expect(messageOf(() => parse({ FCM_SERVICE_ACCOUNT: undefined }))).toBe(
      'FCM_SERVICE_ACCOUNT is not set',
    );
  });

  it.each([42, null, {}, ['x']])(
    'rejects a secret that is not a string (%j)',
    (secret) => {
      expect(messageOf(() => parse({ FCM_SERVICE_ACCOUNT: secret }))).toBe(
        'FCM_SERVICE_ACCOUNT must be a JSON string',
      );
    },
  );

  it('rejects a non-JSON secret', () => {
    expect(messageOf(() => parse({ FCM_SERVICE_ACCOUNT: 'nope' }))).toBe(
      'FCM_SERVICE_ACCOUNT is not valid JSON',
    );
  });

  it.each([
    ['null', 'null'],
    ['an array', '[]'],
    ['a string', '"x"'],
  ])('rejects a secret that is JSON %s, not an object', (_name, secret) => {
    expect(messageOf(() => parse({ FCM_SERVICE_ACCOUNT: secret }))).toMatch(
      /^invalid FCM_SERVICE_ACCOUNT/,
    );
  });

  it.each(['project_id', 'client_email'])('rejects an empty %s', (field) => {
    const message = messageOf(() =>
      parse({
        FCM_SERVICE_ACCOUNT: JSON.stringify({ ...validSa, [field]: '' }),
      }),
    );
    expect(message).toBe(`invalid FCM_SERVICE_ACCOUNT.${field}`);
  });

  it('rejects a service account missing private_key', () => {
    const rest: Record<string, unknown> = { ...validSa };
    delete rest.private_key;
    expect(() => parse({ FCM_SERVICE_ACCOUNT: JSON.stringify(rest) })).toThrow(
      ConfigError,
    );
  });

  it('unescapes literal \\n in private_key', () => {
    const escaped = {
      ...validSa,
      private_key:
        '-----BEGIN PRIVATE KEY-----\\nMIIB\\n-----END PRIVATE KEY-----\\n',
    };
    const { serviceAccount } = parse({
      FCM_SERVICE_ACCOUNT: JSON.stringify(escaped),
    });
    expect(serviceAccount.privateKey).toContain('\n');
    expect(serviceAccount.privateKey).toBe(validSa.private_key);
  });

  it('never echoes the key in errors', () => {
    const message = messageOf(() =>
      parse({
        FCM_SERVICE_ACCOUNT: JSON.stringify({
          ...validSa,
          private_key: 'SECRETVALUE',
        }),
      }),
    );
    expect(message).toContain('FCM_SERVICE_ACCOUNT.private_key');
    expect(message).not.toContain('SECRETVALUE');
  });
});

describe('parseConfig with a VAPID key', () => {
  // RFC 8292, section 2.4: the key pair of its example, public point first.
  const x = 'DUfHPKLVFQzVvnCPGyfucbECzPDa7rWbXriLcysAjEc';
  const y = 'F6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs';
  const key = { kty: 'EC', crv: 'P-256', x, y, d: 'a'.repeat(43) };
  const webApps = { 'x.web': { kind: 'webpush' } };

  it('accepts a web app without one, so a deployment can add the key later', () => {
    expect(parse({ APPS: webApps }).vapid).toBeUndefined();
  });

  it('reads the key and derives the public key the client subscribes with', () => {
    const { vapid } = parse({
      APPS: webApps,
      VAPID_PRIVATE_KEY: JSON.stringify(key),
      VAPID_SUBJECT: 'mailto:ops@example.org',
    });
    expect(vapid).toEqual({
      subject: 'mailto:ops@example.org',
      privateKey: key,
      publicKey:
        'BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs',
    });
  });

  it.each([
    ['no JSON', 'not json', 'VAPID_PRIVATE_KEY is not valid JSON'],
    ['no string', key, 'VAPID_PRIVATE_KEY must be a JSON string'],
    ['another curve', JSON.stringify({ ...key, crv: 'P-384' }), '.crv'],
    ['no private part', JSON.stringify({ ...key, d: undefined }), '.d'],
    ['a short coordinate', JSON.stringify({ ...key, x: 'abc' }), '.x'],
  ])('refuses a key that is %s, without quoting it', (_name, secret, where) => {
    const message = messageOf(() =>
      parseVapid({ VAPID_PRIVATE_KEY: secret, VAPID_SUBJECT: 'mailto:a@b.c' }),
    );
    expect(message).toContain(where);
    expect(message).not.toContain('aaaa');
  });

  it.each([undefined, '', 'ops@example.org', 'http://example.org', 7])(
    'refuses the subject %j',
    (subject) => {
      expect(
        messageOf(() =>
          parseVapid({
            VAPID_PRIVATE_KEY: JSON.stringify(key),
            VAPID_SUBJECT: subject,
          }),
        ),
      ).toContain('VAPID_SUBJECT');
    },
  );

  it('reports a refused key and goes on without Web Push', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const config = parse({ APPS: webApps, VAPID_PRIVATE_KEY: 'not json' });
      expect(config.vapid).toBeUndefined();
      expect(config.serviceAccount.projectId).toBe('p1');
      expect(errors).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'config_error',
          message: 'VAPID_PRIVATE_KEY is not valid JSON',
        }),
      );
    } finally {
      errors.mockRestore();
    }
  });
});
