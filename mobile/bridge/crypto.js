/**
 * WebCrypto, as much of it as PKCE needs, on React Native.
 *
 * core/connect/pkce.js takes crypto as a dependency and its comment says to
 * "pass `globalThis.crypto` — it is the same WebCrypto object in a Chrome
 * extension, in React Native with a polyfill, and in Node 18+". On the
 * extension and in Node that is true. React Native is the case that needs the
 * polyfill, and this is it.
 *
 * It is backed by the app's own native module rather than a third-party crypto
 * package: the platform already has a CSPRNG and a SHA-256, this app already
 * has a bridge, and a dependency that ships its own crypto is a larger thing
 * to trust for two primitives.
 *
 * ## Why not Math.random()
 *
 * PKCE's entire contribution is that an authorization code intercepted on the
 * way back through the OS cannot be exchanged by whoever caught it, because
 * they do not have the verifier. A verifier drawn from Math.random() is
 * guessable, and a guessable verifier makes the whole exchange ceremony. So
 * there is no software fallback here: if the native module is missing,
 * `getRandomValues` throws rather than returning something that looks random.
 */

import { NativeModules } from 'react-native';

const Native = NativeModules.FreeRadicals;

const BYTES = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** base64 -> bytes, without Node's Buffer (core/ may not depend on Node). */
function fromBase64(b64) {
  const clean = b64.replace(/=+$/, '');
    const out = new Uint8Array((clean.length * 3) >> 2);
  let acc = 0;
  let bits = 0;
  let i = 0;
  for (const ch of clean) {
    const v = BYTES.indexOf(ch);
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[i] = (acc >> bits) & 0xff;
      i += 1;
    }
  }
  return out.subarray(0, i);
}

/**
 * Whether real crypto is available.
 *
 * Checked before a Connect button is offered, so a shell without the native
 * module says so instead of starting a flow that cannot be completed safely.
 */
export const available = Boolean(Native && Native.randomBytes && Native.sha256);

/**
 * Fill an array with random bytes.
 *
 * WebCrypto's getRandomValues is synchronous and the bridge is not, so the
 * bytes are drawn ahead of time by `seed()` and spent here. core/connect only
 * calls getRandomValues from inside its own async functions, which is what
 * makes this workable.
 */
let pool = new Uint8Array(0);
let spent = 0;

/** Draw entropy from the platform. Call before a flow begins. */
export async function seed(bytes = 256) {
  if (!available) {
    throw new Error('no platform CSPRNG: refusing to start an OAuth flow with weak randomness');
  }
  pool = fromBase64(await Native.randomBytes(bytes));
  spent = 0;
}

export const crypto = {
  getRandomValues(array) {
    if (spent + array.length > pool.length) {
      // Better to fail than to wrap around and hand out bytes already used for
      // a verifier or a state value.
      throw new Error('entropy pool exhausted: call seed() before beginning a flow');
    }
    array.set(pool.subarray(spent, spent + array.length));
    spent += array.length;
    return array;
  },

  subtle: {
    /** Only SHA-256, which is the only digest PKCE's S256 method uses. */
    async digest(algorithm, data) {
      const name = typeof algorithm === 'string' ? algorithm : algorithm?.name;
      if (name !== 'SHA-256') {
        throw new Error(`unsupported digest: ${name}`);
      }
      const text = new TextDecoder().decode(data);
      return fromBase64(await Native.sha256(text)).buffer;
    },
  },
};
