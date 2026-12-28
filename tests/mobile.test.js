import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_SETTINGS, PLATFORMS, createGate, createManualClock, createMemoryStorage,
} from '../core/index.js';
import { blockedAppIds, composeIntent, platformForAppId } from '../mobile/bridge/appIds.js';
import { attachNativeMirror, gateStateFor } from '../mobile/bridge/nativeMirror.js';

/**
 * The iOS and Android halves of the port.
 *
 * What is testable without a device is the seam: the record the shared gate
 * hands to native code, and the registry lookups the block screen renders from.
 * That record is the whole contract — get it wrong and an Android overlay lets
 * a feed through, or an iOS shield never lifts — and it is pure JavaScript, so
 * it can be tested properly here rather than discovered on a phone.
 */

const MIN = 60_000;
const POST = 'Wrote the mobile bridge tests today, which is more interesting than it sounds.';

function harness(settings = {}) {
  const clock = createManualClock(1_700_000_000_000);
  const storage = createMemoryStorage({ settings: { ...DEFAULT_SETTINGS, ...settings } });
  const gate = createGate({ storage, clock, autoClear: true });
  const pushed = [];
  const native = { setGateState: (state) => pushed.push(state) };
  return { clock, gate, native, pushed };
}

test('a locked gate tells native to block, with no expiry', async () => {
  const { gate, native, pushed } = harness();
  await attachNativeMirror(gate, native, 'android');

  assert.equal(pushed.length, 1, 'native must be told the state at startup, not only on change');
  assert.equal(pushed[0].status, 'locked');
  assert.equal(pushed[0].unlockedUntil, 0);
  assert.ok(pushed[0].blockedApps.includes('com.instagram.android'));
});

test('posting pushes an absolute expiry native code can act on alone', async () => {
  const { gate, native, pushed, clock } = harness({ durationMode: 'fixed', unlockMinutes: 5 });
  await attachNativeMirror(gate, native, 'android');

  await gate.submitPost({ text: POST, platformId: 'instagram' });
  const latest = pushed.at(-1);

  assert.equal(latest.status, 'unlocked');
  assert.equal(latest.unlockedUntil, clock() + 5 * MIN,
    'native gets a wall-clock deadline, not a duration to count down');
});

test('an earned window is mirrored at its earned length', async () => {
  const { gate, native, pushed, clock } = harness({ minChars: 25, unlockMinutes: 5, earnPerChars: 50 });
  await attachNativeMirror(gate, native, 'android');

  const long = `${POST} ${'Another clause that pushes this well past the first earned step.'}`;
  await gate.submitPost({ text: long });
  assert.ok(pushed.at(-1).unlockedUntil > clock() + 5 * MIN,
    'the mobile shell must honour the same earned window as the extension');
});

test('a pending post is not treated as an open window', () => {
  // Proof mode: submitted, awaiting publication. Reporting this as open would
  // hand the phone an unbounded window, since pending never expires.
  const state = gateStateFor({
    status: 'pending', endsAt: null, settings: DEFAULT_SETTINGS,
  }, 'android');
  assert.equal(state.unlockedUntil, 0);
  assert.equal(state.status, 'pending');
});

test('an expired window reports as locked', () => {
  const state = gateStateFor({ status: 'locked', endsAt: null, settings: DEFAULT_SETTINGS }, 'ios');
  assert.equal(state.unlockedUntil, 0);
});

test('the native record carries nothing but what native code needs', () => {
  const state = gateStateFor({ status: 'locked', endsAt: null, settings: DEFAULT_SETTINGS }, 'android');
  assert.deepEqual(Object.keys(state).sort(), ['blockedApps', 'status', 'unlockedUntil']);
  // No journal, no post text: what the user wrote never crosses into native
  // storage, where an OS backup could carry it off the device.
  assert.equal(JSON.stringify(state).includes('journal'), false);
});

