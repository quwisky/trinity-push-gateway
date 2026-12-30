import { createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOKEN_URL } from '../src/auth/google';
import app, { NOTIFY_PATH } from '../src/index';
import { MAX_BODY_BYTES } from '../src/notify/parse';
import { fcmSendUrl } from '../src/providers/fcm';
import { toBase64Url } from '../src/providers/webpush';
import { makeSubscription, makeVapidKey } from './helpers/keys';

const FCM_URL = fcmSendUrl('trinity-test');
const ACCESS_TOKEN = 'ya29.test-access-token';
const APP_ID = 'dev.trinityproject.trinity.android';
const TOO_LARGE_MESSAGE = 'Request body too large';

function fcmError(status: number, errorCode: string): Response {
  return Response.json(
    {
      error: {
        code: status,
        message: 'm',
        status: 'X',
        details: [
          {
            '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
            errorCode,
          },
        ],
      },
    },
    { status },
  );
}

const ok = () => Response.json({ name: 'projects/trinity-test/messages/1' });

type FcmHandler = (init: RequestInit | undefined) => Response;
let fcm: FcmHandler;
let fetchSpy: ReturnType<typeof vi.spyOn<typeof globalThis, 'fetch'>>;

beforeEach(() => {
  // Keep delivery log lines out of the test output.
  vi.spyOn(console, 'log').mockImplementation(() => {});
  fcm = ok;
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === TOKEN_URL) {
      return Promise.resolve(
        Response.json({ access_token: ACCESS_TOKEN, expires_in: 3600 }),
      );
    }
    if (url === FCM_URL) return Promise.resolve(fcm(init));
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  });
});

afterEach(() => vi.restoreAllMocks());

const fcmCalls = () => fetchSpy.mock.calls.filter(([url]) => url === FCM_URL);
const sentBody = (call: number): { message: Record<string, unknown> } =>
  JSON.parse(String(fcmCalls()[call]?.[1]?.body));

function device(pushkey: string, extra: Record<string, unknown> = {}) {
  return {
    app_id: APP_ID,
    pushkey,
    data: { trinity_user_id: '@u:x' },
    ...extra,
  };
}

function body(
  devices: unknown[] = [device('pk1')],
  notification: Record<string, unknown> = {
    event_id: '$e',
    room_id: '!r:x',
    prio: 'high',
    counts: { unread: 2 },
  },
): string {
  return JSON.stringify({ notification: { ...notification, devices } });
}

function post(payload: string, bindings: object = env): Promise<Response> {
  return Promise.resolve(
    app.fetch(
      new Request('http://gw' + NOTIFY_PATH, { method: 'POST', body: payload }),
      bindings as Env,
      createExecutionContext(),
    ),
  );
}

function postStream(stream: ReadableStream<Uint8Array>): Promise<Response> {
  const req = new Request('http://gw' + NOTIFY_PATH, {
    method: 'POST',
    body: stream,
    duplex: 'half',
  } as RequestInit);
  // A stream body is sent chunked: there is no length to trust up front.
  expect(req.headers.get('content-length')).toBeNull();
  return Promise.resolve(app.fetch(req, env, createExecutionContext()));
}

function chunked(
  text: string,
  chunkSize: number,
  hooks: { pulled?: () => void; cancelled?: () => void } = {},
): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      hooks.pulled?.();
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
    cancel() {
      hooks.cancelled?.();
    },
  });
}

