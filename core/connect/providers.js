/**
 * The provider plugin registry.
 *
 * A provider is a plain object describing how to reach one network's OAuth and
 * how to ask it "did this person just post?". Dropping a new file in here and
 * adding it to PROVIDERS is the whole extension story — nothing in flow.js or
 * tokens.js knows any provider by name.
 *
 * ## Read `access` before building a feature on one of these
 *
 * The gate watches ten networks. Only three of them will let an ordinary person
 * connect an ordinary account for free, and that is a fact about platform
 * policy in December 2026, not about this code. Shipping a Connect button that
 * cannot work is worse than shipping no button, so each provider carries what
 * it actually permits:
 *
 *   open    anyone can connect a normal account, free
 *   metered works, but the platform charges per call
 *   gated   needs the platform to review and approve this app first
 *   closed  no API path exists for the kind of account our users have
 *
 * `verified` exists on the three `open` ones. The rest describe the flow
 * faithfully so the shape is ready if a policy changes, but they are not
 * wired to a Connect button — see connectable().
 *
 * ## No client secrets, anywhere
 *
 * Every flow here is authorization-code + PKCE with a public client. An
 * extension and a phone app cannot keep a secret: anything shipped to the
 * device is readable by whoever has the device. Providers that require a
 * confidential client are marked `needsBackend`, and a backend is a thing this
 * repo does not have. Do not "solve" that by embedding a secret.
 */

/** @typedef {'open'|'metered'|'gated'|'closed'} Access */

/**
 * @typedef {object} Provider
 * @property {string} id            matches the platform id in core/platforms.js
 * @property {string} label
 * @property {Access} access
 * @property {string} why           what `access` means here, in one sentence
 * @property {boolean} [perInstance] the user supplies the host (Mastodon)
 * @property {boolean} [needsBackend] requires a confidential client
 * @property {boolean} [publisher]  posts on behalf of many networks at once,
 *   so its `id` names a service rather than a platform in core/platforms.js
 * @property {boolean} [dpop]       tokens are sender-constrained (Bluesky)
 * @property {string[]} scopes
 * @property {(cfg: object) => {authorize: string, token: string}} [endpoints]
 * @property {(ctx: object) => Promise<object|null>} [latestPost]
 */

const json = async (fetchImpl, url, init) => {
  const res = await fetchImpl(url, init);
  const body = await res.text();
  if (!res.ok) {
    // Never echo the body: an error from a token endpoint can quote the token.
    throw new Error(`${init?.method || 'GET'} ${new URL(url).host} -> ${res.status}`);
  }
  return body ? JSON.parse(body) : null;
};

/** Bearer-token GET against a provider API. */
const get = (ctx, url) => json(ctx.fetch, url, {
  headers: { authorization: `Bearer ${ctx.token.accessToken}`, ...(ctx.headers || {}) },
});

