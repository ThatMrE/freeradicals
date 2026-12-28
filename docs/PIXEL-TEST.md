# Testing the phone gate on a Pixel

Write something before the phone is yours again.

Writing it copies the post to the clipboard and opens the composer for whichever
network you pick on the block screen, so you paste and post in that app. Beeper
is optional and stronger where it is set up: with a chat chosen, the message is
sent through it first and a refusal opens nothing.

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

## Why Beeper, and how it is reached

Beeper has no cloud API a phone can call. Its official REST API runs on
`localhost:23373` beside Beeper Desktop and stays bound to `127.0.0.1` unless
you open a tunnel — and Beeper's own docs warn that exposing it "might allow
others to send messages on your behalf".

What works on-device is **Beeper Android's ContentProvider** (`com.beeper.api`).
It is the only documented programmatic send path, needs no network of ours, and
the message goes out as you, through whichever network that chat bridges.

Beeper labels that API **Experimental** and says it is subject to change. So
every call here fails toward "could not confirm" and never toward "you posted".
If Beeper renames a column tomorrow, the gate stops opening rather than opening
for free.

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

**1. Install Beeper and sign in.** The gate can see Beeper's chats only once it
is logged in. Installed-but-not-logged-in returns zero chats, which the settings
screen calls out specifically rather than showing "no chats".

**2. Grant the two OS permissions.** Settings in the app → Enforcement:
- **Usage access** — lets the watcher see which app is in front
- **Display over other apps** — lets the gate cover what you just opened

Neither can be granted from a normal prompt; both live in system Settings, and
the app links straight to the right pages.

**3. Let Free Radicals post through Beeper.** Settings → *Gate the whole phone*
→ the grant button. This asks for Beeper's own two runtime permissions,
`READ_PERMISSION` and `SEND_PERMISSION`. You can deny either; the gate then says
which is missing rather than failing quietly.

**4. Pick a chat.** Post into a note-to-self or a quiet channel unless you want
your reflections arriving in a group thread. **Whatever you choose will receive
every message you write to open your phone.** Choose accordingly.

**5. Turn the gate on.** The toggle refuses to arm without a chosen chat — a
gate with nowhere to post would never open, which is a locked phone, not a
feature.

## Testing it

```
adb shell input keyevent 26     # screen off
adb shell input keyevent 26     # screen on
# unlock as usual -> the gate should appear
```

Write past the minimum length and submit. What should happen:

1. The message goes to your chosen Beeper chat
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
gate closed, asking for something written`, then `Beeper accepted the message,
id=…`.

## If it does not work

| What you see | Why |
|---|---|
| "Beeper is not installed" with Beeper on screen | The `<queries>` entry is what makes Beeper visible on Android 11+. If this happens on a build that has it, Beeper changed its package name. |
| Beeper installed, permitted, no chats | Beeper is not logged in. No permission prompt fixes this. |
| The gate never appears on unlock | The watcher is not running. Check the ongoing notification, then `adb logcat -s FreeRadicals` for `startWatching usageAccess=… overlay=…`. |
| "Beeper did not accept the message" | `insert` returned null, which is Beeper's entire failure signal — there is no reason code. Check Beeper is logged in and the chat still exists. |

## Known limits

- **Text only.** Beeper's provider supports nothing else yet.
- **"Sent" is not "delivered".** Beeper's docs do not say whether an accepted
  message has left the device. The gate claims only that Beeper took it.
- **Confirmation is weak on purpose.** After sending, the gate checks whether
  the newest message in the room is yours with matching text. It deliberately
  does *not* match Beeper's returned `messageId` against the `originalId`
  column, because Beeper never documents those as the same value — and a wrong
  guess there would mean a phone that refuses to unlock after a successful post.
- **A reboot clears the gate** until the app runs once and the watcher restarts.
- **Nothing here is compiled or run outside CI.** No environment this repo is
  worked on from can install the Android SDK, so the emulator smoke test is the
  only behavioural check, and it does not exercise the Beeper path at all —
  Beeper is not installed on the CI emulator. **The Beeper send and the unlock
  trigger are both unverified until you run them on the Pixel.**
