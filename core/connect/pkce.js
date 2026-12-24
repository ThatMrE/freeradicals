/**
 * PKCE, and the random values the flow depends on.
 *
 * Crypto is injected for the same reason the clock is: core/ may not reach for
 * a platform API, and a test that cannot control randomness cannot assert what
 * was sent. Pass `globalThis.crypto` in real code — it is the same WebCrypto
 * object in a Chrome extension, in React Native with a polyfill, and in Node 18+.
 *
 * Why PKCE at all, when this flow has no client secret to protect: the
 * authorization code travels back through a redirect, which on a phone means
 * through the OS and whatever else claims the scheme. PKCE is what stops
 * another app that intercepts the code from exchanging it — the verifier never
 * leaves this process.
 */

const BASE64URL = /[+/=]/g;
const SWAP = { '+': '-', '/': '_', '=': '' };

/** Base64url without padding, per RFC 7636. */
function base64url(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  // btoa exists in browsers, RN and Node 16+. Buffer would tie core to Node.
  return btoa(binary).replace(BASE64URL, (c) => SWAP[c]);
}

function randomBytes(crypto, length) {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

/**
 * A URL-safe random string, for `state` and for Mastodon's per-instance nonces.
 * 32 bytes, so guessing one is not a thing an attacker gets to do.
 */
export function randomToken(crypto, bytes = 32) {
  return base64url(randomBytes(crypto, bytes));
}

/**
 * A verifier/challenge pair.
 *
 * Only S256 is produced. `plain` is in the spec and is worthless — it sends the
 * verifier itself to the authorization server, which is the thing PKCE exists
 * to avoid — so it is not offered, not even as a fallback for a provider that
 * claims only to support it.
 */
export async function createPkce(crypto) {
  const verifier = base64url(randomBytes(crypto, 32));
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: base64url(new Uint8Array(digest)), method: 'S256' };
}