test('every platform maps to a real Android package and iOS bundle id', () => {
  const android = blockedAppIds(DEFAULT_SETTINGS, 'android');
  const ios = blockedAppIds(DEFAULT_SETTINGS, 'ios');
  assert.equal(android.length, PLATFORMS.length);
  assert.equal(ios.length, PLATFORMS.length);

  for (const id of [...android, ...ios]) {
    // Reverse-DNS with at least two segments. Case matters: X's iOS bundle is
    // still com.atebits.Tweetie2, after the app Twitter acquired in 2010.
    assert.match(id, /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/,
      `"${id}" is not a plausible package name or bundle id`);
  }
  assert.equal(new Set(android).size, android.length, 'duplicate Android package');
});

test('turning a platform off in settings unblocks exactly that app', () => {
  const off = blockedAppIds({ platformOverrides: { instagram: false } }, 'android');
  assert.equal(off.includes('com.instagram.android'), false);
  assert.equal(off.length, PLATFORMS.length - 1);
  // Threads ships from the Instagram team but is a separate app and a separate
  // toggle; disabling one must not disable the other.
  assert.ok(off.includes('com.instagram.barcelona'));
});

test('the blocked list follows settings changes without a restart', async () => {
  const { gate, native, pushed } = harness();
  await attachNativeMirror(gate, native, 'android');

  await gate.updateSettings({ platformOverrides: { tiktok: false } });
  assert.equal(pushed.at(-1).blockedApps.includes('com.zhiliaoapp.musically'), false);
});

