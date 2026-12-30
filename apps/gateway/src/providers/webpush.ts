import { SignJWT, importJWK } from 'jose';
import type { Vapid } from '../config';
import type { Device, Notification } from '../notify/parse';
import type { SendResult } from './fcm';

/**
 * Push services a browser may hand out an endpoint on: Chromium browsers (FCM), Firefox,
 * Edge (WNS) and Safari. The endpoint is a URL the client chose, so nothing else is called.
 * An entry that opens with a dot also matches every host below it.
 */
const PUSH_SERVICE_HOSTS = [
  'fcm.googleapis.com',
  '.push.services.mozilla.com',
  '.notify.windows.com',
  '.push.apple.com',
];

/** Push services accept 4096 bytes; the record adds 86 for its header and 17 around the text. */
export const MAX_PAYLOAD_BYTES = 3072;

const TTL_SECONDS = 86_400;
const JWT_LIFETIME_S = 12 * 3600;
const RECORD_SIZE = 4096;
const PUBLIC_KEY_BYTES = 65;
const AUTH_BYTES = 16;

const encoder = new TextEncoder();

/** The bytes of unpadded base64url `text`, or null when it is not that. */
export function fromBase64Url(text: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

export function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** The endpoint as a URL when it is one of a known push service, else null. */
export function pushServiceUrl(endpoint: unknown): URL | null {
  if (typeof endpoint !== 'string') return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port !== '') return null;
  if (url.username !== '' || url.password !== '') return null;
  // An empty label (`a..push.apple.com`) names no host a push service has.
  if (url.hostname.startsWith('.') || url.hostname.includes('..')) return null;
  const known = PUSH_SERVICE_HOSTS.some((host) =>
    host.startsWith('.') ? url.hostname.endsWith(host) : url.hostname === host,
  );
  return known ? url : null;
}

/**
 * The JSON a browser's service worker receives, or null when there is nothing to send:
 * the pusher's `default_payload`, then the IDs and unread count of the notification.
 * Nothing else the homeserver sent is passed on.
 */
export function buildWebPushPayload(n: Notification, d: Device): string | null {
  // The homeserver also notifies when only a count changes; a service worker must show
  // a notification for every push, so a pusher can opt out of those.
  if (n.event_id === undefined && d.data.events_only === true) return null;
  const defaults = d.data.default_payload;
  const payload: Record<string, unknown> =
    typeof defaults === 'object' &&
    defaults !== null &&
    !Array.isArray(defaults)
      ? { ...defaults }
      : {};
  if (n.room_id !== undefined) payload.room_id = n.room_id;
  if (n.event_id !== undefined) payload.event_id = n.event_id;
  if (n.counts?.unread !== undefined) payload.unread = n.counts.unread;
  return JSON.stringify(payload);
}

/** workerd's types name the peer key `$public`; the runtime reads the standard `public`. */
export function ecdhWith(peer: CryptoKey): SubtleCryptoDeriveKeyAlgorithm {
  return {
    name: 'ECDH',
    public: peer,
  } as unknown as SubtleCryptoDeriveKeyAlgorithm;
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

/** The subscription's public key is 65 bytes that are no point on the curve. */
export class InvalidSubscriptionKey extends Error {}

/**
 * `plaintext` as one `aes128gcm` record for the subscription (RFC 8291). `salt` and
 * `sender` are fresh for every message; tests pass the RFC's own.
 */
export async function encryptWebPush(
  plaintext: Uint8Array,
  receiver: { p256dh: Uint8Array<ArrayBuffer>; auth: Uint8Array<ArrayBuffer> },
  salt: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(16)),
  sender?: CryptoKeyPair,
): Promise<Uint8Array<ArrayBuffer>> {
  let receiverKey: CryptoKey;
  try {
    receiverKey = await crypto.subtle.importKey(
      'raw',
      receiver.p256dh,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      [],
    );
  } catch {
    throw new InvalidSubscriptionKey();
  }
  const keys =
    sender ??
    ((await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    )) as CryptoKeyPair);
  const senderPublic = new Uint8Array(
    (await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer,
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(ecdhWith(receiverKey), keys.privateKey, 256),
  );

  const keyInfo = concat(
    encoder.encode('WebPush: info\0'),
    receiver.p256dh,
    senderPublic,
  );
  const ikm = await hkdf(receiver.auth, shared, keyInfo, 32);
  const contentKey = await hkdf(
    salt,
    ikm,
    encoder.encode('Content-Encoding: aes128gcm\0'),
    16,
  );
  const nonce = await hkdf(
    salt,
    ikm,
    encoder.encode('Content-Encoding: nonce\0'),
    12,
  );

  const aesKey = await crypto.subtle.importKey(
    'raw',
    contentKey,
    'AES-GCM',
    false,
    ['encrypt'],
  );
  // 0x02 ends the last (here the only) record.
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce },
      aesKey,
      concat(plaintext, Uint8Array.of(2)),
    ),
  );

  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, RECORD_SIZE);
  return concat(
    salt,
    recordSize,
    Uint8Array.of(senderPublic.length),
    senderPublic,
    ciphertext,
  );
}