describe('POST notify', () => {
  it('delivers', async () => {
    const res = await post(body());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: [] });
    const { message } = sentBody(0);
    expect(message.token).toBe('pk1');
    expect(message.data).toMatchObject({ trinity_user_id: '@u:x' });
  });

  it('rejects a dead token', async () => {
    fcm = () => fcmError(404, 'UNREGISTERED');
    const res = await post(body([device('pk-dead')]));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: ['pk-dead'] });
  });

  it('rejects an unknown app id without calling FCM', async () => {
    const res = await post(
      body([device('pk-unknown', { app_id: 'other.app' })]),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: ['pk-unknown'] });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('caps the logged app id for an unknown app', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const long = 'a'.repeat(5000);
    const res = await post(body([device('pk-long-app', { app_id: long })]));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: ['pk-long-app'] });

    const lines = logSpy.mock.calls.map(([line]) => String(line));
    expect(lines.join('\n')).not.toContain('a'.repeat(129));
    const [delivery] = lines
      .map((line) => JSON.parse(line))
      .filter((l) => l.event === 'delivery');
    expect(delivery).toMatchObject({ outcome: 'unknown_app' });
    expect(delivery.appId).toBe('a'.repeat(128) + '\u2026');
    expect(delivery.appId).toHaveLength(129);
  });

  it('logs a short unknown app id unchanged', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const appId = 'org.example.unknown1';
    expect(appId).toHaveLength(20);
    await post(body([device('pk-short-app', { app_id: appId })]));

    const deliveries = logSpy.mock.calls
      .map(([line]) => JSON.parse(String(line)))
      .filter((l) => l.event === 'delivery');
    expect(deliveries).toEqual([
      { event: 'delivery', appId, outcome: 'unknown_app' },
    ]);
  });

  it('answers 502 on an upstream failure', async () => {
    fcm = () => fcmError(503, 'UNAVAILABLE');
    const res = await post(body([device('pk-503')]));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ errcode: 'M_UNKNOWN' });
  });

  it('lets a retry win over a success', async () => {
    fcm = (init) =>
      String(init?.body).includes('"pk-retry"')
        ? fcmError(503, 'UNAVAILABLE')
        : ok();
    const res = await post(body([device('pk-fine'), device('pk-retry')]));
    expect(res.status).toBe(502);
  });

  it('does not reject on a permanent failure', async () => {
    fcm = () => fcmError(400, 'INVALID_ARGUMENT');
    const res = await post(body([device('pk-400')]));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: [] });
  });

  it('dedupes rejected pushkeys', async () => {
    fcm = () => fcmError(404, 'UNREGISTERED');
    const res = await post(body([device('pk-dup'), device('pk-dup')]));
    expect(await res.json()).toEqual({ rejected: ['pk-dup'] });
  });

  it('accepts a request with no devices', async () => {
    const res = await post(body([]));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('skips an event-less notification without unread', async () => {
    const res = await post(body([device('pk-skip')], { room_id: '!r:x' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: [] });
    expect(fcmCalls()).toHaveLength(0);
  });

  it('skips a throttled device', async () => {
    const throttled = {
      ...env,
      PUSHKEY_LIMITER: { limit: async () => ({ success: false }) },
    };
    const res = await post(body([device('pk-throttled')]), throttled);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: [] });
    expect(fcmCalls()).toHaveLength(0);
  });

  it('answers 400 M_BAD_JSON for invalid JSON', async () => {
    const res = await post('{nope');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ errcode: 'M_BAD_JSON' });
  });

  it('answers 400 for more than 10 devices', async () => {
    const devices = Array.from({ length: 11 }, (_, i) => device(`pk-many${i}`));
    const res = await post(body(devices));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ errcode: 'M_BAD_JSON' });
  });

  it('answers 413 M_TOO_LARGE for an oversized body', async () => {
    const res = await post('x'.repeat(MAX_BODY_BYTES + 1));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      errcode: 'M_TOO_LARGE',
      error: TOO_LARGE_MESSAGE,
    });
  });

  it('answers 413 M_TOO_LARGE for an oversized streamed body, cancelling early', async () => {
    const chunkSize = 1024;
    const totalChunks = 1000;
    let pulled = 0;
    let cancelled = false;
    const res = await postStream(
      chunked('x'.repeat(chunkSize * totalChunks), chunkSize, {
        pulled: () => pulled++,
        cancelled: () => (cancelled = true),
      }),
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      errcode: 'M_TOO_LARGE',
      error: TOO_LARGE_MESSAGE,
    });
    expect(cancelled).toBe(true);
    // The limit is 64 chunks; allow a little read-ahead, but not the whole body.
    expect(pulled).toBeLessThan(totalChunks / 2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('answers 413, not 500, when cancelling an oversized streamed body fails', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(MAX_BODY_BYTES + 1));
      },
      cancel() {
        return Promise.reject(new Error('cancel failed'));
      },
    });
    const res = await postStream(stream);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      errcode: 'M_TOO_LARGE',
      error: TOO_LARGE_MESSAGE,
    });
  });

  it('answers 413 for a streamed body one byte over the limit', async () => {
    const res = await postStream(
      chunked('x'.repeat(MAX_BODY_BYTES + 1), MAX_BODY_BYTES),
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: TOO_LARGE_MESSAGE });
  });

  it('delivers a streamed body of exactly the limit', async () => {
    // Pins the MAX_BODY_BYTES wiring: no content-length, so only the reader
    // enforces the limit.
    const filler = (n: number) => 'x'.repeat(n);
    const base = body([device('pk-exact')], {
      event_id: '$e',
      room_id: '!r:x',
      counts: { unread: 2 },
      pad: '',
    });
    const payload = base.replace(
      '"pad":""',
      `"pad":"${filler(MAX_BODY_BYTES - base.length)}"`,
    );
    expect(new TextEncoder().encode(payload).length).toBe(MAX_BODY_BYTES);

    const res = await postStream(chunked(payload, 1000));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: [] });
    expect(sentBody(0).message.token).toBe('pk-exact');
  });

  it('delivers a streamed body under the limit, with multibyte text split across chunks', async () => {
    const payload = body([device('pk-stream')], {
      event_id: '$e',
      room_id: '!r:x',
      prio: 'high',
      counts: { unread: 2 },
      content: { body: 'héllo wörld ✓ 🎉' },
    });
    const res = await postStream(chunked(payload, 7));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: [] });
    expect(sentBody(0).message.token).toBe('pk-stream');
  });

  it('answers 400 for a request without a body', async () => {
    const res = await Promise.resolve(
      app.fetch(
        new Request('http://gw' + NOTIFY_PATH, { method: 'POST' }),
        env,
        createExecutionContext(),
      ),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ errcode: 'M_BAD_JSON' });
  });

  it('answers 500 M_UNKNOWN for a broken config without calling out', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await post(body([device('pk-cfg')]), {
      ...env,
      FCM_SERVICE_ACCOUNT: 'nope',
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ errcode: 'M_UNKNOWN' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  });

  it('logs no identifiers', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const spies = [
      logSpy,
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
    ];
    await post(body([device('pk1')]));
    fcm = () => fcmError(404, 'UNREGISTERED');
    await post(body([device('pk-log-dead')]));

    const logged = spies
      .flatMap((spy) => spy.mock.calls)
      .map((args) => args.map((a) => JSON.stringify(a)).join(' '))
      .join('\n');
    for (const secret of [
      'pk-log',
      'pk1',
      '@u:x',
      '!r:x',
      '$e',
      ACCESS_TOKEN,
    ]) {
      expect(logged).not.toContain(secret);
    }
    const deliveries = logSpy.mock.calls
      .map(([line]) => JSON.parse(String(line)))
      .filter((l) => l.event === 'delivery');
    expect(deliveries).toContainEqual(
      expect.objectContaining({ appId: APP_ID, outcome: 'ok' }),
    );
  });
});

