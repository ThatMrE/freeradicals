#!/usr/bin/env bash
#
# Does the app actually block anything?
#
#   tools/android-smoke.sh <freeradicals.apk> <fixture.apk>
#
# Everything up to now proves the app compiles. This proves the thing that
# matters: with both permissions granted, opening a watched app puts the block
# screen over it, and writing a post through that screen lets the app through.
#
# It runs against an emulator (the `smoke` job in
# .github/workflows/android.yml) and needs no human, because the two permissions
# Android otherwise only grants by hand in Settings can be granted with
# `appops` over adb. That is the trick that makes any of this testable
# unattended.
set -euo pipefail

APP_APK="${1:?usage: android-smoke.sh <app.apk> <fixture.apk>}"
FIXTURE_APK="${2:?usage: android-smoke.sh <app.apk> <fixture.apk>}"

APP=com.freeradicals
FIXTURE=com.instagram.android
FIXTURE_ACTIVITY="$FIXTURE/com.freeradicals.fixture.FixtureActivity"
BLOCK_ACTIVITY="$APP/.BlockActivity"
ARTIFACTS="${SMOKE_ARTIFACTS:-smoke-artifacts}"

# Long enough to clear the 25-character minimum and not be filler.
POST='Smoke test post: the gate should open for a few minutes after this one lands.'

mkdir -p "$ARTIFACTS"
failures=0
blocked=0   # whether the block screen ever came up; later checks are vacuous without it

say()  { printf '\n== %s\n' "$*"; }
ok()   { printf '   ok    %s\n' "$*"; }
bad()  { printf '   FAIL  %s\n' "$*"; failures=$((failures + 1)); }
# A check that cannot mean anything yet. Saying "ok" here is how a broken test
# reports success: the first run of this script "passed" three checks after the
# app had failed to start at all.
skip() { printf '   skip  %s\n' "$*"; }
shot() { adb exec-out screencap -p > "$ARTIFACTS/$1.png" 2>/dev/null || true; }

# What is in front. The field has been renamed more than once across Android
# versions, and on API 34 the old grep matched nothing at all — which read as
# "the fixture stayed in front" when the screen said otherwise.
resumed() {
  local out
  out=$(adb shell dumpsys activity activities 2>/dev/null \
    | grep -m1 -E 'mResumedActivity|topResumedActivity|ResumedActivity:' || true)
  [ -n "$out" ] || out=$(adb shell dumpsys window 2>/dev/null | grep -m1 'mCurrentFocus' || true)
  printf '%s' "$out"
}

# An emulator under CI load throws up "isn't responding" dialogs, which sit in
# front of whatever the test is looking at. Clear them before each look.
settle() { adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS > /dev/null 2>&1 || true; }

# Poll rather than sleep: the watcher ticks once a second, so a fixed sleep is
# either flaky or slow.
wait_for_resumed() {
  local want="$1" timeout="${2:-20}" waited=0
  while [ "$waited" -lt "$timeout" ]; do
    resumed | grep -q "$want" && return 0
    sleep 1
    waited=$((waited + 1))
  done
  return 1
}

# uiautomator refuses to dump while the screen is still animating, and it
# leaves the previous dump on the device when it does. Pulling that back is
# worse than no dump at all: it reads as a screen that is no longer there. Clear
# the file first, so a failed dump is an empty artifact rather than a stale one.
dump_ui() {
  rm -f "$ARTIFACTS/$1.xml"
  adb shell rm -f /sdcard/ui.xml > /dev/null 2>&1 || true
  adb shell uiautomator dump /sdcard/ui.xml > /dev/null 2>&1 || true
  adb pull /sdcard/ui.xml "$ARTIFACTS/$1.xml" > /dev/null 2>&1 || true
  [ -s "$ARTIFACTS/$1.xml" ]
}

# Only the text a person could read, not the whole dump: a package name in an
# attribute contains "instagram" whatever is on screen, which is how one check
# first reported a pass over a launcher screenshot.
screen_text() {
  python3 -c '
import html, re, sys
try:
    xml = open(sys.argv[1], encoding="utf-8").read()
except OSError:
    sys.exit(0)
print(" ".join(html.unescape(m) for m in re.findall(r"text=\"([^\"]+)\"", xml)))
' "$ARTIFACTS/$1.xml" 2>/dev/null || true
}

