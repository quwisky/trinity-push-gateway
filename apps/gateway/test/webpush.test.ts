import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, type Vapid } from '../src/config';
import type { Device, Notification } from '../src/notify/parse';
import {
  buildWebPushPayload,
  classifyWebPushResponse,
  encryptWebPush,
  fromBase64Url,
  MAX_PAYLOAD_BYTES,
  pushServiceUrl,
  sendWebPush,
  toBase64Url,
  vapidAuthorization,
} from '../src/providers/webpush';
import { makeSubscription, makeVapidKey } from './helpers/keys';

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc';

const bytes = (text: string) => fromBase64Url(text) as Uint8Array<ArrayBuffer>;

async function makeVapid(): Promise<Vapid> {
  const vapid = parseConfig({
    APPS: { 'x.web': { kind: 'webpush' } },
    FCM_SERVICE_ACCOUNT: JSON.stringify({
      project_id: 'p',
      client_email: 'e',
      private_key: '-----BEGIN PRIVATE KEY-----\n',
    }),
    VAPID_PRIVATE_KEY: JSON.stringify(await makeVapidKey()),
    VAPID_SUBJECT: 'mailto:ops@example.org',
  }).vapid;
  if (!vapid) throw new Error('no vapid');
  return vapid;
}

const notification: Notification = {
  event_id: '$e',
  room_id: '!r:x',
  prio: 'high',
  counts: { unread: 2 },
  devices: [],
};

function device(data: Record<string, unknown>, pushkey: string): Device {
  return { app_id: 'x.web', pushkey, data };
}

afterEach(() => vi.restoreAllMocks());

describe('pushServiceUrl', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
    'https://web.push.apple.com/abc',
  ])('accepts %s', (endpoint) => {
    expect(pushServiceUrl(endpoint)?.href).toBe(endpoint);
  });

  it.each([
    ['plain http', 'http://fcm.googleapis.com/fcm/send/abc'],
    ['userinfo', 'https://fcm.googleapis.com@evil.example/abc'],
    ['a credential', 'https://user:pw@fcm.googleapis.com/abc'],
    ['a longer first label', 'https://evilfcm.googleapis.com/abc'],
    ['another Google host', 'https://www.googleapis.com/abc'],
    ['a suffix after it', 'https://fcm.googleapis.com.evil.example/abc'],
    ['a suffix without its dot', 'https://evilpush.apple.com/abc'],
    ['the bare suffix', 'https://push.apple.com/abc'],
    ['an IP literal', 'https://127.0.0.1/abc'],
    ['an IPv6 literal', 'https://[::1]/abc'],
    ['another port', 'https://fcm.googleapis.com:8443/abc'],
    ['a trailing dot', 'https://fcm.googleapis.com./abc'],
    ['an empty label', 'https://a..push.apple.com/abc'],
    ['only the suffix behind a dot', 'https://.push.apple.com/abc'],
    [
      'an encoded dot before another host',
      'https://fcm.googleapis.com%2eevil.example/abc',
    ],
    ['another scheme', 'file:///etc/passwd'],
    ['no URL', 'fcm.googleapis.com/abc'],
    ['no string', { href: ENDPOINT }],
    ['nothing', undefined],
  ])('refuses %s', (_name, endpoint) => {
    expect(pushServiceUrl(endpoint)).toBeNull();
  });
});

describe('pushServiceUrl, on what the parser normalises', () => {
  it.each([
    ['https://FCM.GoogleApis.com/abc', 'https://fcm.googleapis.com/abc'],
    ['https://fcm.googleapis.com:443/abc', 'https://fcm.googleapis.com/abc'],
    ['https:\\\\fcm.googleapis.com\\abc', 'https://fcm.googleapis.com/abc'],
  ])('reads %s as %s', (endpoint, href) => {
    expect(pushServiceUrl(endpoint)?.href).toBe(href);
  });
});

describe('buildWebPushPayload', () => {
  it('sends the default payload, then the IDs and the unread count', () => {
    const payload = buildWebPushPayload(
      notification,
      device({ default_payload: { trinity_user_id: '@u:x' } }, 'pk'),
    );
    expect(JSON.parse(payload ?? '')).toEqual({
      trinity_user_id: '@u:x',
      room_id: '!r:x',
      event_id: '$e',
      unread: 2,
    });
  });

  it('lets the notification overwrite a default of the same name', () => {
    const payload = buildWebPushPayload(
      notification,
      device({ default_payload: { room_id: '!other:x', unread: 99 } }, 'pk'),
    );
    expect(JSON.parse(payload ?? '')).toMatchObject({
      room_id: '!r:x',
      unread: 2,
    });
  });

  it('passes on nothing else the homeserver sent', () => {
    const chatty = {
      ...notification,
      sender: '@a:x',
      sender_display_name: 'A',
      room_name: 'Secret plans',
      content: { body: 'the text' },
      type: 'm.room.message',
    } as Notification;
    const payload = buildWebPushPayload(chatty, device({}, 'pk'));
    expect(Object.keys(JSON.parse(payload ?? '')).sort()).toEqual([
      'event_id',
      'room_id',
      'unread',
    ]);
  });

  it.each([[['a']], ['text'], [null], [7]])(
    'ignores a default payload that is no object: %j',
    (defaults) => {
      const payload = buildWebPushPayload(
        { devices: [], event_id: '$e' },
        device({ default_payload: defaults }, 'pk'),
      );
      expect(JSON.parse(payload ?? '')).toEqual({ event_id: '$e' });
    },
  );

  it('sends nothing for a count change to a pusher that wants events only', () => {
    const counts: Notification = { devices: [], counts: { unread: 3 } };
    expect(
      buildWebPushPayload(counts, device({ events_only: true }, 'pk')),
    ).toBeNull();
    expect(
      JSON.parse(buildWebPushPayload(counts, device({}, 'pk')) ?? ''),
    ).toEqual({ unread: 3 });
  });
});

