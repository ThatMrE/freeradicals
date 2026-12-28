/**
 * The keychain, as core/connect/session.js expects to find it.
 *
 * `core/` may not import a React Native API — tests/portability.test.js
 * enforces that — so the lifecycle in core/connect/session.js takes its
 * storage as a dependency and this is what gets passed in. Same contract on
 * both platforms: EncryptedSharedPreferences on Android, the keychain on iOS.
 *
 * ## This is not the ordinary store
 *
 * mobile/bridge/storage.js is for gate state: when the window closes, which
 * apps are blocked. Losing any of that is an inconvenience. This holds OAuth
 * credentials for someone's social accounts, which is a different kind of
 * thing, and the two are deliberately separate so a credential can never end
 * up in the plain store by someone reaching for the nearest `set`.
 */

import { NativeModules } from 'react-native';

const Native = NativeModules.FreeRadicals;

/**
 * Whether credentials can actually be held safely here.
 *
 * On a shell with no native module (a web preview, a capture harness) there is
 * no keychain. Connecting an account is then refused rather than quietly
 * degraded, because the fallback would be storing a live social credential in
 * ordinary storage.
 */
export const available = Boolean(Native && Native.secureGet);

export const secure = {
  async get(key) {
    if (!available) return null;
    return Native.secureGet(key);
  },

  /**
   * Store a credential.
   *
   * Throws when there is nowhere safe to put it. Resolving falsely here would
   * mean the caller believed a rotated refresh token was saved when it was
   * not — and with single-use rotation, that strands the account.
   */
  async set(key, value) {
    if (!available) {
      throw new Error('no secure storage on this platform: refusing to store a credential');
    }
    return Native.secureSet(key, value);
  },

  async remove(key) {
    if (!available) return true;
    return Native.secureRemove(key);
  },
};