# Tap the middle of the first node whose text contains $1 (case-insensitive).
tap_text() {
  local want="$1" file="$ARTIFACTS/$2.xml"
  local point
  point=$(python3 -c '
import html, re, sys
want, path = sys.argv[1].lower(), sys.argv[2]
xml = open(path, encoding="utf-8").read()
for node in re.finditer(r"<node[^>]*>", xml):
    tag = node.group(0)
    # uiautomator escapes the text attribute, so "Post & open" arrives as
    # "Post &amp; open" and a literal search misses the button entirely.
    text = html.unescape((re.search(r"text=\"([^\"]*)\"", tag) or [None, ""])[1])
    if want in text.lower():
        left, top, right, bottom = map(int, re.search(
            r"bounds=\"\[(\d+),(\d+)\]\[(\d+),(\d+)\]\"", tag).groups())
        print((left + right) // 2, (top + bottom) // 2)
        break
' "$want" "$file" 2>/dev/null) || true
  [ -n "$point" ] || return 1
  # shellcheck disable=SC2086
  adb shell input tap $point
}

# The default dump is the tail of a buffer full of system chatter, which on the
# first run contained not one line about this app. Start from empty.
adb logcat -c || true

say "Installing"
adb install -r -g "$APP_APK" > /dev/null
adb install -r "$FIXTURE_APK" > /dev/null
adb shell pm list packages | grep -q "$APP" && ok "$APP installed"
adb shell pm list packages | grep -q "$FIXTURE" && ok "the fixture installed as $FIXTURE"

# The two grants a user otherwise makes by hand. If these ever stop working
# over adb this test cannot run unattended any more, which is worth finding out
# loudly rather than as a silent pass.
say "Granting what Settings would grant"
adb shell appops set "$APP" GET_USAGE_STATS allow
adb shell appops set "$APP" SYSTEM_ALERT_WINDOW allow
adb shell appops get "$APP" GET_USAGE_STATS | grep -q allow \
  && ok 'usage access granted' || bad 'usage access was not granted'
adb shell appops get "$APP" SYSTEM_ALERT_WINDOW | grep -q allow \
  && ok 'display over other apps granted' || bad 'display over other apps was not granted'

say "Starting the app"
adb shell am start -W -n "$APP/.MainActivity" 2>&1 | sed 's/^/   /'
# React Native has to boot, mirror the gate's state to native, and start the
# watcher. Poll rather than guess how long that takes on a cold emulator.
service_up=0
for _ in $(seq 1 30); do
  if adb shell dumpsys activity services "$APP" | grep -q FeedGateService; then
    service_up=1
    break
  fi
  sleep 1
done
shot 01-app
if [ "$service_up" = 1 ]; then
  ok 'FeedGateService is running'
else
  bad 'FeedGateService never started, so nothing can be blocked'
  printf '   resumed activity: %s\n' "$(resumed)"
  adb logcat -d -s AndroidRuntime:E ReactNativeJS:V ActivityManager:W | tail -30 | sed 's/^/   /'
fi

say "Opening a watched app while the gate is locked"
settle
adb shell am start -n "$FIXTURE_ACTIVITY" > /dev/null
if wait_for_resumed "$BLOCK_ACTIVITY" 30; then
  ok 'the block screen covered the fixture'
  blocked=1
else
  bad "the fixture stayed in front: $(resumed)"
  printf '   what the watcher saw:\n'
  adb logcat -d -s FreeRadicals:V | tail -15 | sed 's/^/     /'
  # The watcher goes quiet for two different reasons — it declined to start,
  # or it started and the usage-stats stream was empty — and the permissions
  # are what separates them. Print them rather than leaving the next person to
  # guess from an absence of log lines.
  printf '   what the app was actually allowed:\n'
  adb shell appops get "$APP" GET_USAGE_STATS 2>&1 | sed 's/^/     /'
  adb shell appops get "$APP" SYSTEM_ALERT_WINDOW 2>&1 | sed 's/^/     /'
fi
sleep 2
shot 02-blocked
dump_ui block-screen || printf '   note: the screen would not dump\n'

settle
say "What it says"
on_screen=$(screen_text block-screen)
if [ "$blocked" = 0 ]; then
  skip 'nothing to read: the block screen never appeared'
else
  case "$(printf '%s' "$on_screen" | tr '[:upper:]' '[:lower:]')" in
    *'post before you scroll'*) ok 'the block screen rendered its own copy' ;;
    *) bad 'the block screen is up but its text did not render' ;;
  esac
  case "$(printf '%s' "$on_screen" | tr '[:upper:]' '[:lower:]')" in
    *instagram*) ok 'it names the app it is blocking' ;;
    *) bad 'it does not name the app it is blocking' ;;
  esac
