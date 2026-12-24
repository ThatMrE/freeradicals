# Connecting social accounts

The gate decides whether you posted by watching for the site's own publish
request — `POST /i/api/graphql/.../CreateTweet` and nine more like it, in
`core/platforms.js`. That works, and it is a guess. It cannot tell a published
post from one the server rejected, it sees nothing at all on a native app, and
it breaks the day a site renames an endpoint.

`core/connect/` is the other way to answer the question: connect the account and
ask the network. "You posted" stops being an inference and becomes a record with
an id and a timestamp.

## Before you build a Connect button: what these networks actually allow

This is the part that matters, and it is a fact about platform policy rather
than about this code. The gate watches ten networks. **Three** of them let an
ordinary person connect an ordinary account for free.

| Network | Status | Why |
|---|---|---|
| Mastodon | **open** | Open OAuth on every instance. The app registers itself; no review, no portal. |
| Reddit | **open** | Installed-app OAuth, no client secret, free for non-commercial use. |
| Bluesky | **open** | AT Protocol OAuth. No registration at all — the client id *is* a URL serving client metadata. |
| X | metered | OAuth works, but the free tier closed in February 2026 and reads are billed per call. Verifying every post costs money. |
| YouTube | gated | Google OAuth works; the Data API needs a quota grant and the app needs Google verification to leave testing mode. |
| LinkedIn | gated | Reading a member's own posts needs partner-programme approval. The open scopes are profile and email. |
| TikTok | gated | The Content Posting API is sandboxed until audited, and a sandboxed app can only touch the developer's own accounts. |
| Threads | gated | The API can read a user's own posts, but needs Meta app review and Instagram's business plumbing. |
| Instagram | **closed** | The Basic Display API shut down on 4 December 2024 and nothing replaced it for personal accounts. The successor covers Business and Creator accounts only, after Meta review. For most people there is no path. |
| Facebook | **closed** | Reading and publishing are scoped to Pages. A personal timeline is not reachable by any app. |

`connectable()` returns only the `open` three. The rest are described
faithfully — the endpoints and scopes are right — but they are not offered,
because a Connect button that cannot complete is worse than no button.
`unconnectable()` returns them with the reason, so the UI can explain instead of
hiding.

Verified December 2026. Platform policy moves; re-check before trusting the
table. The three `open` ones are the ones unlikely to change, because they are
open by design rather than by current commercial mood.

## Adding a provider

A provider is a plain object in `core/connect/providers.js`. Nothing in
`flow.js` knows any provider by name, so this is the whole job:

```js
{
  id: 'matches a platform id in core/platforms.js',
  label: 'Shown in the UI',
  access: 'open' | 'metered' | 'gated' | 'closed',
  why: 'one sentence someone can act on',
  scopes: ['read:whatever'],
  endpoints: (config) => ({ authorize: '…', token: '…' }),
  async latestPost(ctx) {
    // -> { id, at (epoch ms), text } or null
  },
}
```

`latestPost` is required for `access: 'open'` — a test enforces it. A provider
offered as connectable that cannot answer the one question the gate asks is not
connectable.

## Three refusals, and why none of them is a warning

**No client secrets.** Every flow is authorization-code + PKCE with a public
client. An extension and a phone app cannot keep a secret; anything shipped to
the device is readable by whoever has the device. Providers needing a
confidential client are marked `needsBackend` and `begin()` throws. The only way
to make that refusal go away on a device is to embed a secret, and an embedded
secret is a published secret.

**No Bearer token to a DPoP provider.** Bluesky binds every token to a
per-session key; the header reads `DPoP <token>`, not `Bearer <token>`. Sending
a Bearer-shaped request would be rejected — and would mean this code had
misunderstood the token it holds. `verifyPost` throws until given a signer.

**No callback that cannot be tied to a request we made.** `state` is generated
per attempt, stored, and compared. It is consumed on the way in whatever happens
next, so a replayed callback finds nothing.

Credentials never reach a log or an error message. A failed token exchange
reports the host and status only, because token endpoints routinely quote the
code back in the error body.

## The redirect problem, which is not solved here

Neither shell has a working callback target yet:

- **The marketing site cannot be one.** `netlify.toml` sets
  `default-src 'none'` with no `script-src`, so no JavaScript runs on
  free-radicals.netlify.app at all. A callback handler there would need the CSP
  opened up, which is a worse trade than it sounds for a static brochure site.
  It *can* serve Bluesky's `client-metadata.json`, since that is a static file.
- **The extension** should use `chrome.identity.launchWebAuthFlow` and its own
  `https://<extension-id>.chromiumapp.org/` redirect, which never touches the
  network.
- **The app** needs a custom scheme or an App Link / Universal Link, registered
  in the Android manifest and the iOS `Info.plist`.

## What is not built

- The UI. No Connect button exists in either shell.
- The DPoP signer Bluesky needs. `verifyPost` refuses rather than pretending.
- Mastodon's self-registration call. `endpoints().register` names it; nothing
  calls it yet.
- Token refresh. `expiresAt` is recorded; nothing acts on it.
- **Storing tokens safely.** This is the big one. An access token for a social
  account is a credential with real reach, and `chrome.storage.local` is not a
  keychain — any code in the extension can read it, and so can anyone with the
  unlocked device. Before shipping a Connect button, this needs Android's
  EncryptedSharedPreferences, the iOS Keychain, and a clear-eyed answer for the
  browser. Verifying a post is a small feature; holding someone's social
  credentials to do it is not a small responsibility.