describe('encryptWebPush', () => {
  // RFC 8291, Appendix A.
  const vector = {
    plaintext: 'When I grow up, I want to be a watermelon',
    senderPublic:
      'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
    senderPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    p256dh:
      'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    salt: 'DGv6ra1nlYgDCS1FRnbzlw',
    body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  };

  it('produces the message of the RFC for the keys and salt of the RFC', async () => {
    const point = bytes(vector.senderPublic);
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: toBase64Url(point.slice(1, 33)),
      y: toBase64Url(point.slice(33)),
    };
    const ecdh = { name: 'ECDH', namedCurve: 'P-256' };
    const sender: CryptoKeyPair = {
      publicKey: await crypto.subtle.importKey('jwk', jwk, ecdh, true, []),
      privateKey: await crypto.subtle.importKey(
        'jwk',
        { ...jwk, d: vector.senderPrivate },
        ecdh,
        false,
        ['deriveBits'],
      ),
    };

    const body = await encryptWebPush(
      new TextEncoder().encode(vector.plaintext),
      { p256dh: bytes(vector.p256dh), auth: bytes(vector.auth) },
      bytes(vector.salt),
      sender,
    );

    expect(toBase64Url(body)).toBe(vector.body);
  });

  it('can be read by the subscription it was made for, and differs every time', async () => {
    const subscription = await makeSubscription();
    const plaintext = new TextEncoder().encode('{"event_id":"$e"}');

    const first = await encryptWebPush(plaintext, subscription);
    const second = await encryptWebPush(plaintext, subscription);

    expect(await subscription.decrypt(first)).toBe('{"event_id":"$e"}');
    expect(toBase64Url(first)).not.toBe(toBase64Url(second));
  });
});

describe('vapidAuthorization', () => {
  it('signs a token for the push service with the configured key', async () => {
    const vapid = await makeVapid();
    const now = Date.UTC(2026, 0, 1);

    const header = await vapidAuthorization(
      vapid,
      'https://fcm.googleapis.com',
      () => now,
    );

    const [, token, key] = /^vapid t=(\S+), k=(\S+)$/.exec(header) ?? [];
    expect(key).toBe(vapid.publicKey);
    expect(bytes(vapid.publicKey)).toHaveLength(65);
    expect(decodeProtectedHeader(token ?? '')).toEqual({
      alg: 'ES256',
      typ: 'JWT',
    });
    expect(decodeJwt(token ?? '')).toEqual({
      aud: 'https://fcm.googleapis.com',
      sub: 'mailto:ops@example.org',
      exp: now / 1000 + 12 * 3600,
    });
    const { x, y } = vapid.privateKey;
    const publicKey = await importJWK(
      { kty: 'EC', crv: 'P-256', x, y },
      'ES256',
    );
    await expect(
      jwtVerify(token ?? '', publicKey, { currentDate: new Date(now) }),
    ).resolves.toBeDefined();
  });
});

describe('classifyWebPushResponse', () => {
  it.each([
    [201, 'ok'],
    [200, 'ok'],
    [202, 'ok'],
    [404, 'rejected'],
    [410, 'rejected'],
    [429, 'retry'],
    [500, 'retry'],
    [503, 'retry'],
    [301, 'failed'],
    [400, 'failed'],
    [401, 'failed'],
    [403, 'failed'],
    [413, 'failed'],
  ])('reads %i as %s', (status, outcome) => {
    expect(classifyWebPushResponse(status)).toEqual({ outcome, status });
  });
});

