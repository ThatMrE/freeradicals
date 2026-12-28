/**
 * Buffer's GraphQL API: find the channels, put a post out.
 *
 * Buffer is the only posting path that works the same on Android, iOS and the
 * browser, because it is plain HTTPS rather than an app-to-app bridge. It is
 * also the only one a shipped app can authenticate against honestly: Buffer
 * requires auth-code + PKCE for every client and tells public clients not to
 * send a secret, so nothing here needs a backend or a shipped credential.
 *
 * ## Escaping, not concatenation
 *
 * Buffer's own examples send `{"query": "..."}` with the values written inline
 * as literals, and they never publish the input type names — so there is no way
 * to declare `mutation($input: CreatePostInput!)` without inventing a type
 * name, which would be rejected.
 *
 * A post is arbitrary text: quotes, newlines, backslashes, emoji. Pasting that
 * between two quotes would end the string early at the first `"` and send the
 * rest as GraphQL. So every value goes through `str()`, which uses
 * JSON.stringify — GraphQL's string syntax follows JSON's escaping rules, so
 * the result is a valid literal whatever the user wrote. This is escaping a
 * value, not trusting it.
 *
 * ## Privacy
 *
 * The token is a credential. It goes in one header, to one host, and never
 * into a log, an error or a thrown message. Buffer's errors quote the request
 * back, so a failure reports the host and status only — the same rule as
 * core/connect/flow.js.
 */

const API = 'https://api.buffer.com';

/** A GraphQL string literal. JSON escaping is GraphQL escaping. */
const str = (value) => JSON.stringify(String(value));

/**
 * One POST to the GraphQL endpoint.
 *
 * GraphQL answers 200 with an `errors` array rather than an HTTP error, so a
 * check on `res.ok` alone would read a failure as a success.
 */
async function query({ fetch: http, token }, body) {
  const res = await http(API, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ query: body }),
  });

  if (!res.ok) {
    // 429 is worth naming: Buffer rate-limits per app client and the caller
    // can act on it, where it cannot act on a generic failure.
    throw new Error(`buffer: POST ${new URL(API).host} -> ${res.status}`);
  }

  const payload = await res.json();
  if (payload?.errors?.length) {
    // The message is Buffer's own text about the query, not the user's post,
    // and it is what makes a schema mistake debuggable.
    throw new Error(`buffer: ${payload.errors.map((e) => e.message).join('; ')}`);
  }
  return payload?.data ?? null;
}

/**
 * The organizations the account belongs to.
 *
 * Channels hang off an organization, so this is the first call: without an
 * organization id there is nothing to list channels for.
 */
export async function organizations(ctx) {
  const data = await query(ctx, `query GetOrganizations {
    account {
      organizations {
        id
        name
      }
    }
  }`);
  return data?.account?.organizations ?? [];
}

/** The channels — connected social accounts — under one organization. */
export async function channels(ctx, organizationId) {
  const data = await query(ctx, `query GetChannels {
    channels(input: { organizationId: ${str(organizationId)} }) {
      id
      name
      displayName
      service
      type
      isQueuePaused
      hasActiveMemberDevice
    }
  }`);
  return data?.channels ?? [];
}

/**
 * Which scheduling a channel will accept.
 *
 * Buffer rejects the wrong one with InvalidInputError and creates nothing, so
 * this is not a preference — it is a property of the channel. An Instagram
 * personal profile and a Facebook group can only be reminded; everything else
 * can be posted automatically.
 *
 * `notification` is worth understanding before relying on it: Buffer marks
 * such a post "sent" once it has sent the user a reminder, and a person still
 * has to publish it by hand. For a gate that is a weaker promise than it
 * looks, which is why isAutomatic() exists for callers that care.
 */
export function schedulingFor(channel) {
  const service = channel?.service;
  const type = channel?.type;
  if (service === 'instagram' && type === 'profile') return 'notification';
  if (service === 'facebook' && type === 'group') return 'notification';
  return 'automatic';
}

/** Whether posting here actually publishes, rather than reminding someone to. */
export function isAutomatic(channel) {
  return schedulingFor(channel) === 'automatic';
}

/**
 * Put a post into Buffer.
 *
 * `addToQueue` sends it at the channel's next scheduled slot. Buffer's docs
 * mention sharing "now" in prose but publish no enum value for it, and a
 * guessed enum is a runtime failure on someone else's account — so this does
 * not guess. Queued is still a real commitment: the post is accepted and will
 * go out, which is what the gate is buying.
 *
 * Returns a result rather than throwing on refusal. createPost answers with a
 * union, and a MutationError arrives as a perfectly successful HTTP 200 — so
 * the error branch has to be read explicitly. Treating "no post in the
 * response" as success is how a gate opens for a post that never existed.
 */
export async function createPost(ctx, { channelId, text, schedulingType = 'automatic' }) {
  const data = await query(ctx, `mutation CreatePost {
    createPost(input: {
      text: ${str(text)},
      channelId: ${str(channelId)},
      schedulingType: ${schedulingType === 'notification' ? 'notification' : 'automatic'},
      mode: addToQueue
    }) {
      ... on PostActionSuccess {
        post {
          id
          text
          dueAt
        }
      }
      ... on MutationError {
        message
      }
    }
  }`);

  const result = data?.createPost;
  if (result?.post?.id) {
    return { ok: true, post: result.post };
  }
  return {
    ok: false,
    // Buffer's message names the actual problem (a paused queue, a channel
    // that wants notification scheduling, a post over the character limit),
    // and the user can act on every one of those.
    message: result?.message || 'Buffer did not accept the post.',
  };
}
