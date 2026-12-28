/**
 * Connecting a Buffer account, and posting through it.
 *
 * This is the app-side wiring: core/connect provides the OAuth flow, the token
 * lifecycle and the GraphQL calls; this hands them a keychain, a CSPRNG and a
 * browser.
 *
 * ## The redirect, which is the awkward part
 *
 * Buffer requires an HTTPS redirect URI — "HTTPS is required, including on
 * localhost" — and its docs never mention custom schemes or loopback. A phone
 * app cannot receive an https:// redirect without help, so:
 *
 *   Buffer  ->  https://free-radicals.netlify.app/oauth/buffer?code=...
 *           ->  freeradicals://oauth/buffer?code=...        (the page bounces)
 *           ->  the app
 *
 * The site is ours, so the bounce page is ours to host; it is in site/.
 *
 * This is safe because of PKCE, and only because of it. The code does travel
 * through a browser tab, but a code without the verifier is useless, and the
 * verifier is generated on the device, stored on the device, and never sent
 * anywhere but Buffer's token endpoint. That is exactly the interception PKCE
 * is designed for — see the note at the top of core/connect/pkce.js.
 *
 * Android App Links and iOS Universal Links would remove the browser hop
 * entirely, letting the https:// URL open the app directly. That needs
 * association files served from the domain and the app's signing fingerprint,
 * so it is documented as the upgrade rather than assumed here: the bounce works
 * on a sideloaded debug build today, and App Links silently falls back to the
 * browser whenever verification has not happened, which is the same path.
 */

import { Linking } from 'react-native';

import {
  channels as listChannels,
  clientFor,
  createPost,
  createConnector,
  createSessions,
  hasClient,
  organizations,
  schedulingFor,
} from '../../../core/connect/index.js';
import { crypto, seed, available as cryptoAvailable } from '../../bridge/crypto.js';
import { secure, available as vaultAvailable } from '../../bridge/secureStorage.js';
import { storage } from '../../bridge/storage.js';

const PROVIDER = 'buffer';
const TOKEN_URL = 'https://auth.buffer.com/token';

/**
 * Registered with Buffer, and matched character for character: "Buffer only
 * redirects to URIs you register in advance and compares them character for
 * character."
 */
export const REDIRECT_URI = 'https://free-radicals.netlify.app/oauth/buffer';

/** Where the bounce page sends the browser. Must match the app's scheme. */
export const APP_CALLBACK = 'freeradicals://oauth/buffer';

const sessions = createSessions({ secure, fetch: (...a) => fetch(...a) });

const connector = () => createConnector({
  storage,
  crypto,
  fetch: (...a) => fetch(...a),
});

/**
 * Whether connecting is possible at all.
 *
 * Three things have to be true, and each failure is worth telling apart: there
 * is no point showing a Connect button that cannot finish.
 */
export function readiness() {
  if (!hasClient(PROVIDER)) {
    return { ready: false, why: 'No Buffer app client is registered yet.' };
  }
  if (!vaultAvailable) {
    return { ready: false, why: 'No secure storage on this device to hold the token.' };
  }
  if (!cryptoAvailable) {
    return { ready: false, why: 'No platform randomness, so the sign-in could not be made safe.' };
  }
  return { ready: true, why: null };
}

/** Open Buffer's consent screen. The reply arrives via the deep link. */
export async function connect() {
  const ready = readiness();
  if (!ready.ready) throw new Error(ready.why);

  // Entropy first: the verifier and state are drawn from it, and PKCE is
  // worthless if either is guessable.
  await seed();

  const { url } = await connector().begin(PROVIDER, {
    clientId: clientFor(PROVIDER),
    redirectUri: REDIRECT_URI,
  });
  await Linking.openURL(url);
}

/**
 * Finish the flow from the deep link the bounce page sent.
 *
 * Returns { connected, organizationId } or throws with something sayable.
 */
export async function finish(incoming) {
  const url = new URL(incoming.replace(/^freeradicals:\/\//, 'https://placeholder/'));
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const error = url.searchParams.get('error');

  // `complete` verifies the state against a pending attempt it started, so a
  // callback this app did not ask for is discarded rather than exchanged.
  const token = await connector().complete({ code, state, error });

  // The organization is needed for every channel query, and asking once at
  // connect time beats asking on every post. Buffer's docs: "Organization IDs
  // and channel lists are good candidates for holding onto."
  const ctx = { fetch: (...a) => fetch(...a), token: token.accessToken };
  const orgs = await organizations(ctx);
  const organizationId = orgs[0]?.id ?? null;

  await sessions.remember(PROVIDER, token, { organizationId });
  return { connected: true, organizationId, organizations: orgs };
}

/** A live access token, refreshed if due. Null when not connected. */
async function token() {
  const session = await sessions.fresh(PROVIDER, {
    tokenUrl: TOKEN_URL,
    clientId: hasClient(PROVIDER) ? clientFor(PROVIDER) : '',
  });
  return session;
}

/** Whether an account is connected, without revealing anything about it. */
export async function status() {
  const session = await sessions.load(PROVIDER);
  if (!session) return { connected: false, organizationId: null };
  return { connected: true, organizationId: session.organizationId };
}

/** The connected channels, for the picker. */
export async function channels() {
  const session = await token();
  if (!session) return [];
  return listChannels(
    { fetch: (...a) => fetch(...a), token: session.accessToken },
    session.organizationId,
  );
}

/**
 * Publish, and say plainly whether it was accepted.
 *
 * Never throws for a refusal: the caller is a gate deciding whether a window
 * was earned, and an exception there is harder to answer honestly than a
 * result. A thrown error from the network still propagates.
 */
export async function post(text, channel) {
  const session = await token();
  if (!session) return { ok: false, message: 'No Buffer account is connected.' };

  return createPost(
    { fetch: (...a) => fetch(...a), token: session.accessToken },
    {
      channelId: typeof channel === 'string' ? channel : channel.id,
      text,
      // A property of the channel, not a preference: the wrong one is refused
      // outright and nothing is created.
      schedulingType: typeof channel === 'string' ? 'automatic' : schedulingFor(channel),
    },
  );
}

/** Forget the account. */
export async function disconnect() {
  await sessions.forget(PROVIDER);
}
