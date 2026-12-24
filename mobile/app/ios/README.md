# iOS

`FreeRadicals.xcodeproj` holds four targets: the app, and the three Screen Time
extensions the gate needs. They were added with the `xcodeproj` gem the repo
already depends on, not by hand — see "How this was wired", below.

## Why not an overlay, like Android

No third-party app may draw over another on iOS. This is not a limitation to
work around later; it is the platform. Screen Time is the supported path and the
only one that will pass review.

## The three extensions, and why there are three

| Target | Extension point | Does |
|---|---|---|
| `ShieldConfiguration` | `com.apple.ManagedSettingsUI.shield-configuration-service` | Draws the shield |
| `ShieldAction` | `com.apple.ManagedSettings.shield-action-service` | Handles its two buttons |
| `DeviceActivityMonitor` | `com.apple.deviceactivity.monitor-extension` | Puts the shield back on time |

Drawing the shield and handling its buttons are **two different extension
points**, and an app extension declares exactly one `NSExtensionPointIdentifier`.
So they cannot share a target, however natural it looks to keep two small files
together. An earlier version of this file said to put both in one target named
`ShieldAction`; that would not have worked.

Those three identifier strings are the most unforgiving part of the whole port.
Each is load-bearing, none of them fails at build time, and the two plausible
wrong answers — the `ManagedSettingsUI` prefix on the *action* extension, and
dropping `-extension` from the monitor — are both rejected by App Store Connect
with ITMS-90349 after a clean build. `tests/ios.test.js` pins all three.

## The flow

1. The app asks for Family Controls authorization and presents
   `FamilyActivityPicker`. The chosen apps come back as opaque tokens, which is
   why the shared platform registry only *seeds* the picker on iOS rather than
   being applied directly the way Android applies package names.
2. `GateBridge.setGateState` raises `ManagedSettingsStore.shield.applications`
   when the gate shuts, and schedules a `DeviceActivity` interval when it opens.
3. The shield appears. `ShieldConfiguration` draws it; `ShieldAction` returns
   `.defer` on the primary button, which sends the user into the app where the
   composer is waiting. An extension cannot host a compose box.
4. Publishing opens the window. When it ends, iOS wakes
   `GateMonitorExtension.intervalDidEnd` with no app and no JavaScript running,
   and the shield goes straight back up. That is what makes the timer honest.

## The App Group is not optional on any target

All four targets carry `group.com.freeradicals` and
`com.apple.developer.family-controls`. The extensions are separate processes;
the App Group is the only place they read the same gate state.

Miss it on one target and nothing fails at build time, nothing fails in the
simulator, and the shield sticks up forever on a real device. The entitlements
are per-target files (`<Target>/<Target>.entitlements`), each referenced by that
target's `CODE_SIGN_ENTITLEMENTS`. The app's own file existed for a while
without any build setting pointing at it, which is the same bug one level up;
`tests/ios.test.js` now asserts the reference, not just the file.

## Family Controls

Screen Time needs the `com.apple.developer.family-controls` entitlement, which
Apple grants on request. Signing fails without it. Request it before the app is
otherwise ready — it is a review, not a checkbox.

## What has not been verified

The project was assembled and checked on Linux. **Nothing here has been
compiled.** `xcodeproj` reopens the project, every target resolves, every source
path exists and every plist parses, but no `xcodebuild` has run and no device
has shown a shield.

Still to confirm on a Mac, in this order:

1. `xcodebuild -list -project FreeRadicals.xcodeproj` shows all four targets.
2. The app builds, and the three `.appex` bundles land in `PlugIns/`.
3. Deployment target. The project is at **iOS 15.1**, and parts of
   `GateBridge.swift` look newer than that — `AuthorizationCenter`'s
   `requestAuthorization(for:)` and SwiftUI's two-parameter `onChange(of:)` in
   particular. Expect to raise the app's target or add availability guards.
4. A device, not the simulator. The App Group and Family Controls only really
   answer on hardware.

## How this was wired

`tools/ios/add-extension-targets.rb` is the script that added the targets. It is
idempotent — it skips a target that already exists — so it can be re-run after a
merge mangles the project file, and it is a readable record of what was done.
Adding a target by hand-editing `project.pbxproj` is still a bad idea; using the
library that CocoaPods uses to parse the same format is not the same thing.
