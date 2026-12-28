import test from 'node:test';
import assert from 'node:assert/strict';

import { createSessions } from '../core/connect/session.js';

/** An in-memory stand-in for the keychain, with a record of what it was told. */
function vault(seed = {}) {
  const data = new Map(Object.entries(seed));
  const writes = [];
  return {
    data,
    writes,
    secure: {
      async get(k) { return data.get(k) ?? null; },
      async set(k, v) { writes.push(v); data.set(k, v); },
      async remove(k) { data.delete(k); },
    },
  };
}

const stored = (session) => ({
  'connect:buffer': JSON.stringify({ providerId: 'buffer', ...session }),
});

const ENDPOINT = { tokenUrl: 'https://auth.buffer.com/token', clientId: 'cid' };

/** A token endpoint that hands out a new rotated refresh token each call. */
function rotating({ delay = 0 } = {}) {
  let n = 0;
  const seen = [];
  const fetch = async (url, init) => {
    const sent = new URLSearchParams(init.body);
    seen.push(sent.get('refresh_token'));
    if (delay) await new Promise((r) => setTimeout(r, delay));
    n += 1;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        access_token: `access_${n}`, refresh_token: `refresh_${n}`, expires_in: 3600,
      }),
    };
  };
  return { fetch, seen, calls: () => n };
}

test('a live token is handed back without touching the network', async () => {
  const v = vault(stored({ accessToken: 'a', refreshToken: 'r', expiresAt: 10_000_000 }));
  let called = false;
  const s = createSessions({
    secure: v.secure, clock: () => 0, fetch: async () => { called = true; },
  });

  const got = await s.fresh('buffer', ENDPOINT);
  assert.equal(got.accessToken, 'a');
  assert.equal(called, false, 'a valid token should not be refreshed');
});

test('a token near expiry refreshes early rather than dying in flight', async () => {
  // Expires in 30s. A request that takes longer than that would 401 halfway
  // through, which reads to the caller as a mystery failure.
  const v = vault(stored({ accessToken: 'old', refreshToken: 'r1', expiresAt: 30_000 }));
  const net = rotating();
  const s = createSessions({ secure: v.secure, clock: () => 0, fetch: net.fetch });

  const got = await s.fresh('buffer', ENDPOINT);
  assert.equal(got.accessToken, 'access_1');
});

test('concurrent callers share one refresh, because two would revoke the grant', async () => {
  // THE test. Buffer's refresh tokens are single-use: the second presentation
  // of r1 revokes every token for the grant and signs the user out of an
  // account they never disconnected.
  const v = vault(stored({ accessToken: 'old', refreshToken: 'r1', expiresAt: 0 }));
  const net = rotating({ delay: 20 });
  const s = createSessions({ secure: v.secure, clock: () => 1_000_000, fetch: net.fetch });

  const all = await Promise.all([
    s.fresh('buffer', ENDPOINT),
    s.fresh('buffer', ENDPOINT),
    s.fresh('buffer', ENDPOINT),
    s.fresh('buffer', ENDPOINT),
  ]);

  assert.equal(net.calls(), 1, 'four callers must cause exactly one refresh');
  assert.deepEqual(net.seen, ['r1'], 'a refresh token must be presented exactly once');
  for (const got of all) {
    assert.equal(got.accessToken, 'access_1', 'every caller gets the same new token');
  }
});

test('the rotated refresh token is persisted before anyone uses the access token', async () => {
  // If the process dies between the exchange and the write, the only live
  // refresh token would exist in memory while the spent one sits on disk —
  // an account that can never refresh again.
  const v = vault(stored({ accessToken: 'old', refreshToken: 'r1', expiresAt: 0 }));
  const net = rotating();
  const s = createSessions({ secure: v.secure, clock: () => 1_000_000, fetch: net.fetch });

  await s.fresh('buffer', ENDPOINT);

  assert.equal(v.writes.length, 1, 'the new session should be written exactly once');
  assert.equal(JSON.parse(v.writes[0]).refreshToken, 'refresh_1');
  assert.equal(JSON.parse(v.data.get('connect:buffer')).refreshToken, 'refresh_1');
});

test('a second refresh presents the rotated token, never the spent one', async () => {
  const v = vault(stored({ accessToken: 'old', refreshToken: 'r1', expiresAt: 0 }));
  const net = rotating();
  let now = 1_000_000;
  const s = createSessions({ secure: v.secure, clock: () => now, fetch: net.fetch });

  await s.fresh('buffer', ENDPOINT);
  now += 4000 * 1000;             // the new one is now past its hour too
  await s.fresh('buffer', ENDPOINT);

  assert.deepEqual(net.seen, ['r1', 'refresh_1'],
    'the second refresh must use the token the first one returned');
});

