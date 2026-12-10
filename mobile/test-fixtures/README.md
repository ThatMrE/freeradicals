# Test fixtures

## fakefeed

A stand-in for a social app. One activity, one label, no network and no
dependencies — its entire purpose is to claim the package name
`com.instagram.android` so that `tools/android-smoke.sh` can watch the gate
cover it on an emulator.

The extension's end-to-end test stubs `x.com` the same way, for the same
reason: the gate matches on identity, so a test only has to be at the right
address, and it should say on its own face that it is not the real thing. This
one does.

```bash
cd mobile/test-fixtures/fakefeed && gradle assembleDebug
```

It is never shipped, never published, and never installed on a real phone.
