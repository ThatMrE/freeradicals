/**
 * Public OAuth client ids.
 *
 * ## Why these can live in the repo
 *
 * A public client's id is not a secret. It identifies the app on a consent
 * screen; it authorizes nothing on its own. Buffer's own docs: "Public clients
 * ... receive only a `client_id` and authenticate using PKCE alone." The thing
 * that proves a token request came from the device that started the flow is
 * the PKCE verifier, which is generated per attempt and never leaves the
 * device.
 *
 * So this file is safe to commit, and a `client_secret` still is not — see the
 * note at the top of providers.js. If a provider ever needs one, it is marked
 * `needsBackend` and refused instead.
 *
 * ## One client, many accounts
 *
 * One registered client serves everyone who installs the app. Each person
 * authorizes their own Buffer account through it and their tokens stay on
 * their own device, in the keystore or keychain. Nothing is shared between
 * users, and this project holds no one's credentials.
 */

/**
 * Buffer's app client id.
 *
 * Empty until someone registers the app client, which is a human step: Buffer,
 * Settings → API → App Clients, choosing **public** ("when your code ships to
 * the user, as it does for mobile, desktop and single-page apps") and
 * registering the redirect URIs listed in docs/CONNECTING-ACCOUNTS.md.
 *
 * It is empty rather than a plausible-looking placeholder on purpose: a fake
 * id would send someone through a consent screen that fails at the end with an
 * opaque OAuth error. `clientFor` refuses up front and says what to do.
 */
export const CLIENT_IDS = {
  buffer: '',
};

/**
 * The client id for a provider, or a refusal that explains itself.
 *
 * Callers should check `hasClient` before offering a Connect button, so the UI
 * can say "not set up yet" instead of presenting a button that throws.
 */
export function clientFor(providerId) {
  const id = CLIENT_IDS[providerId];
  if (!id) {
    throw new Error(
      `no OAuth client registered for ${providerId}. `
      + 'Register a public app client with the provider and put its id in '
      + 'core/connect/clients.js — see docs/CONNECTING-ACCOUNTS.md.',
    );
  }
  return id;
}

/** Whether a provider can be connected at all yet. */
export function hasClient(providerId) {
  return Boolean(CLIENT_IDS[providerId]);
}