fi

say "Writing a post through it"
if [ "$blocked" = 0 ]; then
  skip 'no block screen to write into'
else
# `input text` types a character at a time and returns before the view has
# caught up, so wait for the count on screen to stop moving rather than
# guessing a sleep. The first run tapped while 11 characters were still in
# flight.
adb shell input text "${POST// /%s}"
# Typing cannot move the gate by itself, so if the block screen is no longer in
# front, something dismissed it. Report that here, where the logcat still says
# why, rather than leaving it to be inferred from a missing character count.
if ! resumed | grep -q "$BLOCK_ACTIVITY"; then
  bad "the block screen went away while the post was being written: $(resumed)"
  printf '   what the gate and the watcher did:\n'
  adb logcat -d -s FreeRadicals:V ReactNativeJS:V | tail -30 | sed 's/^/     /'
fi
typed=''
for _ in $(seq 1 15); do
  sleep 1
  dump_ui composed || true
  # `set -e` plus `pipefail` makes a no-match grep in an assignment fatal, and a
  # fatal assignment here killed the whole run: no FAIL line, no logcat, no
  # later artifacts, just a shell exit code. A look at the screen must never be
  # able to end the run.
  now=$(grep -o 'text="[0-9]\+ / 25"' "$ARTIFACTS/composed.xml" 2>/dev/null | head -1 || true)
  [ -n "$now" ] && [ "$now" = "$typed" ] && break
  typed="$now"
done
shot 03-written
if [ -n "$typed" ]; then
  count="${typed#text=\"}"
  ok "the composer counted what was typed: ${count%\"}"
else
  bad 'the composer never showed a character count'
  printf '   what was on screen instead: %s\n' "$(screen_text composed)"
  printf '   resumed activity: %s\n' "$(resumed)"
  adb logcat -d -s FreeRadicals:V ReactNativeJS:V AndroidRuntime:E | tail -30 | sed 's/^/     /'
fi

# The soft keyboard covers the bottom of the screen, including the button —
# the first run tapped a letter key at the button's coordinates. ESCAPE hides
# the IME; BACK would reach the activity, which deliberately refuses it.
adb shell input keyevent 111
sleep 2
dump_ui composed || printf '   note: the screen would not dump; the tap below is working blind\n'
if tap_text 'post & open' composed; then
  ok 'tapped the post button'
else
  bad 'could not find the post button on the block screen'
fi
sleep 10
shot 04-after-post
if resumed | grep -q "$BLOCK_ACTIVITY"; then
  bad "the block screen is still up after posting: $(resumed)"
  printf '   what the gate did with the post:\n'
  adb logcat -d -s FreeRadicals:V ReactNativeJS:V | grep -E 'mirror|gate state' | tail -6 | sed 's/^/     /'
else
  ok 'posting dismissed the block screen'
fi
fi

say "Opening the watched app again, inside the window it bought"
if [ "$blocked" = 0 ]; then
  skip 'no window was ever bought'
else
  adb shell am force-stop "$FIXTURE"
  adb shell am start -n "$FIXTURE_ACTIVITY" > /dev/null
  sleep 8
  shot 05-open
  if resumed | grep -q "$BLOCK_ACTIVITY"; then
    bad 'the feed was blocked during an open window'
  else
    ok 'an open window lets the feed through'
  fi
fi

say "Logs"
adb logcat -d > "$ARTIFACTS/logcat.txt" 2>/dev/null || true
adb logcat -d -s AndroidRuntime:E ReactNativeJS:V FreeRadicals:V ActivityManager:I \
  > "$ARTIFACTS/logcat-app.txt" 2>/dev/null || true
if grep -qE 'FATAL EXCEPTION' "$ARTIFACTS/logcat.txt"; then
  bad 'something crashed'
  grep -A15 'FATAL EXCEPTION' "$ARTIFACTS/logcat.txt" | head -25
else
  ok 'no crash in logcat'
fi

printf '\n'
if [ "$failures" -gt 0 ]; then
  printf '%s check(s) failed. Screenshots, the view hierarchy and logcat are in %s\n' \
    "$failures" "$ARTIFACTS"
  exit 1
fi
printf 'The gate blocks a watched app, says what it blocked, and opens when a post buys a window.\n'
