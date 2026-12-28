import test from 'node:test';
import assert from 'node:assert/strict';

import {
  channels, createPost, isAutomatic, organizations, schedulingFor,
} from '../core/connect/buffer.js';

/** A fetch that records what it was sent and replays a canned GraphQL body. */
function fake(body, { ok = true, status = 200 } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, sent: JSON.parse(init.body).query });
    return {
      ok,
      status,
      json: async () => body,
    };
  };
  return { fetch, calls };
}

const ctx = (fetch) => ({ fetch, token: 'tok_secret_value' });

test('a refusal is never read as a post', async () => {
  // createPost answers with a union, and a MutationError arrives as a
  // perfectly ordinary HTTP 200. Reading "no post" as success is how a gate
  // opens for something that was never published.
  const { fetch } = fake({ data: { createPost: { message: 'Your queue is paused.' } } });
  const res = await createPost(ctx(fetch), { channelId: 'c1', text: 'hello there' });

  assert.equal(res.ok, false);
  assert.match(res.message, /queue is paused/);
});

test('a created post is reported with its id', async () => {
  const { fetch } = fake({
    data: { createPost: { post: { id: 'p_1', text: 'hello there', dueAt: '2026-03-10T15:00:00.000Z' } } },
  });
  const res = await createPost(ctx(fetch), { channelId: 'c1', text: 'hello there' });

  assert.equal(res.ok, true);
  assert.equal(res.post.id, 'p_1');
});

test('an empty response is a refusal, not a success', async () => {
  // A schema change, a null, a shape nobody expected: all of these must fail
  // closed. The gate asks "did this go out", and "I cannot tell" is not yes.
  for (const data of [{}, { createPost: null }, { createPost: {} }, null]) {
    const { fetch } = fake({ data });
    const res = await createPost(ctx(fetch), { channelId: 'c1', text: 'x' });
    assert.equal(res.ok, false, `${JSON.stringify(data)} should not read as sent`);
  }
});

test('a post full of quotes cannot break out of the query', async () => {
  // The values are written inline, because Buffer publishes no input type
  // names to declare variables against. So the escaping is load-bearing: a
  // raw `"` would end the string early and send the rest as GraphQL.
  const nasty = 'He said "hi"\nthen \\ left } ) and "}" more';
  const { fetch, calls } = fake({ data: { createPost: { post: { id: 'p_2' } } } });
  await createPost(ctx(fetch), { channelId: 'c1', text: nasty });

  const sent = calls[0].sent;
  // The whole post survives as exactly one JSON-escaped literal...
  assert.ok(sent.includes(JSON.stringify(nasty)), 'the text should be escaped, not pasted raw');
  // ...and the raw form, with its bare quotes and real newline, appears
  // nowhere. That is the assertion that bites: pasting the value in unescaped
  // is precisely what would make this substring present.
  assert.ok(!sent.includes(nasty), 'the raw text must never reach the query unescaped');
});

test('the token travels in one header and nowhere else', async () => {
  const { fetch, calls } = fake({ data: { createPost: { post: { id: 'p' } } } });
  await createPost(ctx(fetch), { channelId: 'c1', text: 'hello' });

  const { init, url } = calls[0];
  assert.equal(init.headers.authorization, 'Bearer tok_secret_value');
  assert.ok(!url.includes('tok_secret'), 'a token in a URL lands in logs and referrers');
  assert.ok(!init.body.includes('tok_secret'), 'the token has no business in the body');
});

test('a GraphQL error is an error, even behind HTTP 200', async () => {
  // GraphQL answers 200 with an errors array. Checking res.ok alone would
  // read a failed query as a successful one.
  const { fetch } = fake({ errors: [{ message: 'Cannot query field "nope"' }] });
  await assert.rejects(
    () => organizations(ctx(fetch)),
    /Cannot query field/,
  );
});

test('a failed request never quotes the token back', async () => {
  const { fetch } = fake({}, { ok: false, status: 401 });
  await assert.rejects(
    () => organizations(ctx(fetch)),
    (err) => {
      assert.ok(!err.message.includes('tok_secret_value'), 'an error must not carry the credential');
      assert.match(err.message, /401/);
      return true;
    },
  );
});

test('channels are asked for by organization, and come back whole', async () => {
  const { fetch, calls } = fake({
    data: {
      channels: [
        { id: 'c1', displayName: 'My X', service: 'twitter', type: 'profile' },
      ],
    },
  });
  const list = await channels(ctx(fetch), 'org_42');

  assert.ok(calls[0].sent.includes('"org_42"'), 'the organization id must reach the query');
  assert.equal(list[0].id, 'c1');
});

test('missing data yields an empty list rather than a crash', async () => {
  for (const data of [{}, { channels: null }, null]) {
    const { fetch } = fake({ data });
    assert.deepEqual(await channels(ctx(fetch), 'org'), []);
    const orgs = await organizations(ctx(fetch));
    assert.deepEqual(orgs, []);
  }
});

test('scheduling follows the channel, because Buffer rejects the wrong one', () => {
  // Not a preference. The wrong value returns InvalidInputError and creates
  // nothing, so these pairings are a property of the channel.
  assert.equal(schedulingFor({ service: 'instagram', type: 'profile' }), 'notification');
  assert.equal(schedulingFor({ service: 'facebook', type: 'group' }), 'notification');

  assert.equal(schedulingFor({ service: 'instagram', type: 'business' }), 'automatic');
  assert.equal(schedulingFor({ service: 'twitter', type: 'profile' }), 'automatic');
  assert.equal(schedulingFor({ service: 'linkedin' }), 'automatic');
  assert.equal(schedulingFor(undefined), 'automatic');
});

test('a reminder channel is not treated as one that publishes', () => {
  // Buffer marks a notification post "sent" once it has nudged someone, who
  // then still has to publish by hand. For a gate that is a weaker promise
  // than it looks, so callers get to ask.
  assert.equal(isAutomatic({ service: 'instagram', type: 'profile' }), false);
  assert.equal(isAutomatic({ service: 'twitter', type: 'profile' }), true);
});

test('the scheduling type reaches the mutation as an enum, not a string', () => {
  // GraphQL enums are bare words. Quoting one is a type error from the server,
  // which would only show up against the real API.
  const { fetch, calls } = fake({ data: { createPost: { post: { id: 'p' } } } });
  return createPost(ctx(fetch), { channelId: 'c', text: 't', schedulingType: 'notification' })
    .then(() => {
      assert.match(calls[0].sent, /schedulingType: notification/);
      assert.ok(!calls[0].sent.includes('"notification"'), 'an enum must not be quoted');
    });
});

test('an unexpected scheduling value cannot be injected into the query', () => {
  // schedulingType is interpolated as a bare word, so it is the one field that
  // could carry GraphQL rather than data. It is constrained to the two the
  // docs name.
  const { fetch, calls } = fake({ data: { createPost: { post: { id: 'p' } } } });
  return createPost(ctx(fetch), {
    channelId: 'c', text: 't', schedulingType: 'automatic } evil { ',
  }).then(() => {
    assert.match(calls[0].sent, /schedulingType: automatic,/);
    assert.ok(!calls[0].sent.includes('evil'), 'anything but the two known values falls back');
  });
});
