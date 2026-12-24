/**
 * The provider-agnostic OAuth flow.
 *
 * Nothing here knows a provider by name: it reads the plugin's description,
 * builds an authorization URL, and exchanges the code. A new network means a
 * new entry in providers.js and no change here.
 *
 * ## What this deliberately will not do
 *
 * - **Send a client secret.** Public client, PKCE only. A provider marked
 *   `needsBackend` is refused outright rather than half-attempted, because the
 *   only way to "fix" that refusal on a device is to ship a secret, and a
 *   shipped secret is a published secret.
 * - **Send a Bearer token to a DPoP provider.** Bluesky binds tokens to a key;
 *   a Bearer-shaped request would be rejected, and worse, would mean this code
 *   had misunderstood the token it holds. It refuses until a signer is given.
 * - **Accept a callback it cannot tie to a request it made.** `state` is
 *   generated per attempt, stored, and compared. A callback that does not match
 *   a pending attempt is discarded.
 *
 * ## Privacy
 *
 * Tokens and codes are credentials. They are never logged, never put in an
 * error message, and never sent anywhere but the provider's own token endpoint.
 * The User-Agent some providers require carries this app's name and nothing
 * about the person using it.
 */
import { createPkce, randomToken } from './pkce.js';
import { providerFor } from './providers.js';

const PENDING = 'connect:pending';

/**
 * @param {object} deps
 * @param {object} deps.storage  core/storage.js contract
 * @param {Crypto} deps.crypto   WebCrypto
 * @param {Function} deps.fetch
 * @param {() => number} [deps.clock]
 */
export function createConnector({ storage, crypto, fetch: http, clock = () => Date.now() }) {
  /**
   * Step one: the URL to send the user to, and the secret we keep back.
   *
   * @param {string} providerId
   * @param {object} opts
   * @param {string} opts.clientId      for Bluesky this is a URL serving client metadata
   * @param {string} opts.redirectUri
   * @param {object} [opts.config]      per-provider (Mastodon host, Bluesky pds)
   */
  async function begin(providerId, { clientId, redirectUri, config = {} }) {
    const provider = providerFor(providerId);
    if (!provider) throw new Error(`unknown provider: ${providerId}`);

    if (provider.access === 'closed') {
      throw new Error(
        `${provider.label} cannot be connected: ${provider.why}`,
      );
    }
    if (provider.needsBackend) {
      throw new Error(
        `${provider.label} requires a confidential client, which this app cannot be. `
        + 'Do not work around this by embedding a client secret.',
      );
    }

    const { verifier, challenge, method } = await createPkce(crypto);
    const state = randomToken(crypto);
    const endpoints = provider.endpoints(config);

    const url = new URL(endpoints.authorize);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', provider.scopes.join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', method);
    // Reddit hands back a token that expires in an hour and no refresh token
    // unless asked; the same request on most others is harmless.
    if (providerId === 'reddit') url.searchParams.set('duration', 'permanent');

    const { [PENDING]: open = {} } = await storage.get([PENDING]);
    await storage.set({
      [PENDING]: {
        ...open,
        [state]: { providerId, verifier, redirectUri, clientId, config, startedAt: clock() },
      },
    });

    return { url: url.toString(), state };
  }

  /**
   * Step two: the redirect came back. Verify it belongs to us, then exchange.
   *
   * @param {object} callback  { code, state, error }
   */
  async function complete({ code, state, error }) {
    const { [PENDING]: open = {} } = await storage.get([PENDING]);
    const attempt = open[state];

    // Consume the attempt whatever happens next: a state is single-use, and
    // leaving it behind would let a replayed callback try again.
    if (attempt) {
      const { [state]: _gone, ...rest } = open;
      await storage.set({ [PENDING]: rest });
    }

    if (!attempt) {
      throw new Error('this callback does not match any connection this app started');
    }
    if (error) throw new Error(`the provider refused the connection: ${error}`);
    if (!code) throw new Error('the provider returned no authorization code');

    const provider = providerFor(attempt.providerId);
    const endpoints = provider.endpoints(attempt.config);

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: attempt.redirectUri,
      client_id: attempt.clientId,
      code_verifier: attempt.verifier,
    });

    const res = await http(endpoints.token, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(provider.headers || {}),
      },
      body: body.toString(),
    });
    if (!res.ok) {
      // The body of a failed token exchange routinely quotes the code back.
      throw new Error(`token exchange failed: ${new URL(endpoints.token).host} -> ${res.status}`);
    }
    const payload = await res.json();

    return {
      providerId: attempt.providerId,
      config: attempt.config,
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token || null,
      // Absolute, like everything else in this codebase: a reader needs no
      // clock of its own and no idea how long ago the token arrived.
      expiresAt: payload.expires_in ? clock() + payload.expires_in * 1000 : null,
      scope: payload.scope || provider.scopes.join(' '),
      tokenType: payload.token_type || 'Bearer',
    };
  }

  /** Drop attempts the user abandoned, so storage is not a graveyard of secrets. */
  async function sweep(maxAgeMs = 15 * 60 * 1000) {
    const { [PENDING]: open = {} } = await storage.get([PENDING]);
    const now = clock();
    const kept = Object.fromEntries(
      Object.entries(open).filter(([, a]) => now - a.startedAt < maxAgeMs),
    );
    const dropped = Object.keys(open).length - Object.keys(kept).length;
    if (dropped) await storage.set({ [PENDING]: kept });
    return dropped;
  }

  /**
   * Did this person post since `since`?
   *
   * This is the point of the whole module. The gate currently infers publishing
   * by watching for the site's own POST request, which works and is also a
   * guess: it cannot tell a published post from a failed one, and it breaks
   * whenever a site renames an endpoint. Asking the network directly is the
   * difference between "something that looked like a post happened" and "this
   * post exists".
   *
   * Returns null when the provider cannot answer, which is not the same as
   * `false` and must never be rendered as one.
   */
  async function verifyPost(token, since, { dpopProof } = {}) {
    const provider = providerFor(token.providerId);
    if (!provider?.latestPost) return null;
    if (provider.dpop && !dpopProof) {
      throw new Error(
        `${provider.label} needs a DPoP proof for every request; `
        + 'sending a Bearer token would be rejected and would mean this code '
        + 'had misread the token it holds',
      );
    }

    const post = await provider.latestPost({
      token, fetch: http, config: token.config, headers: provider.headers, dpopProof,
    });
    if (!post) return { published: false, post: null };
    return { published: post.at >= since, post };
  }

  return { begin, complete, sweep, verifyPost };
}
