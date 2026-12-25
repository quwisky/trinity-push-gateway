import type { ServiceAccount } from '../../src/config';
import { ecdhWith } from '../../src/providers/webpush';

function toPem(pkcs8: ArrayBuffer): string {
  const base64 = btoa(String.fromCharCode(...new Uint8Array(pkcs8)));
  const lines = base64.match(/.{1,64}/g) ?? [];
  return [
    '-----BEGIN PRIVATE KEY-----',
    ...lines,
    '-----END PRIVATE KEY-----',
    '',
  ].join('\n');
}

/** Generates a throwaway service account whose key is created per call. */
export async function makeServiceAccount(): Promise<{
  serviceAccount: ServiceAccount;
  publicKey: CryptoKey;
}> {
  const { privateKey, publicKey } = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const pkcs8 = (await crypto.subtle.exportKey(
    'pkcs8',
    privateKey,
  )) as ArrayBuffer;
  return {
    serviceAccount: {
      projectId: 'test-project',
      clientEmail: `sa-${crypto.randomUUID()}@test-project.iam.gserviceaccount.com`,
      privateKey: toPem(pkcs8),
    },
    publicKey,
  };
}

/** A throwaway VAPID private key, as the `VAPID_PRIVATE_KEY` secret holds it. */
export async function makeVapidKey(): Promise<JsonWebKey> {
  const { privateKey } = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const { kty, crv, x, y, d } = (await crypto.subtle.exportKey(
    'jwk',
    privateKey,
  )) as JsonWebKey;
  return { kty, crv, x, y, d };
}

async function hkdf(
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  bytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, [
    'deriveBits',
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info },
      key,
      bytes * 8,
    ),
  );
}

/**
 * A throwaway browser push subscription, with the receiving side of RFC 8291 written
 * apart from the gateway's sender so one checks the other.
 */
export async function makeSubscription(): Promise<{
  p256dh: Uint8Array<ArrayBuffer>;
  auth: Uint8Array<ArrayBuffer>;
  decrypt(message: Uint8Array): Promise<string>;
}> {
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' };
  const keys = (await crypto.subtle.generateKey(ecdh, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const p256dh = new Uint8Array(
    (await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer,
  );
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const text = (value: string) => new TextEncoder().encode(value);

  return {
    p256dh,
    auth,
    async decrypt(message) {
      const salt = message.slice(0, 16);
      const keyLength = message[20] ?? 0;
      const senderPublic = message.slice(21, 21 + keyLength);
      const sender = await crypto.subtle.importKey(
        'raw',
        senderPublic,
        ecdh,
        false,
        [],
      );
      const shared = new Uint8Array(
        await crypto.subtle.deriveBits(ecdhWith(sender), keys.privateKey, 256),
      );
      const ikm = await hkdf(
        auth,
        shared,
        new Uint8Array([
          ...text('WebPush: info\0'),
          ...p256dh,
          ...senderPublic,
        ]),
        32,
      );
      const key = await crypto.subtle.importKey(
        'raw',
        await hkdf(salt, ikm, text('Content-Encoding: aes128gcm\0'), 16),
        'AES-GCM',
        false,
        ['decrypt'],
      );
      const record = new Uint8Array(
        await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: await hkdf(salt, ikm, text('Content-Encoding: nonce\0'), 12),
          },
          key,
          message.slice(21 + keyLength),
        ),
      );
      if (record.at(-1) !== 2) throw new Error('no last-record delimiter');
      return new TextDecoder().decode(record.slice(0, -1));
    },
  };
}
