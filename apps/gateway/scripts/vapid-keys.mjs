// Generates the VAPID key pair a deployment needs for Web Push and prints it. Nothing is
// written to disk. Plain Node, no dependencies: `node apps/gateway/scripts/vapid-keys.mjs`.
const { privateKey } = await crypto.subtle.generateKey(
  { name: 'ECDSA', namedCurve: 'P-256' },
  true,
  ['sign', 'verify'],
);
const { kty, crv, x, y, d } = await crypto.subtle.exportKey('jwk', privateKey);
const point = Buffer.concat([
  Buffer.of(4),
  Buffer.from(x, 'base64url'),
  Buffer.from(y, 'base64url'),
]);

console.log(`Public key, for the client's environment.push.vapidPublicKey:

${point.toString('base64url')}

Private key, for \`wrangler secret put VAPID_PRIVATE_KEY\`. Keep it out of files and logs:

${JSON.stringify({ kty, crv, x, y, d })}`);
