import * as v from 'valibot';
import { fromBase64Url, toBase64Url } from './providers/webpush';

export interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

export interface AppEntry {
  kind: 'fcm' | 'webpush';
}

/** What identifies this gateway to a browser's push service (RFC 8292). */
export interface Vapid {
  /** A `mailto:` or `https:` URL the push service can reach the operator on. */
  subject: string;
  privateKey: JsonWebKey;
  /** The uncompressed point, base64url: what the client subscribes with. */
  publicKey: string;
}

export interface Config {
  apps: Readonly<Record<string, AppEntry>>;
  serviceAccount: ServiceAccount;
  /** Unset until the deployment has a VAPID key; web pushers then fail, FCM is unaffected. */
  vapid?: Vapid;
}

/** Thrown when the Worker's vars or secrets are missing or malformed. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const PEM_HEADER = '-----BEGIN PRIVATE KEY-----';

const AppsSchema = v.pipe(
  // `v.record` accepts arrays and would output index keys, so reject them.
  v.custom<unknown>((input) => !Array.isArray(input)),
  v.record(v.string(), v.object({ kind: v.picklist(['fcm', 'webpush']) })),
  v.minEntries(1),
);

const ServiceAccountSchema = v.pipe(
  v.looseObject({
    project_id: v.pipe(v.string(), v.nonEmpty()),
    client_email: v.pipe(v.string(), v.nonEmpty()),
    private_key: v.pipe(
      v.string(),
      // Copy-pasted service-account JSON often carries literal `\n` escapes.
      v.transform((key) => key.replaceAll('\\n', '\n')),
      v.startsWith(PEM_HEADER),
    ),
  }),
  v.transform((sa): ServiceAccount => ({
    projectId: sa.project_id,
    clientEmail: sa.client_email,
    privateKey: sa.private_key,
  })),
);

// A P-256 coordinate or scalar: 32 bytes as unpadded base64url.
const P256Value = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{43}$/));

const VapidKeySchema = v.object({
  kty: v.literal('EC'),
  crv: v.literal('P-256'),
  x: P256Value,
  y: P256Value,
  d: P256Value,
});

const VapidSubjectSchema = v.pipe(
  v.string(),
  v.regex(/^(mailto:|https:\/\/)./),
);

/**
 * Describes where validation failed, from issue paths only. Valibot's own
 * messages can include the received value, which may be secret.
 */
function describeIssues(
  root: string,
  issues: [v.BaseIssue<unknown>, ...v.BaseIssue<unknown>[]],
): string {
  const paths = new Set(
    issues.map((issue) =>
      [root, ...(issue.path ?? []).map((item) => String(item.key))].join('.'),
    ),
  );
  return `invalid ${[...paths].join(', ')}`;
}

function parseSecret(name: string, raw: unknown): unknown {
  if (raw === undefined) {
    throw new ConfigError(`${name} is not set`);
  }
  if (typeof raw !== 'string') {
    throw new ConfigError(`${name} must be a JSON string`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    // Not chained: the parser's message can quote part of the input.
    throw new ConfigError(`${name} is not valid JSON`);
  }
}

/** Throws a ConfigError for a key or subject that is set but unusable. */
export function parseVapid(env: {
  VAPID_PRIVATE_KEY?: unknown;
  VAPID_SUBJECT?: unknown;
}): Vapid | undefined {
  if (env.VAPID_PRIVATE_KEY === undefined) return undefined;
  const key = v.safeParse(
    VapidKeySchema,
    parseSecret('VAPID_PRIVATE_KEY', env.VAPID_PRIVATE_KEY),
  );
  if (!key.success) {
    throw new ConfigError(describeIssues('VAPID_PRIVATE_KEY', key.issues));
  }
  const subject = v.safeParse(VapidSubjectSchema, env.VAPID_SUBJECT);
  if (!subject.success) {
    throw new ConfigError('VAPID_SUBJECT must be a mailto: or https: URL');
  }
  const { x, y } = key.output;
  return {
    subject: subject.output,
    privateKey: key.output,
    publicKey: toBase64Url(
      Uint8Array.of(
        4,
        ...(fromBase64Url(x) ?? []),
        ...(fromBase64Url(y) ?? []),
      ),
    ),
  };
}

export function parseConfig(env: {
  APPS: unknown;
  FCM_SERVICE_ACCOUNT: unknown;
  VAPID_PRIVATE_KEY?: unknown;
  VAPID_SUBJECT?: unknown;
}): Config {
  const apps = v.safeParse(AppsSchema, env.APPS);
  if (!apps.success) {
    throw new ConfigError(describeIssues('APPS', apps.issues));
  }

  const sa = v.safeParse(
    ServiceAccountSchema,
    parseSecret('FCM_SERVICE_ACCOUNT', env.FCM_SERVICE_ACCOUNT),
  );
  if (!sa.success) {
    throw new ConfigError(describeIssues('FCM_SERVICE_ACCOUNT', sa.issues));
  }

  // Web Push is the newer, optional half: its bad setting must not stop phones.
  let vapid: Vapid | undefined;
  try {
    vapid = parseVapid(env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(
      JSON.stringify({ event: 'config_error', message: err.message }),
    );
  }
  return {
    apps: apps.output,
    serviceAccount: sa.output,
    ...(vapid && { vapid }),
  };
}
