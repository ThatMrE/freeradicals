# Free Radicals

[![CI](https://github.com/ThatMrE/freeradicals/actions/workflows/ci.yml/badge.svg)](https://github.com/ThatMrE/freeradicals/actions/workflows/ci.yml)

**Live:** [free-radicals.netlify.app](https://free-radicals.netlify.app)

**Social feeds stay closed until you publish something.** Writing a post buys
you a timed window. When the timer hits zero the feed closes, and the next
window costs another post.

How long a window? That depends on how much you wrote. Clearing the minimum
buys the base five minutes; every 50 characters beyond it buys another minute,
up to twenty. The block screen shows the clock climbing as you type, so you can
see the trade while you are making it.

Produce before you consume.

![The block screen on x.com/home](docs/block-screen.png)

A Chrome extension, plus a shared core designed so the same gate can run as a
mobile overlay — see [the port guide](mobile/README.md).

## The rule

```
locked ──► write something real ──► post ──► you earned 7:00 ──► locked
   ▲                │                                               │
   │                └── 25 chars → 5:00    175 chars → 8:00          │
   └──────────────────── and the next window costs another post ─────┘
```

Prefer a flat allowance? Switch the window length to **Fixed** in settings and
every post buys the same five minutes.

## Install

**Browser.** Nothing to build — the repository *is* the unpacked extension.

1. `chrome://extensions` → turn on **Developer mode**
2. **Load unpacked** → select this folder
3. Open `x.com/home`

Chrome 111+. Packaged zips for Chrome, Edge and Firefox are on
[the site](https://free-radicals.netlify.app/#install).

**Android.** CI builds a sideloadable APK on every push and publishes it as a
rolling [pre-release](https://github.com/ThatMrE/freeradicals/releases) — arm64
and armeabi, debug-signed, so it installs on your own phone and Play would
never accept it. To gate the whole phone, see
[docs/PIXEL-TEST.md](docs/PIXEL-TEST.md).

**iOS.** Not installable from here. Screen Time needs Apple's Family Controls
entitlement, granted on request, and a Mac to build on. Nothing in the port has
been compiled — see [mobile/app/ios/README.md](mobile/app/ios/README.md).

## What it gates

X, Facebook, Instagram, LinkedIn, Reddit, YouTube, TikTok, Threads, Bluesky and
Mastodon — each one toggleable in settings.

It is deliberately not a blanket ban on the site. `reddit.com/` is blocked;
a thread you chose to open is not. YouTube's home page is blocked; a video you
searched for plays, minus the recommendation rail. Your DMs and your own profile
stay reachable. The target is the infinite feed, not the network.

## What counts as a post

By default: 25 characters that are not filler, and not something you have posted
in the last 25 entries. Casing and spacing changes do not make a repeat new.

That is the honest default — the extension takes your word that you published
it, and puts the text on your clipboard and the site's composer one click away.

If you want the stricter version, turn on **require proof of publishing**: the
timer then starts when your post is actually seen going out to the network, not
when you press the button. It works by watching for the request a successful
post makes, so it is only as durable as those private endpoints — there is a
90-second escape hatch for when a network changes one, and it is off by default.
Details in [docs/PRIVACY.md](docs/PRIVACY.md).

## Settings

| | Default |
| --- | --- |
| Window length | Earned by length (or Fixed) |
| Base window | 5 minutes |
| Minimum post | 25 characters |
| Earn a step every | 50 characters |
| Each step is worth | 1 minute |
| Never longer than | 20 minutes |
| Warn near the end | last 60 seconds |
| Require proof of publishing | off |
| Help me publish it | on |
| Refuse repeats | on, last 25 posts |

## Privacy

No server, no account, no analytics, no network requests of its own. Everything
lives in your browser profile, and the options page will export or delete it.
Full detail: [docs/PRIVACY.md](docs/PRIVACY.md).

## Mobile

`mobile/app/` is a React Native app over the same `core/` gate as the
extension: the same rules, the same block screen, the same earned window. That
works because a window is stored as an absolute timestamp — native code gets
one number and needs no running JavaScript, which is why the port needed no new
gate logic at all.

### Gating feed apps

- **Android** does what the extension does: `UsageStatsManager` to see the
  foreground app, then the block screen over it. Wired end to end, and CI
  builds and smoke-tests it on an emulator.
- **iOS cannot overlay another app, ever.** The supported route is Screen Time
  — FamilyControls to authorize, ManagedSettings to raise a shield,
  DeviceActivity to put it back when a window ends. Three extension targets,
  added by `tools/ios/add-extension-targets.rb` rather than by hand.

### Gating the whole phone

Both platforms can gate the phone itself rather than just feed apps, and they
do it with different strength. **Neither can sit in front of the passcode** —
nothing precedes it on either OS — so both land the moment the phone is
unlocked.

| | Android | iOS |
| --- | --- | --- |
| How it covers | Overlay, re-covering in about a second | Screen Time shield over every app and web category |
| Reaches the home screen | Yes | Yes, except Screen Time's *Always Allowed* |
| What buys the window | Having written — or, with a Buffer channel connected, a post Buffer accepted | The same |
| Gates the unlock itself | No | No |

**Both platforms hand the post off.** Writing it puts the text on the clipboard
and opens the composer for whichever network you picked, so the post goes out as
you, in that network's own app. The link is the optional half: networks drop a
prefilled `text` parameter when it opens in their app rather than the browser,
and YouTube's composer takes no parameter at all. The clipboard is what actually
survives the hand-off, so it is written first and unconditionally.

**Either platform can also publish through Buffer**, where an account is
connected. That is the stronger version of this: Buffer first, window second,
and a refused post opens nothing. It stays optional, because requiring it would
mean someone who has not connected an account could not open their own phone at
all.

This replaced a Beeper integration, and the reason is worth recording. Beeper
bridges chat, and posting into a chat was always a stand-in for publishing.
More to the point, its only documented on-device send path was an Android
ContentProvider, so iOS could not use it: the two platforms made different
promises and the UI had to say so. Buffer is plain HTTPS, so both platforms now
post the same way.

Buffer also fits the one hard rule in `core/connect/`. Its docs say public
clients "authenticate with the `code_verifier` alone and must **not** send a
`client_secret`", with auth-code + PKCE "required for all Buffer OAuth
clients" — which is exactly what this repo already does, and why no backend and
no shipped secret are involved.

Posts go to Buffer's queue (`addToQueue`). Buffer's prose mentions sharing
"now" but publishes no enum value for it, and a guessed enum is a runtime
failure on someone else's account, so that is not guessed. A queued post is
still a real commitment: it was accepted and it will go out.

The iOS shield is broad rather than total: apps in *Always Allowed* escape a
category shield. That gap is also the escape hatch — Free Radicals belongs
there, or the gate can shield the only app that lifts it, and a shield's button
cannot open an app.

Full guides: [mobile/README.md](mobile/README.md),
[mobile/app/ios/README.md](mobile/app/ios/README.md),
[docs/PIXEL-TEST.md](docs/PIXEL-TEST.md).

## Architecture

The rules live in `core/` and import nothing — no DOM, no `chrome.*`, no React
Native. A test fails the build if that changes. Two shells sit on top of the
same gate:

- `extension/` is the browser extension: Chrome, Edge, and Firefox from one
  tree, plus a Safari-ready package. The service worker is the only writer.
  Tabs, the popup, and the options page read `chrome.storage` and re-render.
- `mobile/` is the React Native app. Android watches the foreground app and
  draws the block screen over it. iOS cannot overlay another app, so it uses
  Screen Time instead. Native code only needs the window's end timestamp.

An open window is `{ startedAt, endsAt, durationMs }`, priced once when the
post is submitted. Nothing counts down, so a killed service worker, a tab that
was asleep, and a phone with no JavaScript running all give the same answer.
Blocking is one attribute on `<html>` plus a stylesheet — feeds re-render too
fast for DOM surgery to win.

Adding a network is one record in `core/platforms.js` and `npm run build`.
The longer version, including the state machine and what the obvious cheats
do, is [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Development

The unpacked extension needs no build. These commands are for tests, store
packages, and the landing page Netlify publishes.

```bash
npm ci                # dev dependencies only; the extension itself ships none
npm test              # unit tests
npm run test:e2e      # loads the extension into real Chromium and drives it
npm run build         # manifests, icons, and a package per browser
npm run build:site    # what Netlify runs: packages, privacy page, downloads
npm run preflight     # everything, in the order CI runs it
```

`npm run preflight` is the gate before anything ships. It regenerates and
diffs the files derived from `core/platforms.js`, runs the unit tests, builds
every store package, drives the **built package** through a real browser, runs
AMO's linter over the Firefox build, and dry-runs each store deployer. A check
it could not run — Edge on a machine without Edge — is reported as skipped, and
it says plainly that a skip is not a pass.

## Shipping

Four browser targets are built from one source tree; the Firefox manifest
genuinely differs (event page instead of a service worker, an add-on id, a
data-collection declaration, a version floor). Packages are byte-reproducible,
so the artifact in a release can be checked against the one that passed CI.

```bash
git tag v0.2.0 && git push origin v0.2.0
```

That runs the full preflight against the exact artifacts, then submits to every
store it has credentials for — Chrome (v2 API), Edge, and AMO. Stores without
credentials are skipped rather than failing the release. Safari gets a
converter-ready tree; iOS and Android have a complete Fastlane pipeline and a
readiness gate that checks the app's substance — native module registered,
permissions declared, SDK levels current — and reports exactly what is left.

The full method, per store — endpoints, credentials, review gotchas, and the
2026 SDK deadlines — is in [docs/RELEASING.md](docs/RELEASING.md). The two
submissions themselves, listing copy and assets included, are
[docs/CHROME-WEB-STORE.md](docs/CHROME-WEB-STORE.md) and
[docs/GOOGLE-PLAY.md](docs/GOOGLE-PLAY.md); what gets pasted into each console
lives in `store/`, and `npm run store:assets` redraws every image in it.

The e2e test is the one that matters: it stubs `x.com`, confirms the feed is
blocked on arrival, posts through the popup, watches the feed open, expires the
window, confirms it slams shut and refuses the same text again, then checks
that a longer post earns a longer window and that fixed mode ignores length.

Adding a network is one record in `core/platforms.js` and a rebuild —
see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Limits, stated plainly

You can disable this extension in about three clicks, and that is on purpose.
It is a speed bump between the reflex and the feed, not a lock. A tool that
fights its owner gets uninstalled by the end of the week.

## License

[MIT](LICENSE). Copyright 2026 Elliot Roth.
