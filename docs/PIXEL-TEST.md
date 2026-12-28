# Testing the phone gate on a Pixel

Write something before the phone is yours again.

Writing it copies the post to the clipboard and opens the composer for whichever
network you pick on the block screen, so you paste and post in that app. Buffer
is optional and stronger where it is connected: with a channel chosen, the post
goes to Buffer first and a refusal opens nothing.

## What this actually does, and what it cannot

**It cannot gate your lock screen.** No Android app can put anything in front of
the keyguard. The PIN, pattern and fingerprint are system UI; there is no API,
permission or role that lets an app precede them. Anything claiming otherwise is
a device-owner kiosk build or a custom ROM, not an app you sideload.

**It takes the moment immediately after.** `ACTION_USER_PRESENT` fires the
instant the keyguard is dismissed, and the gate launches there. In practice you
unlock and the gate is what you are looking at — roughly a blink later, not
before.

**It covers the home screen too.** The watcher already polls the foreground app
once a second. With the phone gate on and closed, *every* app counts, launcher
included, so pressing home puts the gate back within about a second.

That one second is the honest cost. The app is deliberately not a launcher:
claiming the HOME role would mean shipping a real home screen, and a half-built
one leaves you with no usable launcher the moment the gate opens. A one-second
re-cover is a better trade than a phone you cannot use.

## Why Buffer, and how it is reached

Buffer publishes to your own social accounts over plain HTTPS, which makes it
the first posting path here that works the same on a Pixel and an iPhone. It
replaced a Beeper integration that only ever worked on Android, through a
ContentProvider with no iOS equivalent.

It also fits the one hard rule in `core/connect/`: no client secrets, ever.
Buffer's docs say public clients "authenticate with the `code_verifier` alone
and must **not** send a `client_secret`", with auth-code + PKCE "required for
all Buffer OAuth clients". So there is no backend and nothing secret shipped in
the app.

The access token is held in **EncryptedSharedPreferences**, with its master key
in the Android keystore — not in ordinary preferences, which are a plaintext
file. If that store cannot be opened the app refuses to hold a token rather
than falling back to cleartext.

**Posts go to Buffer's queue**, at the channel's next scheduled slot. Buffer's
docs mention sharing "now" in prose but publish no value for it, so that is not
guessed. A queued post is still a real commitment.

## Install

1. Download the APK from the latest green **Android** run on this branch —
   artifact `freeradicals-android-<sha>`, job **APK**. It is arm-only
   (`arm64-v8a,armeabi-v7a`), which is what a Pixel is, and it is a *release*
   build, so the JS is bundled and no laptop is needed.
2. Unzip, then `adb install app-release.apk`, or copy it over and tap it with
   "install unknown apps" allowed for whatever you open it from.

It is signed with the repository's debug keystore. Fine for your own phone;
Play will never accept it.

## Set up, in this order

**1. Grant the two OS permissions.** Settings in the app → Enforcement:
- **Usage access** — lets the watcher see which app is in front
- **Display over other apps** — lets the gate cover what you just opened

Neither can be granted from a normal prompt; both live in system Settings, and
the app links straight to the right pages.

**2. Connect Buffer (optional).** Settings → *Gate the whole phone* → **Connect
a Buffer account**. This opens Buffer's consent screen in the browser. When you
approve, Buffer redirects to `free-radicals.netlify.app/oauth/buffer`, which
bounces straight back into the app with the result.

That hop through the browser exists because Buffer requires an HTTPS redirect
and documents no custom scheme. It is safe because of PKCE: the code that
crosses the browser is useless without the verifier, which never leaves the
phone.

If the button instead says no client is registered, that is expected until
someone registers a public app client with Buffer and puts its id in
`core/connect/clients.js`. The gate still works without it — you just buy the
window with having written rather than with a published post.

**3. Pick a channel.** **Whatever you choose will receive every post you write
to open your phone.** Choose accordingly. A channel marked *reminder only*
(an Instagram personal profile, a Facebook group) does not publish by itself:
Buffer sends you a reminder and you post by hand, so the gate's promise there
is weaker and the list says so.

**4. Turn the gate on.** Unlike the Beeper version, the toggle does **not**
require a posting target. Requiring one meant anybody without it could not gate
their phone at all.

## Testing it

```
adb shell input keyevent 26     # screen off
adb shell input keyevent 26     # screen on
# unlock as usual -> the gate should appear
```

Write past the minimum length and submit. What should happen:

1. The post goes to your chosen Buffer channel, if one is connected
2. Only then does the window open
3. The gate closes and you are on your home screen

Then press home inside the window: the phone behaves normally until the window
expires, after which home is gated again within about a second.

To watch it work:

```
adb logcat -s FreeRadicals
```

Expect `device gate armed, waiting for an unlock`, then on unlock either
`unlocked with a window still open, letting it through` or `unlocked with the
gate closed, asking for something written`.

## If it does not work

| What you see | Why |
|---|---|
| The Connect button says no client is registered | Expected until a public Buffer app client exists and its id is in `core/connect/clients.js`. |
| The browser opens Buffer but nothing comes back | The bounce page could not reach the app. Check the app is installed and `freeradicals://` is claimed; the page shows a manual **Open Free Radicals** button when the automatic hop fails. |
| The gate never appears on unlock | The watcher is not running. Check the ongoing notification, then `adb logcat -s FreeRadicals` for `startWatching usageAccess=… overlay=…`. |
| "Buffer did not accept the post" | Buffer's own message says why — a paused queue, a channel that wants reminder scheduling, or a post over that network's character limit. |
| Connected yesterday, now asks to reconnect | The refresh token is single-use and rotates. A grant revoked at Buffer's end, or an interrupted refresh, ends the connection rather than retrying forever. |

## Known limits

- **Text only.** No image upload yet; Buffer's API takes media only as a public
  URL, which this has nowhere to put.
- **"Accepted" is not "published".** A queued post goes out at the channel's
  next slot, and a *reminder only* channel never publishes by itself. The gate
  claims the post was accepted, which is all it can honestly claim.
- **A reboot clears the gate** until the app runs once and the watcher restarts.
- **Nothing here is compiled or run outside CI.** No environment this repo is
  worked on from can install the Android SDK, so the emulator smoke test is the
  only behavioural check, and it does not touch the Buffer path at all — there
  is no Buffer account on the CI emulator. **The OAuth round trip, the posting
  call and the unlock trigger are all unverified until you run them on the
  Pixel.**
