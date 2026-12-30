# Trinity push gateway

A [Matrix push gateway](https://spec.matrix.org/v1.16/push-gateway-api/) for the
[Trinity Matrix client](https://github.com/quwisky/trinity-matrix-client), running as a
Cloudflare Worker on the free tier. It delivers to Android and iOS through FCM HTTP v1;
FCM relays iOS pushes to APNs. It delivers to the installed web app through
[Web Push](https://www.rfc-editor.org/rfc/rfc8030), straight to the browser's push
service. The gateway only ever sees event and room IDs, never message content.

## Point Trinity at it

In Trinity, open Settings → Notifications → Push gateway and enter the full notify URL of
the official instance:

```
https://push.trinityproject.dev/_matrix/push/v1/notify
```

For a custom build, set `environment.push.gatewayUrl` to the same URL instead. Trinity's
pusher app IDs, `dev.trinityproject.trinity.android`, `dev.trinityproject.trinity.ios`
and `dev.trinityproject.trinity.web` (the client's base app ID plus the platform), are
allowlisted in
`apps/gateway/wrangler.jsonc`. A build that registers under another base app ID needs its
own entries in `APPS`.

## Deploy your own

You need a Cloudflare account, Node 24 and pnpm 12 (`pnpm install` first). Before the KV, secret and deploy steps, log in with `pnpm exec wrangler login`, or set the `CLOUDFLARE_API_TOKEN` environment variable.

1. **Firebase.** Create a Firebase project and add your Android app and your iOS app to
   it. For iOS, upload an APNs authentication key (`.p8`) under Project settings → Cloud
   Messaging. One key covers both sandbox and production.
2. **Service account.** In Project settings → Service accounts, create a service account
   with the Firebase Cloud Messaging API Admin role and download its JSON key as
   `key.json`.
3. **KV namespace.** Create it and note the returned ID (or create it in the dashboard
   under Storage & databases → Workers KV):

   ```sh
   pnpm exec wrangler kv namespace create TOKENS
   ```

   Leave the placeholder ID in `apps/gateway/wrangler.jsonc` as it is; deploys substitute
   the real one from `KV_NAMESPACE_ID`.

4. **Hostname.** Pick the hostname the gateway will answer on, such as
   `push.example.org`. It must be in a zone on your Cloudflare account and must not
   already have a CNAME record. The gateway is deployed only on that Custom Domain, never
   on `*.workers.dev`.

5. **App IDs.** Edit the `APPS` var in `apps/gateway/wrangler.jsonc`. It maps each
   accepted pusher app ID to its provider, `{ "kind": "fcm" }` or
   `{ "kind": "webpush" }`:

   ```json
   "APPS": {
     "com.example.app.android": { "kind": "fcm" },
     "com.example.app.ios": { "kind": "fcm" },
     "com.example.app.web": { "kind": "webpush" }
   }
   ```

   Pushers for any other app ID are rejected without calling FCM.

6. **Secret.** Run this from `apps/gateway`:

   ```sh
   cd apps/gateway
   pnpm exec wrangler secret put FCM_SERVICE_ACCOUNT < ../../key.json
   cd ../..
   ```

   Delete `key.json` afterwards. The service account lives only in Cloudflare. If the Worker does not exist yet, `wrangler secret put` creates it.

7. **Deploy** with the namespace ID and hostname from steps 3 and 4:

   ```sh
   KV_NAMESPACE_ID=<namespace id> GATEWAY_DOMAIN=<hostname> pnpm exec nx run gateway:deploy
   ```

   The deploy script writes a temporary `wrangler.deploy.jsonc` with the real ID, deploys
   it with `--domain`, and deletes it again.

8. **Smoke test** with a real FCM token from a device:

   ```sh
   pnpm smoke --url https://<your-hostname> --app-id <app id> --pushkey <fcm token>
   ```

   It exits 1 if the gateway does not answer 200 or lists the pushkey as rejected. Add
   `--render device` to send `trinity_render: "device"`.

9. **Web Push** (optional). Without this step, or with a key or subject the gateway
   cannot use, web pushers are kept but nothing is sent to them and the log says why;
   Android and iOS are unaffected. Generate a VAPID key pair:

   ```sh
   node apps/gateway/scripts/vapid-keys.mjs
   ```

   It prints a public key and a private key and writes nothing to disk. Store the
   private key as a secret, pasting the printed JSON when asked:

   ```sh
   cd apps/gateway
   pnpm exec wrangler secret put VAPID_PRIVATE_KEY
   cd ../..
   ```

   Set `VAPID_SUBJECT` in `apps/gateway/wrangler.jsonc` to a `mailto:` or `https:` URL
   a push service can reach you on, then deploy again. Give the public key to the
   client build as `environment.push.vapidPublicKey`. Browsers tie a subscription to
   the key it was made with, so replacing the key pair ends every web subscription
   until the app subscribes again.

`GET /health` returns `200 ok` without contacting FCM.

If the deploy rejects `ratelimits` on the free plan, remove that block from
`apps/gateway/wrangler.jsonc` and add a WAF rate-limiting rule instead. The Worker runs
without the binding.

## Releases

Commits follow [Conventional Commits](https://www.conventionalcommits.org/), checked by
commitlint in the commit hook. PRs are squash-merged, so the PR title becomes the commit
on `main`; the PR title check runs the same commitlint config on it.
[release-please](https://github.com/googleapis/release-please) keeps a release PR open on
`main` with the version bump and `CHANGELOG.md`. Merging it tags `vX.Y.Z`, publishes the
GitHub release, and deploys the Worker in the same workflow run. The deploy job re-runs
lint, typecheck, tests and build on the release commit first, and afterwards checks that
`GET /health` on `https://$GATEWAY_DOMAIN` answers `ok`.

To enable this on a fork:

- Set the repository variables `KV_NAMESPACE_ID` and `GATEWAY_DOMAIN` (deploy steps 3
  and 4). Neither is secret. Edit `APPS` in `apps/gateway/wrangler.jsonc` if your app IDs
  differ (step 5).
- Create a GitHub App with contents and pull-requests write access, and install it on
  the repository. Its token is what makes CI run on release PRs.
- Set the repository variable `RELEASE_APP_CLIENT_ID`. Without it the release job is
  skipped, so forks that skip this setup stay green.
- Create a `release-app` environment, limited to `main`, holding the secret `RELEASE_APP_PRIVATE_KEY`.
- Create a `production` environment, limited to `main`, holding the secrets
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Only the deploy job uses it. Create
  the token from the "Edit Cloudflare Workers" template, trimmed to: Account → Workers
  Scripts: Edit and Account Settings: Read (your account only), and Zone → Zone: Read,
  Workers Routes: Edit and DNS: Edit (only the zone of your hostname).

Dependency updates come from self-hosted [Renovate](https://docs.renovatebot.com/): the
Renovate workflow runs daily (or by hand, with a dry-run option) using
`.github/renovate.json`. Patches and security fixes open PRs directly; minor and major
updates wait for approval on the Dependency Dashboard issue. To enable it:

- Install a Renovate GitHub App on the repository with contents, pull requests, issues
  and workflows write, and checks, commit statuses and Dependabot alerts read.
- Set the repository variable `RENOVATE_APP_CLIENT_ID` to the App's Client ID (the
  `Iv…` string, not the numeric App ID).
- Create a `renovate` environment, limited to `main`, holding the secret
  `RENOVATE_APP_PRIVATE_KEY`.
- Keep Issues enabled; the Dependency Dashboard lives there.

## Free-tier ceilings

- 100,000 requests/day. Beyond that Cloudflare fails requests and homeservers retry
  later.
- 10 ms CPU per request. RSA signing is native WebCrypto and happens about once an hour
  per isolate at most. Each web device costs one P-256 key agreement and one signature,
  also native.
- 50 subrequests per invocation. This bounds a request to 10 devices.
- KV: 1,000 writes/day and 100,000 reads/day. KV holds only the cached OAuth token.

Requests over 64 KB get 413, and requests with more than 10 devices get 400. Each
pushkey is limited to 60 notifications per 60 seconds; excess ones are dropped quietly.

## Client contract

The gateway expects the `event_id_only` format. Android pushkeys are FCM registration
tokens. **iOS pushkeys must be FCM tokens too**, not raw APNs device tokens: a raw APNs
token gets FCM `400 INVALID_ARGUMENT`, which is logged and dropped. To get FCM tokens
on iOS the app needs Firebase Messaging (it sets `Messaging.messaging().apnsToken` and
passes the FCM token on as the pushkey), `GoogleService-Info.plist`, and the Push
Notifications capability.

### Web pushers

A web pusher follows the shape of Sygnal's `webpush` pushkin:

| Pusher field           | Value                                                       |
| ---------------------- | ----------------------------------------------------------- |
| `app_id`               | An app ID mapped to `{ "kind": "webpush" }`                 |
| `pushkey`              | The subscription's `p256dh` key, base64url without padding  |
| `data.format`          | `event_id_only`                                             |
| `data.endpoint`        | The subscription's endpoint URL                             |
| `data.auth`            | The subscription's `auth` secret, base64url without padding |
| `data.events_only`     | `true` to get nothing when only an unread count changes     |
| `data.default_payload` | An object copied into every message, optional               |

Each notification becomes one message, encrypted for the subscription
([RFC 8291](https://www.rfc-editor.org/rfc/rfc8291)) and signed with the VAPID key
([RFC 8292](https://www.rfc-editor.org/rfc/rfc8292)). Its JSON holds the keys of
`default_payload`, then `room_id`, `event_id` and `unread`; where the homeserver sent
one of these it replaces a default of the same name. Nothing else is passed on.

The endpoint is a URL the client chose, so only the push services of Chromium browsers
(`fcm.googleapis.com`), Firefox (`*.push.services.mozilla.com`), Edge
(`*.notify.windows.com`) and Safari (`*.push.apple.com`) are called, over HTTPS on the
default port, without following redirects.

A pusher is rejected, so the homeserver deletes it, when its keys are malformed or the
push service answers 404 or 410. Everything else that is not a success is logged with a
code and the pusher is kept: an endpoint on another host (`UNKNOWN_PUSH_SERVICE`), a
message over 3072 bytes (`PAYLOAD_TOO_LARGE`), a missing or unusable VAPID key
(`VAPID_NOT_CONFIGURED`, `SIGNING_FAILED`), or a refusal such as 403 for a subscription
made with another VAPID key.

### Build variants

Stable, prerelease and TestFlight builds need nothing extra on the gateway:

- Builds with the same bundle or package ID register the same app IDs and use the same
  Firebase project.
- TestFlight and App Store builds use production APNs and Xcode debug builds use
  sandbox. The Firebase iOS SDK picks the right one, and a single `.p8` key covers both.
- `APPS` is keyed by the pusher app ID (`PushConfig.appId`), not the bundle or package
  ID. A side-by-side variant with its own package ID only needs registering as an extra
  app in the same Firebase project.
- The `secondaryDebug` variant (`dev.trinityproject.trinity.secondary`) has its own package
  ID. Register that package in Firebase only if you want push on it.

### Data keys

Every push carries these keys, all strings; absent values are omitted:

| Key               | Source                           |
| ----------------- | -------------------------------- |
| `event_id`        | `event_id`                       |
| `room_id`         | `room_id`                        |
| `trinity_user_id` | `devices[].data.trinity_user_id` |
| `unread`          | `counts.unread`                  |
| `missed_calls`    | `counts.missed_calls`            |
| `prio`            | `prio`                           |

On iOS they appear at the top level of the APNs payload.

### Render modes

The client picks a mode with `trinity_render` in the pusher's `data`. A missing or
unknown value means the default.

- **Default.** Android gets a `notification` titled "Trinity" with body "New message",
  channel `messages`, tag = room ID. iOS gets the same alert with an `apns-collapse-id`
  derived from the room ID. Either way there is one notification per room, replaced by
  newer ones.
- **`trinity_render: "device"`**, for clients that fetch and decrypt on the device.
  Android gets a data-only message the app renders itself. iOS gets the alert with no
  collapse ID and `mutable-content: 1`, so a Notification Service Extension can rewrite
  each one.

Notifications without an event (sent when a room is read) still carry the data keys on
both platforms (FCM puts them at the top level of the APNs payload). On iOS the only
visible effect is the badge update (`aps.badge` = unread count).

### Responses

| Outcome                                      | Gateway response                           |
| -------------------------------------------- | ------------------------------------------ |
| Delivered, throttled, or permanently failed  | `200 {"rejected": []}`                     |
| FCM `404 UNREGISTERED`                       | `200 {"rejected": ["<pushkey>"]}`          |
| FCM 429, 5xx, or a network error             | `502 M_UNKNOWN`, so the homeserver retries |
| Unknown app ID (not in `APPS`)               | `200 {"rejected": ["<pushkey>"]}`          |
| Malformed body or more than 10 devices       | `400 M_BAD_JSON`                           |
| Body over 64 KB                              | `413 M_TOO_LARGE`                          |
| Gateway misconfigured (`APPS` or the secret) | `500 M_UNKNOWN`                            |

Only dead tokens are rejected, because a rejected pushkey makes the homeserver delete
the pusher.

A typo in `APPS` makes the gateway reject those pushkeys, and homeservers then delete the
pushers, so double-check it before deploying. A service account from the wrong Firebase
project (FCM `403 SENDER_ID_MISMATCH`) is logged as a failure and rejects nothing, so a
misdeploy stops delivery without deleting anyone's pusher.

## Privacy

The gateway receives room and event IDs, unread counts, priority, account IDs and a
device token that links one installation's accounts. Google relays this metadata to the
device. Message content never reaches the gateway or Google.

The gateway never logs pushkeys, user IDs, room IDs or event IDs. Log lines hold only
the app ID, the FCM status and error code, and the outcome. Logs go to Workers Logs.

## Development

```sh
pnpm install
cp apps/gateway/.dev.vars.example apps/gateway/.dev.vars   # then paste your service-account JSON
pnpm exec nx run gateway:dev
pnpm test
```

Run the full gate with `pnpm exec nx format:check && pnpm exec nx run-many -t lint typecheck test build`.
After changing `wrangler.jsonc` bindings, regenerate the committed types with
`pnpm exec nx run gateway:types`.
