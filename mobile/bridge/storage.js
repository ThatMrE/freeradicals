import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * core/storage.js implemented on React Native's AsyncStorage.
 *
 * Two details matter for the port:
 *
 * 1. AsyncStorage has no change notifications, so this adapter keeps its own
 *    in-process listener set. That is enough: on mobile there is exactly one
 *    JS context, unlike the extension where several tabs share storage.
 * 2. Values are JSON round-tripped, which is why core keeps every stored shape
 *    (settings, session, journal) plain-JSON with no class instances.
 * 3. The API is AsyncStorage 3.x: getMany/setMany/removeMany, taking and
 *    returning plain objects. The 1.x and 2.x names (multiGet, multiSet,
 *    multiRemove) are gone, and calling one of them throws "undefined is not a
 *    function" at the first read — on a device, where it looked like an app
 *    that simply never remembered anything. tests/mobile.test.js checks these
 *    names against the installed package's own type declarations.
 */
const PREFIX = '@freeradicals/';

export function createAsyncStorageAdapter() {
  const listeners = new Set();

  return {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const stored = await AsyncStorage.getMany(list.map((k) => PREFIX + k));
      const out = {};
      for (const [key, value] of Object.entries(stored)) {
        if (value == null) continue;
        try { out[key.slice(PREFIX.length)] = JSON.parse(value); } catch { /* skip corrupt */ }
      }
      return out;
    },

    async set(patch) {
      const entries = Object.entries(patch);
      await AsyncStorage.setMany(
        Object.fromEntries(entries.map(([k, v]) => [PREFIX + k, JSON.stringify(v ?? null)])),
      );
      const keys = entries.map(([k]) => k);
      for (const fn of listeners) fn(keys);
    },

    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      await AsyncStorage.removeMany(list.map((k) => PREFIX + k));
      for (const fn of listeners) fn(list);
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
