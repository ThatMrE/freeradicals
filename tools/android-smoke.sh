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

say()  { printf '\n== %s\n' "$*"; }
ok()   { printf '   ok    %s\n' "$*"; }
bad()  { printf '   FAIL  %s\n' "$*"; failures=$((failures + 1)); }
shot() { adb exec-out screencap -p > "$ARTIFACTS/$1.png" 2>/dev/null || true; }

resumed() { adb shell dumpsys activity activities | grep -m1 'mResumedActivity' || true; }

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

dump_ui() {
  adb shell uiautomator dump /sdcard/ui.xml > /dev/null 2>&1 || true
  adb pull /sdcard/ui.xml "$ARTIFACTS/$1.xml" > /dev/null 2>&1 || true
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
adb shell am start -W -n "$APP/.MainActivity" > /dev/null
# React Native has to boot, mirror the gate's state to native, and start the
# watcher, before anything can be blocked.
sleep 15
shot 01-app
if adb shell dumpsys activity services "$APP" | grep -q FeedGateService; then
  ok 'FeedGateService is running'
else
  bad 'FeedGateService never started, so nothing can be blocked'
fi

say "Opening a watched app while the gate is locked"
adb shell am start -n "$FIXTURE_ACTIVITY" > /dev/null
if wait_for_resumed "$BLOCK_ACTIVITY" 25; then
  ok 'the block screen covered the fixture'
else
  bad "the fixture stayed in front: $(resumed)"
fi
sleep 2
shot 02-blocked
dump_ui block-screen

say "What it says"
if grep -qi 'post before you scroll' "$ARTIFACTS/block-screen.xml" 2>/dev/null; then
  ok 'the block screen rendered its own copy'
else
  bad 'the block screen is up but its text did not render'
fi
if grep -qi 'instagram' "$ARTIFACTS/block-screen.xml" 2>/dev/null; then
  ok 'it names the app it is blocking'
else
  bad 'it does not name the app it is blocking'
fi

say "Writing a post through it"
adb shell input text "${POST// /%s}"
sleep 2
dump_ui composed
shot 03-written
if tap_text 'post & open' composed; then
  ok 'tapped the post button'
else
  bad 'could not find the post button on the block screen'
fi
sleep 8
shot 04-after-post
if resumed | grep -q "$BLOCK_ACTIVITY"; then
  bad "the block screen is still up after posting: $(resumed)"
else
  ok 'posting dismissed the block screen'
fi

say "Opening the watched app again, inside the window it bought"
adb shell am force-stop "$FIXTURE"
adb shell am start -n "$FIXTURE_ACTIVITY" > /dev/null
sleep 8
shot 05-open
if resumed | grep -q "$BLOCK_ACTIVITY"; then
  bad 'the feed was blocked during an open window'
else
  ok 'an open window lets the feed through'
fi

say "Logs"
adb logcat -d -t 600 > "$ARTIFACTS/logcat.txt" 2>/dev/null || true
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