describe('sendWebPush', () => {
  async function setup(status = 201) {
    const subscription = await makeSubscription();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status }));
    const data = {
      endpoint: ENDPOINT,
      auth: toBase64Url(subscription.auth),
      events_only: true,
      default_payload: { trinity_user_id: '@u:x' },
    };
    return {
      subscription,
      fetchSpy,
      data,
      pushkey: toBase64Url(subscription.p256dh),
      vapid: await makeVapid(),
    };
  }

  it('posts one encrypted, signed message to the endpoint', async () => {
    const { subscription, fetchSpy, data, pushkey, vapid } = await setup();

    const result = await sendWebPush(
      notification,
      device(data, pushkey),
      vapid,
    );

    expect(result).toEqual({ outcome: 'ok', status: 201 });
    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(String(url)).toBe(ENDPOINT);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    const headers = init?.headers as Record<string, string>;
    expect(headers).toMatchObject({
      'content-encoding': 'aes128gcm',
      ttl: '86400',
      urgency: 'high',
    });
    expect(headers.authorization).toMatch(/^vapid t=\S+, k=\S+$/);
    const sent = await subscription.decrypt(init?.body as Uint8Array);
    expect(JSON.parse(sent)).toEqual({
      trinity_user_id: '@u:x',
      room_id: '!r:x',
      event_id: '$e',
      unread: 2,
    });
  });

  it('asks for normal urgency when the homeserver says low priority', async () => {
    const { fetchSpy, data, pushkey, vapid } = await setup();
    await sendWebPush(
      { ...notification, prio: 'low' },
      device(data, pushkey),
      vapid,
    );
    const headers = fetchSpy.mock.calls[0]?.[1]?.headers;
    expect(headers).toMatchObject({ urgency: 'normal' });
  });

  it('sends nothing when only a count changed', async () => {
    const { fetchSpy, data, pushkey, vapid } = await setup();
    const result = await sendWebPush(
      { devices: [], counts: { unread: 1 } },
      device(data, pushkey),
      vapid,
    );
    expect(result).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects a subscription the push service no longer knows', async () => {
    const { data, pushkey, vapid } = await setup(410);
    expect(
      await sendWebPush(notification, device(data, pushkey), vapid),
    ).toEqual({ outcome: 'rejected', status: 410 });
  });

  it('does not follow a redirect', async () => {
    const { fetchSpy, data, pushkey, vapid } = await setup(307);
    expect(
      await sendWebPush(notification, device(data, pushkey), vapid),
    ).toEqual({ outcome: 'failed', status: 307 });
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('asks for a retry when the push service cannot be reached', async () => {
    const { fetchSpy, data, pushkey, vapid } = await setup();
    fetchSpy.mockRejectedValue(new Error('network'));
    expect(
      await sendWebPush(notification, device(data, pushkey), vapid),
    ).toEqual({ outcome: 'retry' });
  });

  const offCurve = toBase64Url(Uint8Array.of(4, ...new Array(64).fill(1)));

  it.each([
    ['a short auth secret', { auth: 'c2hvcnQ' }, null],
    ['an auth secret that is no base64url', { auth: '!!!!' }, null],
    ['no auth secret', { auth: undefined }, null],
    ['a short pushkey', {}, 'BCVxsr7N'],
    ['a pushkey that is no base64url', {}, 'not base64 at all'],
    ['a pushkey of zeros', {}, 'A'.repeat(87)],
    ['a pushkey that is no point on the curve', {}, offCurve],
  ])('rejects %s without calling anything', async (_name, change, key) => {
    const { fetchSpy, data, pushkey, vapid } = await setup();
    const result = await sendWebPush(
      notification,
      device({ ...data, ...change }, key ?? pushkey),
      vapid,
    );
    expect(result).toEqual({
      outcome: 'rejected',
      code: 'INVALID_SUBSCRIPTION',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    [
      'an endpoint elsewhere',
      { endpoint: 'https://evil.example/hook' },
      'UNKNOWN_PUSH_SERVICE',
    ],
    ['no endpoint', { endpoint: undefined }, 'UNKNOWN_PUSH_SERVICE'],
    [
      'a default payload that fills the message',
      { default_payload: { pad: 'x'.repeat(MAX_PAYLOAD_BYTES) } },
      'PAYLOAD_TOO_LARGE',
    ],
  ])(
    'keeps the pusher of %s, and calls nothing',
    async (_name, change, code) => {
      const { fetchSpy, data, pushkey, vapid } = await setup();
      const result = await sendWebPush(
        notification,
        device({ ...data, ...change }, pushkey),
        vapid,
      );
      expect(result).toEqual({ outcome: 'failed', code });
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it('fails without a retry when its own key cannot sign', async () => {
    const { fetchSpy, data, pushkey, vapid } = await setup();
    const other = await makeVapidKey();
    const broken = {
      ...vapid,
      privateKey: { ...vapid.privateKey, d: other.d },
    };

    expect(
      await sendWebPush(notification, device(data, pushkey), broken),
    ).toEqual({ outcome: 'failed', code: 'SIGNING_FAILED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails, and keeps the pusher, while the gateway has no VAPID key', async () => {
    const { fetchSpy, data, pushkey } = await setup();
    expect(
      await sendWebPush(notification, device(data, pushkey), undefined),
    ).toEqual({ outcome: 'failed', code: 'VAPID_NOT_CONFIGURED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