describe('POST notify for a web pusher', () => {
  const WEB_APP_ID = 'dev.trinityproject.trinity.web';
  const ENDPOINT = 'https://updates.push.services.mozilla.com/wpush/v2/abc';

  async function webDevice() {
    const subscription = await makeSubscription();
    return {
      subscription,
      device: {
        app_id: WEB_APP_ID,
        pushkey: toBase64Url(subscription.p256dh),
        data: {
          endpoint: ENDPOINT,
          auth: toBase64Url(subscription.auth),
          events_only: true,
          default_payload: { trinity_user_id: '@u:x' },
        },
      },
    };
  }

  function answerPushService(status: number) {
    const fallback = fetchSpy.getMockImplementation();
    fetchSpy.mockImplementation((input, init) =>
      String(input) === ENDPOINT
        ? Promise.resolve(new Response(null, { status }))
        : (fallback?.(input, init) ?? Promise.reject(new Error('no fallback'))),
    );
  }

  const webCalls = () =>
    fetchSpy.mock.calls.filter(([url]) => String(url) === ENDPOINT);

  async function withVapid(): Promise<object> {
    return { ...env, VAPID_PRIVATE_KEY: JSON.stringify(await makeVapidKey()) };
  }

  it('delivers to a phone and a browser in one request', async () => {
    const { subscription, device: web } = await webDevice();
    answerPushService(201);

    const res = await post(body([device('pk1'), web]), await withVapid());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: [] });
    expect(fcmCalls()).toHaveLength(1);
    expect(webCalls()).toHaveLength(1);
    const sent = webCalls()[0]?.[1]?.body as Uint8Array;
    expect(JSON.parse(await subscription.decrypt(sent))).toEqual({
      trinity_user_id: '@u:x',
      room_id: '!r:x',
      event_id: '$e',
      unread: 2,
    });
  });

  it('rejects a subscription that is gone, and only that', async () => {
    const { device: web } = await webDevice();
    answerPushService(410);

    const res = await post(body([device('pk1'), web]), await withVapid());

    expect(await res.json()).toEqual({ rejected: [web.pushkey] });
  });

  it('asks the homeserver to retry when the push service is overloaded', async () => {
    const { device: web } = await webDevice();
    answerPushService(503);

    const res = await post(body([web]), await withVapid());

    expect(res.status).toBe(502);
  });

  it('sends nothing for a count change', async () => {
    const { device: web } = await webDevice();

    const res = await post(
      body([web], { counts: { unread: 0 } }),
      await withVapid(),
    );

    expect(await res.json()).toEqual({ rejected: [] });
    expect(webCalls()).toHaveLength(0);
  });

  it('keeps the pusher and still serves phones while it has no VAPID key', async () => {
    const { device: web } = await webDevice();

    const res = await post(body([device('pk1'), web]));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: [] });
    expect(fcmCalls()).toHaveLength(1);
    expect(webCalls()).toHaveLength(0);
  });

  it('never calls an endpoint outside the push services', async () => {
    const { device: web } = await webDevice();
    web.data.endpoint = 'https://internal.example/admin';

    const res = await post(body([web]), await withVapid());

    expect(await res.json()).toEqual({ rejected: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still serves phones when its VAPID setting is broken', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { device: web } = await webDevice();

    const res = await post(body([device('pk1'), web]), {
      ...env,
      VAPID_PRIVATE_KEY: '{"kty":"EC"}',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rejected: [] });
    expect(fcmCalls()).toHaveLength(1);
    expect(webCalls()).toHaveLength(0);
    expect(String(errors.mock.calls[0]?.[0])).toContain('VAPID_PRIVATE_KEY');
  });

  it('logs nothing that identifies the subscription or the user', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { device: web } = await webDevice();
    answerPushService(201);

    await post(body([web]), await withVapid());

    const lines = log.mock.calls.map(([line]) => String(line)).join('\n');
    expect(lines).toContain('"outcome":"ok"');
    for (const secret of [
      web.pushkey,
      web.data.auth,
      'push.services.mozilla.com',
      '@u:x',
      '!r:x',
      '$e',
    ]) {
      expect(lines).not.toContain(secret);
    }
  });
});
