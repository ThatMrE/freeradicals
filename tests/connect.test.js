import assert from 'node:assert/strict';
import test from 'node:test';
import { webcrypto } from 'node:crypto';

import {
  PROVIDERS, connectable, createConnector, createPkce, providerFor, unconnectable,
} from '../core/index.js';
import { createManualClock, createMemoryStorage } from '../core/index.js';

/**
 * Connecting an account, so the gate can verify a post rather than infer one.
 *
 * The flow is pure and every dependency is injected, so the parts worth getting
 * wrong can all be driven from here: that PKCE matches the spec rather than
 * merely matching itself, that a callback cannot be replayed, and that the
 * refusals are refusals rather than warnings.
 */

/** A crypto whose randomness is whatever the test says it is. */
function fakeCrypto(bytes) {
  let next = 0;
  return {
    getRandomValues(out) {
      for (let i = 0; i < out.length; i += 1) out[i] = bytes[(next + i) % bytes.length];
      next += out.length;
      return out;
    },
    subtle: webcrypto.subtle,
  };
}

/** Records what the flow sent, and answers with whatever the test wants. */
function fakeFetch(responses = []) {
  const calls = [];
  const queue = [...responses];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const next = queue.shift() ?? { ok: true, status: 200, body: '{}' };
    return {
      ok: next.ok ?? true,
      status: next.status ?? 200,
      text: async () => next.body ?? '{}',
      json: async () => JSON.parse(next.body ?? '{}'),
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

// Distinct bytes per draw. A fake that returns the same bytes every call makes
// the verifier and the state come out as the same string, which silently breaks
// any test about one not leaking into the other — and makes two attempts
// collide on one key. Ask me how I know.
const VARIED = Array.from({ length: 128 }, (_, i) => (i * 37 + 11) & 0xff);

function harness({ responses = [], bytes = VARIED } = {}) {
  const storage = createMemoryStorage();
  const clock = createManualClock(1_700_000_000_000);
  const fetchImpl = fakeFetch(responses);
  const connector = createConnector({
    storage, crypto: fakeCrypto(bytes), fetch: fetchImpl, clock,
  });
  return { connector, storage, clock, fetchImpl };
}

const OPTS = {
  clientId: 'https://free-radicals.netlify.app/client-metadata.json',
  redirectUri: 'https://free-radicals.netlify.app/connected',
  config: { host: 'mastodon.social' },
};

/* --- PKCE ----------------------------------------------------------------- */

// RFC 7636 appendix B. This is the one assertion here that proves the base64url
// and SHA-256 work rather than merely agreeing with each other: the expected
// challenge comes from the spec, not from this implementation.
test('PKCE matches the RFC 7636 test vector', async () => {
  const verifierBytes = Buffer.from('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    .replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const { verifier, challenge, method } = await createPkce(fakeCrypto([...verifierBytes]));

  assert.equal(verifier, 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
  assert.equal(challenge, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  assert.equal(method, 'S256');
});

test('only S256 is ever produced', async () => {
  const { verifier, challenge } = await createPkce(webcrypto);
  assert.notEqual(verifier, challenge, 'plain PKCE sends the verifier itself — never offer it');
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/, 'verifier must be url-safe and 43 chars for 32 bytes');
  assert.match(challenge, /^[A-Za-z0-9_-]+$/, 'challenge must carry no base64 padding');
});

/* --- beginning a connection ------------------------------------------------ */

test('the authorization URL carries everything the provider needs', async () => {
  const { connector } = harness();
  const { url, state } = await connector.begin('mastodon', OPTS);
  const parsed = new URL(url);

  assert.equal(parsed.origin + parsed.pathname, 'https://mastodon.social/oauth/authorize');
  assert.equal(parsed.searchParams.get('response_type'), 'code');
  assert.equal(parsed.searchParams.get('client_id'), OPTS.clientId);
  assert.equal(parsed.searchParams.get('redirect_uri'), OPTS.redirectUri);
  assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(parsed.searchParams.get('state'), state);
  assert.ok(parsed.searchParams.get('code_challenge'), 'no challenge sent');
  assert.equal(parsed.searchParams.get('scope'), 'read:accounts read:statuses');
});

test('the verifier is kept back, never put in the URL', async () => {
  const { connector, storage } = harness();
  const { url, state } = await connector.begin('mastodon', OPTS);
  const { 'connect:pending': pending } = await storage.get(['connect:pending']);

  assert.ok(pending[state].verifier, 'the verifier must be stored to complete the exchange');
  assert.ok(!url.includes(pending[state].verifier),
    'sending the verifier to the authorization server defeats the whole point of PKCE');
});

test('a provider with no path for ordinary accounts refuses up front', async () => {
  const { connector } = harness();
  await assert.rejects(
    () => connector.begin('instagram', OPTS),
    /cannot be connected.*Basic Display API shut down/s,
    'Instagram must explain itself rather than fail later in the flow',
  );
});

test('a provider needing a client secret refuses rather than half-trying', async () => {
  const { connector } = harness();
  await assert.rejects(
    () => connector.begin('tiktok', OPTS),
    /confidential client.*embedding a client secret/s,
  );
});

/* --- completing it --------------------------------------------------------- */

const TOKEN_OK = {
  body: JSON.stringify({
    access_token: 'at-secret', refresh_token: 'rt-secret', expires_in: 3600, token_type: 'Bearer',
  }),
};

test('a callback is exchanged with the verifier, and the token comes back absolute', async () => {
  const { connector, clock, fetchImpl } = harness({ responses: [TOKEN_OK] });
  const { state } = await connector.begin('mastodon', OPTS);
  const token = await connector.complete({ code: 'abc', state });

  const sent = new URLSearchParams(fetchImpl.calls[0].init.body);
  assert.equal(sent.get('grant_type'), 'authorization_code');
  assert.equal(sent.get('code'), 'abc');
  assert.ok(sent.get('code_verifier'), 'the exchange must prove it started the flow');
  assert.equal(sent.get('client_secret'), null, 'a public client has no secret to send');

  assert.equal(token.accessToken, 'at-secret');
  // Absolute, like the rest of the gate: a reader needs no clock of its own.
  assert.equal(token.expiresAt, clock() + 3600_000);
});

test('a callback cannot be replayed', async () => {
  const { connector } = harness({ responses: [TOKEN_OK, TOKEN_OK] });
  const { state } = await connector.begin('mastodon', OPTS);

  await connector.complete({ code: 'abc', state });
  await assert.rejects(
    () => connector.complete({ code: 'abc', state }),
    /does not match any connection this app started/,
    'a state is single-use; replaying one must not start a second exchange',
  );
});

test('a callback this app never started is discarded', async () => {
  const { connector, fetchImpl } = harness();
  await assert.rejects(
    () => connector.complete({ code: 'abc', state: 'not-ours' }),
    /does not match any connection/,
  );
  assert.equal(fetchImpl.calls.length, 0, 'nothing should have been sent anywhere');
});

test('a refusal from the provider is reported, and burns the attempt', async () => {
  const { connector, storage } = harness();
  const { state } = await connector.begin('mastodon', OPTS);

  await assert.rejects(() => connector.complete({ state, error: 'access_denied' }),
    /the provider refused the connection: access_denied/);
  const { 'connect:pending': pending } = await storage.get(['connect:pending']);
  assert.deepEqual(pending, {}, 'a failed attempt must not stay replayable');
});

test('a failed exchange never quotes the response body', async () => {
  const { connector } = harness({
    responses: [{ ok: false, status: 400, body: '{"error":"invalid_grant","code":"abc-secret"}' }],
  });
  const { state } = await connector.begin('mastodon', OPTS);

  await assert.rejects(() => connector.complete({ code: 'abc-secret', state }), (err) => {
    assert.match(err.message, /token exchange failed/);
    // Token endpoints routinely echo the code back in an error.
    assert.ok(!err.message.includes('abc-secret'), 'an error message must not carry credentials');
    return true;
  });
});

test('abandoned attempts are swept, so storage is not a graveyard of secrets', async () => {
  const { connector, clock, storage } = harness();
  await connector.begin('mastodon', OPTS);
  clock.advance(16 * 60 * 1000);
  await connector.begin('reddit', { ...OPTS, config: {} });

  assert.equal(await connector.sweep(), 1, 'the stale attempt should have gone');
  const { 'connect:pending': pending } = await storage.get(['connect:pending']);
  assert.equal(Object.keys(pending).length, 1);
});

/* --- verifying a post ------------------------------------------------------ */

test('a post after the window opened counts; one from before does not', async () => {
  const posted = 1_700_000_500_000;
  const reply = (at) => [
    { body: JSON.stringify({ id: 'me' }) },
    { body: JSON.stringify([{ id: 'p1', created_at: new Date(at).toISOString(), content: 'hi' }]) },
  ];

  let h = harness({ responses: reply(posted) });
  let out = await h.connector.verifyPost(
    { providerId: 'mastodon', accessToken: 'at', config: { host: 'mastodon.social' } }, posted - 1,
  );
  assert.equal(out.published, true);

  h = harness({ responses: reply(posted - 60_000) });
  out = await h.connector.verifyPost(
    { providerId: 'mastodon', accessToken: 'at', config: { host: 'mastodon.social' } }, posted,
  );
  assert.equal(out.published, false, 'a post from before the gate opened is not this window\u2019s');
});

test('a provider that cannot answer returns null, which is not false', async () => {
  const { connector } = harness();
  const out = await connector.verifyPost({ providerId: 'x', accessToken: 'at', config: {} }, 0);
  assert.equal(out, null,
    'null means unknown; rendering it as "you have not posted" would lock someone out');
});

test('a DPoP provider refuses to be sent a Bearer token', async () => {
  const { connector } = harness();
  await assert.rejects(
    () => connector.verifyPost({ providerId: 'bluesky', accessToken: 'at', config: {} }, 0),
    /needs a DPoP proof/,
    'Bluesky binds tokens to a key; a Bearer request would mean we misread the token',
  );
});

/* --- the registry itself ---------------------------------------------------- */

test('every provider declares what it actually permits', () => {
  for (const p of PROVIDERS) {
    assert.ok(p.id && p.label, 'a provider needs an id and a label');
    assert.ok(['open', 'metered', 'gated', 'closed'].includes(p.access), `${p.id}: bad access`);
    assert.ok(p.why && p.why.length > 20, `${p.id} must say why, in a sentence someone can act on`);
    assert.ok(Array.isArray(p.scopes) && p.scopes.length, `${p.id}: no scopes`);
    assert.deepEqual(Object.keys(p.endpoints(p.perInstance ? { host: 'h' } : {})).sort().includes('authorize'), true);
  }
});

test('only providers that really work are offered as connectable', () => {
  assert.deepEqual(connectable().map((p) => p.id).sort(),
    ['bluesky', 'buffer', 'mastodon', 'reddit']);
  for (const p of connectable()) {
    assert.ok(!p.needsBackend, `${p.id} is offered but needs a secret`);
    // A provider earns its place by doing one of two jobs. A network account
    // proves a post appeared (latestPost); a publisher puts one out
    // (publisher). Offering one that can do neither is offering a button that
    // connects an account and then has nothing to do with it.
    assert.ok(p.latestPost || p.publisher,
      `${p.id} is offered but can neither verify a post nor publish one`);
  }
});

test('the ones that do not work still explain themselves', () => {
  const blocked = unconnectable();
  assert.equal(blocked.length, PROVIDERS.length - connectable().length);
  for (const p of blocked) {
    assert.ok(p.why, `${p.id} is hidden with no explanation`);
    assert.ok(!('latestPost' in p), 'unconnectable providers should not leak internals to the UI');
  }
});

test('no provider carries anything secret-shaped', () => {
  for (const p of PROVIDERS) {
    const text = JSON.stringify(p, (k, v) => (typeof v === 'function' ? v.toString() : v));
    assert.ok(!/client_secret|api[_-]?key|password/i.test(text),
      `${p.id} mentions a secret; a public client must not have one`);
  }
});

test('every provider id matches a platform the gate actually blocks', async () => {
  const { PLATFORMS } = await import('../core/index.js');
  const known = new Set(PLATFORMS.map((p) => p.id));
  for (const p of PROVIDERS) {
    // A publisher is the one exception, and it has to say so. Buffer is not a
    // network the gate blocks — it is a service that posts to several of them
    // — so requiring a matching platform id would mean inventing a fake
    // platform. The exemption is narrow on purpose: without the flag, a typo
    // in an id still fails here, which is what this test is for.
    if (p.publisher) continue;
    assert.ok(known.has(p.id), `${p.id} has no matching platform in core/platforms.js`);
  }
  assert.ok(PROVIDERS.some((p) => p.publisher), 'the publisher exemption should cover something');
  assert.ok(providerFor('mastodon'), 'lookup by id should work');
  assert.equal(providerFor('nope'), undefined);
});