/** The `Authorization` header that identifies this gateway to a push service (RFC 8292). */
export async function vapidAuthorization(
  vapid: Vapid,
  audience: string,
  now: () => number = Date.now,
): Promise<string> {
  const key = await importJWK(vapid.privateKey, 'ES256');
  const issuedAt = Math.floor(now() / 1000);
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', typ: 'JWT' })
    .setAudience(audience)
    .setSubject(vapid.subject)
    .setExpirationTime(issuedAt + JWT_LIFETIME_S)
    .sign(key);
  return `vapid t=${token}, k=${vapid.publicKey}`;
}

/**
 * Only a subscription the push service says is gone is `rejected` (the homeserver deletes
 * the pusher). A refusal that can stem from this gateway, such as 403 for a VAPID key the
 * subscription was not made with, is `failed`: rejecting would wipe every web pusher.
 */
export function classifyWebPushResponse(status: number): SendResult {
  if (status >= 200 && status < 300) return { outcome: 'ok', status };
  if (status === 404 || status === 410) return { outcome: 'rejected', status };
  if (status === 429 || status >= 500) return { outcome: 'retry', status };
  return { outcome: 'failed', status };
}

/**
 * Sends the notification to one web pusher. Null means there was nothing to send. Never
 * throws; every other path returns a SendResult.
 */
export async function sendWebPush(
  n: Notification,
  d: Device,
  vapid: Vapid | undefined,
): Promise<SendResult | null> {
  const payload = buildWebPushPayload(n, d);
  if (payload === null) return null;

  const plaintext = encoder.encode(payload);
  // Kept, not rejected: the next event may fit, and the host may be one this list lacks.
  if (plaintext.length > MAX_PAYLOAD_BYTES) {
    return { outcome: 'failed', code: 'PAYLOAD_TOO_LARGE' };
  }
  const url = pushServiceUrl(d.data.endpoint);
  if (url === null) {
    return { outcome: 'failed', code: 'UNKNOWN_PUSH_SERVICE' };
  }
  // Keys that can never be delivered to are of no use to the homeserver.
  const p256dh = fromBase64Url(d.pushkey);
  const auth = fromBase64Url(d.data.auth);
  if (p256dh?.length !== PUBLIC_KEY_BYTES || auth?.length !== AUTH_BYTES) {
    return { outcome: 'rejected', code: 'INVALID_SUBSCRIPTION' };
  }
  if (vapid === undefined) {
    return { outcome: 'failed', code: 'VAPID_NOT_CONFIGURED' };
  }

  // A fault of the gateway's own key or runtime must not cost anyone their pusher, nor
  // make the homeserver send the whole notification again.
  let body: Uint8Array<ArrayBuffer>;
  let authorization: string;
  try {
    body = await encryptWebPush(plaintext, { p256dh, auth });
    authorization = await vapidAuthorization(vapid, url.origin);
  } catch (err) {
    return err instanceof InvalidSubscriptionKey
      ? { outcome: 'rejected', code: 'INVALID_SUBSCRIPTION' }
      : { outcome: 'failed', code: 'SIGNING_FAILED' };
  }

  try {
    const response = await fetch(url, {
      method: 'POST',
      // A redirect could lead anywhere; it is answered as a failure instead.
      redirect: 'manual',
      headers: {
        authorization,
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(TTL_SECONDS),
        urgency: n.prio === 'low' ? 'normal' : 'high',
      },
      body,
    });
    return classifyWebPushResponse(response.status);
  } catch {
    return { outcome: 'retry' };
  }
}