export const PROVIDERS = [
  {
    id: 'mastodon',
    label: 'Mastodon',
    access: 'open',
    why: 'Open OAuth on every instance, free, no review. The app registers itself.',
    perInstance: true,
    scopes: ['read:accounts', 'read:statuses'],
    endpoints: ({ host }) => ({
      authorize: `https://${host}/oauth/authorize`,
      token: `https://${host}/oauth/token`,
      // Mastodon has no central developer portal and no standard dynamic
      // client registration, but it does have a proprietary endpoint that
      // amounts to the same thing: POST it and get a client_id back. That is
      // why Mastodon needs no setup from the user beyond naming their instance.
      register: `https://${host}/api/v1/apps`,
    }),
    async latestPost(ctx) {
      const me = await get(ctx, `https://${ctx.config.host}/api/v1/accounts/verify_credentials`);
      const statuses = await get(
        ctx,
        `https://${ctx.config.host}/api/v1/accounts/${me.id}/statuses`
        + '?limit=1&exclude_replies=true&exclude_reblogs=true',
      );
      const post = statuses?.[0];
      if (!post) return null;
      return { id: post.id, at: Date.parse(post.created_at), text: post.content || '' };
    },
  },

  {
    id: 'buffer',
    label: 'Buffer',
    access: 'open',
    why: 'Public client with PKCE and no secret, which is exactly what a shipped app can do.',
    publisher: true,
    // posts:write to publish, account:read to find the organization the
    // channels hang off, offline_access because the access token is good for
    // about an hour and re-consenting hourly is not a product.
    scopes: ['posts:write', 'account:read', 'offline_access'],
    endpoints: () => ({
      authorize: 'https://auth.buffer.com/auth',
      token: 'https://auth.buffer.com/token',
    }),
    // Buffer's docs: "Public clients authenticate with the `code_verifier`
    // alone and must not send a `client_secret`", and auth-code + PKCE "is
    // required for all Buffer OAuth clients". So this is one of the few
    // providers here that is a first-class fit rather than a compromise — and
    // because it is plain HTTPS, it is the only posting path that works
    // identically on Android, iOS and the browser.
    //
    // Not `needsBackend`, and it must never become one: a confidential client
    // would mean shipping a secret.
  },

  {
    id: 'reddit',
    label: 'Reddit',
    access: 'open',
    why: 'Installed-app OAuth, no secret, free for non-commercial use.',
    scopes: ['identity', 'history'],
    endpoints: () => ({
      authorize: 'https://www.reddit.com/api/v1/authorize',
      token: 'https://www.reddit.com/api/v1/access_token',
    }),
    // Reddit wants a descriptive User-Agent and rejects generic ones. It must
    // not carry the user's name or contact details — see the privacy note in
    // flow.js.
    headers: { 'user-agent': 'free-radicals/0.1 (post-before-you-scroll gate)' },
    async latestPost(ctx) {
      const me = await get(ctx, 'https://oauth.reddit.com/api/v1/me');
      const listing = await get(
        ctx,
        `https://oauth.reddit.com/user/${encodeURIComponent(me.name)}/submitted?limit=1&sort=new`,
      );
      const post = listing?.data?.children?.[0]?.data;
      if (!post) return null;
      return { id: post.id, at: post.created_utc * 1000, text: post.title || '' };
    },
  },

  {
    id: 'bluesky',
    label: 'Bluesky',
    access: 'open',
    why: 'AT Protocol OAuth. No registration: the client id is a URL serving the client metadata.',
    // DPoP is mandatory for every AT Protocol client, and it is not a flag that
    // can be bolted on: every request is signed with a per-session key and the
    // Authorization header reads `DPoP <token>` rather than `Bearer <token>`.
    // flow.js refuses rather than silently sending a Bearer token.
    dpop: true,
    scopes: ['atproto', 'transition:generic'],
    endpoints: ({ pds = 'bsky.social' }) => ({
      // Discovered from the PDS rather than hardcoded; see resolveAtproto().
      authorize: `https://${pds}/oauth/authorize`,
      token: `https://${pds}/oauth/token`,
      par: `https://${pds}/oauth/par`,
    }),
    async latestPost(ctx) {
      const feed = await json(
        ctx.fetch,
        `https://${ctx.config.pds || 'bsky.social'}/xrpc/app.bsky.feed.getAuthorFeed`
        + `?actor=${encodeURIComponent(ctx.config.did)}&limit=1&filter=posts_no_replies`,
        { headers: { authorization: `DPoP ${ctx.token.accessToken}`, dpop: ctx.dpopProof } },
      );
      const post = feed?.feed?.[0]?.post;
      if (!post) return null;
      return { id: post.uri, at: Date.parse(post.indexedAt), text: post.record?.text || '' };
    },
  },

  {
    id: 'x',
    label: 'X',
    access: 'metered',
    why: 'OAuth 2.0 with PKCE works, but the free tier closed in February 2026 and '
      + 'reads are billed per call. Verifying every post costs real money.',
    scopes: ['tweet.read', 'users.read', 'offline.access'],
    endpoints: () => ({
      authorize: 'https://twitter.com/i/oauth2/authorize',
      token: 'https://api.twitter.com/2/oauth2/token',
    }),
  },

  {
    id: 'youtube',
    label: 'YouTube',
    access: 'gated',
    why: 'Google OAuth works, but reading a channel needs a Data API quota grant, '
      + 'and an app touching account data needs Google verification to leave testing mode.',
    scopes: ['https://www.googleapis.com/auth/youtube.readonly'],
    endpoints: () => ({
      authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
      token: 'https://oauth2.googleapis.com/token',
    }),
  },

  {
    id: 'linkedin',
    label: 'LinkedIn',
    access: 'gated',
    why: 'Reading a member\u2019s own posts needs partner-programme approval; the open '
      + 'scopes cover profile and email only.',
    needsBackend: true,
    scopes: ['openid', 'profile'],
    endpoints: () => ({
      authorize: 'https://www.linkedin.com/oauth/v2/authorization',
      token: 'https://www.linkedin.com/oauth/v2/accessToken',
    }),
  },

  {
    id: 'tiktok',
    label: 'TikTok',
    access: 'gated',
    why: 'The Content Posting API requires an audit before it leaves sandbox, and '
      + 'sandbox apps can only act on accounts the developer owns.',
    needsBackend: true,
    scopes: ['user.info.basic', 'video.list'],
    endpoints: () => ({
      authorize: 'https://www.tiktok.com/v2/auth/authorize/',
      token: 'https://open.tiktokapis.com/v2/oauth/token/',
    }),
  },

  {
    id: 'instagram',
    label: 'Instagram',
    access: 'closed',
    why: 'The Basic Display API shut down on 4 December 2024 and nothing replaced it '
      + 'for personal accounts. The successor covers Business and Creator accounts '
      + 'only, after Meta app review — so for most people there is no path at all.',
    needsBackend: true,
    scopes: ['instagram_business_basic'],
    endpoints: () => ({
      authorize: 'https://api.instagram.com/oauth/authorize',
      token: 'https://api.instagram.com/oauth/access_token',
    }),
  },

  {
    id: 'facebook',
    label: 'Facebook',
    access: 'closed',
    why: 'Reading or publishing is scoped to Pages, not personal profiles, and needs '
      + 'app review. A personal timeline is not reachable by any app.',
    needsBackend: true,
    scopes: ['pages_read_engagement'],
    endpoints: () => ({
      authorize: 'https://www.facebook.com/v21.0/dialog/oauth',
      token: 'https://graph.facebook.com/v21.0/oauth/access_token',
    }),
  },

  {
    id: 'threads',
    label: 'Threads',
    access: 'gated',
    why: 'The Threads API exists and can read a user\u2019s own posts, but it needs Meta '
      + 'app review and the same business-account plumbing as Instagram.',
    needsBackend: true,
    scopes: ['threads_basic'],
    endpoints: () => ({
      authorize: 'https://threads.net/oauth/authorize',
      token: 'https://graph.threads.net/oauth/access_token',
    }),
  },
];

const BY_ID = new Map(PROVIDERS.map((p) => [p.id, p]));

/** @returns {Provider|undefined} */
export function providerFor(id) {
  return BY_ID.get(id);
}

/**
 * The providers a Connect button may be offered for.
 *
 * `open` only. A `metered` provider would bill the user without warning, and
 * `gated`/`closed` ones cannot complete for an ordinary account however correct
 * the code is. Showing them as connectable would be a lie told in UI.
 */
export function connectable() {
  return PROVIDERS.filter((p) => p.access === 'open');
}

/** Everything else, with the reason, so the UI can explain instead of hiding. */
export function unconnectable() {
  return PROVIDERS.filter((p) => p.access !== 'open')
    .map(({ id, label, access, why }) => ({ id, label, access, why }));
}
