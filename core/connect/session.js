/**
 * Holding a connection: storage, expiry, and refresh that cannot eat itself.
 *
 * docs/CONNECTING-ACCOUNTS.md listed two things as "not built", and said the
 * second was the big one:
 *
 *   - Token refresh. `expiresAt` is recorded; nothing acts on it.
 *   - Storing tokens safely. [...] Verifying a post is a small feature;
 *     holding someone's social credentials to do it is not a small
 *     responsibility.
 *
 * Both had to be built before a Connect button could ship to other people,
 * which is what "generalize this across multiple people's accounts" means.
 * This module is the first half: the lifecycle. The storage it writes through
 * is injected, and on a phone that is the Android keystore or the iOS
 * keychain — see mobile/bridge/secureStorage.js. Nothing here ever touches
 * ordinary storage, because a token in plain storage is readable by anyone
 * with the unlocked device.
 *
 * ## Why refresh is the dangerous part
 *
 * Buffer's refresh tokens are single-use and rotate: every refresh returns a
 * new one and invalidates the old, and "reusing an old refresh token revokes
 * all tokens for that grant". So a race between two refreshes does not merely
 * waste a call — the loser presents a token that has already been spent, and
 * the user is signed out of an account they never chose to disconnect.
 *
 * That makes three rules load-bearing:
 *
 * 1. **One refresh at a time.** Concurrent callers share a single in-flight
 *    promise rather than each starting their own.
 * 2. **Persist before returning.** The new refresh token is written to storage
 *    before any caller is handed the access token, so a crash mid-flight
 *    cannot leave the only copy of a live refresh token in memory while the
 *    spent one sits on disk.
 * 3. **A dead grant is cleared, not retried.** `invalid_grant` means the
 *    refresh token is gone for good. Retrying is pointless and keeps a
 *    credential that will never work again; the connection is dropped so the
 *    UI can ask for a reconnect.
 *
 * ## Privacy
 *
 * Tokens never reach a log or an error message. A failed refresh reports the
 * host and status, because a token endpoint quotes the request back.
 */

/**
 * Refresh this many ms before the token actually expires.
 *
 * A token that passes the check and then expires in flight reads to the caller
 * as a mystery 401. A minute of slack costs one early refresh and removes that
 * whole class of failure, including a slow request on a bad connection.
 */
const SKEW_MS = 60 * 1000;

/**
 * @param {object} deps
 * @param {object} deps.secure  secure storage: get(key), set(key, value), remove(key)
 * @param {Function} deps.fetch
 * @param {() => number} [deps.clock]
 */
export function createSessions({ secure, fetch: http, clock = () => Date.now() }) {
  /** One in-flight refresh per provider. @type {Map<string, Promise<object>>} */
  const inFlight = new Map();

  const key = (providerId) => `connect:${providerId}`;

  /** What we hold for a provider, or null. */
  async function load(providerId) {
    const raw = await secure.get(key(providerId));
    if (!raw) return null;
    try {
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      // Unreadable is the same as absent: ask for a reconnect rather than
      // throwing on every call forever.
      return null;
    }
  }

  async function save(providerId, session) {
    await secure.set(key(providerId), JSON.stringify(session));
    return session;
  }

  /** Forget a connection. Used on an explicit disconnect and on a dead grant. */
  async function forget(providerId) {
    inFlight.delete(providerId);
    await secure.remove(key(providerId));
  }

  /** Store what the OAuth exchange produced. */
  async function remember(providerId, token, { organizationId = null } = {}) {
    return save(providerId, {
      providerId,
      accessToken: token.accessToken,
      refreshToken: token.refreshToken || null,
      expiresAt: token.expiresAt ?? null,
      organizationId,
    });
  }

  const expired = (session) =>
    typeof session.expiresAt === 'number' && session.expiresAt - SKEW_MS <= clock();

  /** The actual exchange. Only ever called from one place, under the lock. */
  async function exchange(session, { tokenUrl, clientId }) {
    const res = await http(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      // No client_secret. Buffer: "Public clients refresh tokens using only
      // their `client_id` and `refresh_token`."
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: session.refreshToken,
        client_id: clientId,
      }).toString(),
    });

    const body = await res.text();
    if (!res.ok) {
      // invalid_grant means this refresh token is spent or revoked. No retry
      // can fix that, and keeping it means every later call fails the same
      // way, so the connection goes.
      if (body.includes('invalid_grant')) {
        await forget(session.providerId);
        const dead = new Error('connection expired: reconnect required');
        dead.reconnect = true;
        throw dead;
      }
      throw new Error(`refresh failed: ${new URL(tokenUrl).host} -> ${res.status}`);
    }

    const payload = JSON.parse(body);
    return {
      ...session,
      accessToken: payload.access_token,
      // Rotation: the response carries the replacement. Falling back to the
      // old one would re-present a spent token on the next refresh and revoke
      // the grant, so a response without a new one keeps nothing.
      refreshToken: payload.refresh_token || null,
      expiresAt: typeof payload.expires_in === 'number'
        ? clock() + payload.expires_in * 1000
        : null,
    };
  }

  /**
   * A usable access token, refreshed if it is due.
   *
   * Concurrent callers get the same refresh, not one each.
   */
  async function fresh(providerId, { tokenUrl, clientId }) {
    const session = await load(providerId);
    if (!session) return null;
    if (!expired(session)) return session;

    // Someone is already refreshing: wait for theirs. Starting a second
    // refresh here is precisely what revokes the grant.
    const running = inFlight.get(providerId);
    if (running) return running;

    if (!session.refreshToken) {
      // No refresh token (offline_access was not granted). Nothing to do but
      // ask for a reconnect — better than handing back a token known to be
      // expired and letting the caller discover it as a 401.
      await forget(providerId);
      const dead = new Error('connection expired: reconnect required');
      dead.reconnect = true;
      throw dead;
    }

    const attempt = (async () => {
      const next = await exchange(session, { tokenUrl, clientId });
      // Persist before anyone uses it, so the live refresh token is on disk
      // even if this process dies in the next instruction.
      await save(providerId, next);
      return next;
    })();

    inFlight.set(providerId, attempt);
    try {
      return await attempt;
    } finally {
      inFlight.delete(providerId);
    }
  }

  /**
   * Merge non-credential fields into a stored connection.
   *
   * The chosen channel and the organization are not secrets, but they live
   * beside the token rather than in ordinary storage so there is one record of
   * a connection and one thing to delete when it is forgotten. A channel left
   * behind in the plain store after a disconnect would be a stale pointer into
   * an account the app can no longer reach.
   */
  async function patch(providerId, fields) {
    const session = await load(providerId);
    if (!session) return null;
    return save(providerId, { ...session, ...fields });
  }

  return { load, remember, forget, fresh, expired, patch };
}