test('compose intents are only claimed where a link really exists', () => {
  const x = PLATFORMS.find((p) => p.id === 'x');

  // Each platform gets the link it can actually follow. iOS prefers the custom
  // scheme, which opens the app directly. Android prefers the https composer,
  // which reaches the installed app through its app links and the browser
  // otherwise — a custom scheme reaches neither, which is why this returned
  // null on Android for every network and the hand-off could never fire.
  assert.equal(composeIntent(x, 'hi there', 'ios'), 'twitter://post?message=hi%20there');
  assert.equal(composeIntent(x, 'hi there', 'android'), 'https://x.com/compose/post?text=hi%20there');

  for (const os of ['ios', 'android']) {
    for (const p of PLATFORMS) {
      const intent = composeIntent(p, 'text', os);
      if (intent === null) continue;
      assert.match(intent, /^[a-z][a-z0-9+.-]*:\/\//i, `${p.id} ${os} intent is not a URL`);
      // Not asserted: that the link carries the text. Some cannot — YouTube's
      // composer is studio.youtube.com with no parameter at all — and even the
      // ones that can are free to drop it when the link opens in their app
      // rather than the browser. That is the whole reason the hand-off writes
      // the clipboard first and treats the link as the optional half.
      if (/[?&](text|message)=/.test(intent)) {
        assert.match(intent, /=[^&]+/, `${p.id} ${os} offers an empty parameter`);
      }
    }
  }

  // Facebook and Instagram publish neither, on either platform; inventing one
  // would send the user to a dead link at the worst moment.
  for (const os of ['ios', 'android']) {
    assert.equal(composeIntent(PLATFORMS.find((p) => p.id === 'facebook'), 'x', os), null);
    assert.equal(composeIntent(PLATFORMS.find((p) => p.id === 'instagram'), 'x', os), null);
  }
  assert.equal(composeIntent(null, 'x', 'android'), null, 'no platform means no link');
});

test('iOS and Android get different identifiers where the apps differ', () => {
  const x = PLATFORMS.find((p) => p.id === 'x');
  assert.notEqual(x.mobile.android, x.mobile.ios, 'X ships under different ids per store');
  const yt = PLATFORMS.find((p) => p.id === 'youtube');
  assert.notEqual(yt.mobile.android, yt.mobile.ios);
});

/**
 * The block screen is handed the foreground app's identifier and has to say
 * what it is. Splitting the package name on dots does not do that: it names
 * com.instagram.android "android" and TikTok "musically".
 */
test('a native app identifier resolves to the platform, not to its last path segment', () => {
  for (const platform of PLATFORMS) {
    assert.equal(platformForAppId(platform.mobile.android)?.id, platform.id,
      `${platform.mobile.android} should resolve to ${platform.id}`);
    assert.equal(platformForAppId(platform.mobile.ios)?.id, platform.id,
      `${platform.mobile.ios} should resolve to ${platform.id}`);
  }
});

test('the resolved name is the one a person would use for the app', () => {
  assert.equal(platformForAppId('com.instagram.android').name, 'Instagram');
  assert.equal(platformForAppId('com.zhiliaoapp.musically').name, 'TikTok');
  assert.equal(platformForAppId('com.google.android.youtube').name, 'YouTube');
});

test('an app we do not gate resolves to nothing rather than to a guess', () => {
  for (const unknown of ['com.some.other.app', '', null, undefined]) {
    assert.equal(platformForAppId(unknown), null);
  }
});

/**
 * The failure that looks like success.
 *
 * Native code blocks nothing until the gate pushes it a list. If loading the
 * gate throws, and the push never happens, the watcher sits on an empty list
 * and lets every app through — an app that looks installed, running and
 * correct while enforcing nothing. It has to fail closed.
 */
test('a gate that cannot load still tells native to block everything', async () => {
  const pushes = [];
  const broken = {
    subscribe: () => () => {},
    load: () => Promise.reject(new Error('storage is gone')),
  };

  await attachNativeMirror(broken, { setGateState: (s) => pushes.push(s) })
    .then(() => assert.fail('the rejection should reach the caller'), () => {});

  assert.equal(pushes.length, 1, 'native was told nothing at all');
  assert.equal(pushes[0].status, 'locked');
  assert.equal(pushes[0].unlockedUntil, 0);
  assert.equal(pushes[0].blockedApps.length, PLATFORMS.length, 'it let some apps through');
});

test('the first push happens without waiting for anything to change', async () => {
  const { gate } = harness();
  const pushes = [];
  await attachNativeMirror(gate, { setGateState: (s) => pushes.push(s) });
  assert.ok(pushes.length >= 1, 'a fresh install would leave native with no list at all');
  assert.ok(pushes[0].blockedApps.length > 0);
});

/**
 * The storage adapter against the storage it actually gets.
 *
 * This one shipped wrong and no test here could see it: the adapter was
 * written against AsyncStorage 1.x (multiGet, multiSet, multiRemove) while
 * package.json pins 3.x, where those names do not exist. On a device the first
 * read threw "undefined is not a function", the gate never loaded, nothing was
 * ever saved, and the app looked fine — it just never remembered anything and,
 * before the mirror learned to fail closed, never blocked anything either.
 *
 * A mock would have agreed with the adapter and proved nothing. The installed
 * package's own type declarations are the authority.
 */
test('the storage adapter calls methods AsyncStorage actually has', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const types = join(
    root,
    'mobile/app/node_modules/@react-native-async-storage/async-storage/lib/typescript/AsyncStorage.d.ts',
  );
  if (!existsSync(types)) {
    // The app's dependencies are not installed here; nothing to check against.
    return;
  }

  const declared = new Set(
    [...readFileSync(types, 'utf8').matchAll(/^\s{4}(\w+)\(/gm)].map((m) => m[1]),
  );
  const used = new Set(
    [...readFileSync(join(root, 'mobile/bridge/storage.js'), 'utf8')
      .matchAll(/AsyncStorage\.(\w+)\(/g)].map((m) => m[1]),
  );

  assert.ok(used.size > 0, 'the adapter calls nothing at all, which cannot be right');
  for (const method of used) {
    assert.ok(
      declared.has(method),
      `storage.js calls AsyncStorage.${method}(), which this version does not have `
      + `(it has: ${[...declared].join(', ')})`,
    );
  }
});