test('a response with no replacement keeps no refresh token at all', async () => {
  // Falling back to the old one would re-present a spent token on the next
  // refresh, which is the thing that revokes the whole grant.
  const v = vault(stored({ accessToken: 'old', refreshToken: 'r1', expiresAt: 0 }));
  const s = createSessions({
    secure: v.secure,
    clock: () => 1_000_000,
    fetch: async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({ access_token: 'a2', expires_in: 3600 }),
    }),
  });

  const got = await s.fresh('buffer', ENDPOINT);
  assert.equal(got.refreshToken, null, 'no replacement means none is kept');
});

test('a dead grant is dropped, not retried forever', async () => {
  const v = vault(stored({ accessToken: 'old', refreshToken: 'r1', expiresAt: 0 }));
  const s = createSessions({
    secure: v.secure,
    clock: () => 1_000_000,
    fetch: async () => ({
      ok: false, status: 400,
      text: async () => '{"error":"invalid_grant"}',
    }),
  });

  await assert.rejects(() => s.fresh('buffer', ENDPOINT), (err) => {
    assert.equal(err.reconnect, true, 'the UI needs to know to ask for a reconnect');
    return true;
  });
  assert.equal(v.data.get('connect:buffer'), undefined,
    'a credential that can never work again should not be kept');
});

test('an ordinary failure keeps the connection and never quotes the token', async () => {
  // A 500 or a flat network is not a dead grant. Throwing the connection away
  // on a transient failure would sign people out of working accounts.
  const v = vault(stored({ accessToken: 'old', refreshToken: 'r1_secret', expiresAt: 0 }));
  const s = createSessions({
    secure: v.secure,
    clock: () => 1_000_000,
    fetch: async () => ({ ok: false, status: 503, text: async () => 'upstream is sad' }),
  });

  await assert.rejects(() => s.fresh('buffer', ENDPOINT), (err) => {
    assert.ok(!err.reconnect, 'a 503 is not a dead grant');
    assert.ok(!err.message.includes('r1_secret'), 'an error must not carry the credential');
    assert.match(err.message, /503/);
    return true;
  });
  assert.ok(v.data.get('connect:buffer'), 'the connection should survive a transient failure');
});

test('a failed refresh does not wedge the lock', async () => {
  // If the in-flight promise outlived its failure, every later call would
  // await a rejected promise and the connection would be stuck until restart.
  const v = vault(stored({ accessToken: 'old', refreshToken: 'r1', expiresAt: 0 }));
  let fail = true;
  const net = rotating();
  const s = createSessions({
    secure: v.secure,
    clock: () => 1_000_000,
    fetch: async (u, i) => {
      if (fail) { fail = false; throw new Error('network down'); }
      return net.fetch(u, i);
    },
  });

  await assert.rejects(() => s.fresh('buffer', ENDPOINT));
  const got = await s.fresh('buffer', ENDPOINT);
  assert.equal(got.accessToken, 'access_1', 'a later attempt should be able to succeed');
});

test('no refresh token means reconnect, not a knowingly-expired token', async () => {
  const v = vault(stored({ accessToken: 'old', refreshToken: null, expiresAt: 0 }));
  const s = createSessions({
    secure: v.secure, clock: () => 1_000_000, fetch: async () => { throw new Error('nope'); },
  });

  await assert.rejects(() => s.fresh('buffer', ENDPOINT), (err) => {
    assert.equal(err.reconnect, true);
    return true;
  });
});

test('nothing stored is null, not a crash', async () => {
  const v = vault();
  const s = createSessions({ secure: v.secure, fetch: async () => {} });
  assert.equal(await s.fresh('buffer', ENDPOINT), null);
  assert.equal(await s.load('buffer'), null);
});

test('unreadable storage reads as absent rather than throwing forever', async () => {
  const v = vault({ 'connect:buffer': '{not json' });
  const s = createSessions({ secure: v.secure, fetch: async () => {} });
  assert.equal(await s.load('buffer'), null);
});

test('a token with no expiry is never treated as stale', async () => {
  // Reddit hands back a token with no refresh and no expiry. Treating a
  // missing expiresAt as "expired" would refresh it on every single call.
  const v = vault(stored({ accessToken: 'a', refreshToken: null, expiresAt: null }));
  const s = createSessions({
    secure: v.secure, clock: () => 9e12, fetch: async () => { throw new Error('nope'); },
  });
  const got = await s.fresh('buffer', ENDPOINT);
  assert.equal(got.accessToken, 'a');
});

test('forgetting a connection removes the credential', async () => {
  const v = vault(stored({ accessToken: 'a', refreshToken: 'r', expiresAt: 1 }));
  const s = createSessions({ secure: v.secure, fetch: async () => {} });
  await s.forget('buffer');
  assert.equal(await s.load('buffer'), null);
});

test('remembering a connection keeps the organization alongside it', async () => {
  const v = vault();
  const s = createSessions({ secure: v.secure, fetch: async () => {} });
  await s.remember('buffer',
    { accessToken: 'a', refreshToken: 'r', expiresAt: 5 }, { organizationId: 'org_1' });

  const back = await s.load('buffer');
  assert.equal(back.organizationId, 'org_1');
  assert.equal(back.refreshToken, 'r');
});
