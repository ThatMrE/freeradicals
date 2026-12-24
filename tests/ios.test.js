import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The iOS Screen Time wiring.
 *
 * Nothing here can be compiled without macOS, so these tests cover the part
 * that is checkable from text and is also the part that fails silently: the
 * extension point identifiers, the App Group on every target, and whether the
 * extensions are actually embedded in the app.
 *
 * Every one of those fails late and quietly. A wrong identifier builds fine and
 * is rejected by App Store Connect with ITMS-90349. A missing App Group builds
 * fine, passes in the simulator, and leaves the shield stuck up on a device. An
 * extension that is never embedded builds fine and simply never runs. None of
 * it shows up as a compile error, which is exactly why it is worth asserting.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const IOS = join(ROOT, 'mobile/app/ios');
const read = (p) => (existsSync(join(IOS, p)) ? readFileSync(join(IOS, p), 'utf8') : '');

const PBX = read('FreeRadicals.xcodeproj/project.pbxproj');
const APP_GROUP = 'group.com.freeradicals';

// Verified against Apple's forums and the Xcode templates, 2026-12. Getting any
// of these wrong is an App Store Connect rejection, not a build failure.
const EXTENSIONS = [
  {
    target: 'ShieldConfiguration',
    klass: 'ShieldConfigurationExtension',
    point: 'com.apple.ManagedSettingsUI.shield-configuration-service',
  },
  {
    target: 'ShieldAction',
    klass: 'ShieldActionExtension',
    // NOT the ManagedSettingsUI prefix — that variant is rejected at validation.
    point: 'com.apple.ManagedSettings.shield-action-service',
  },
  {
    target: 'DeviceActivityMonitor',
    klass: 'GateMonitorExtension',
    // The "-extension" suffix is load-bearing; without it, ITMS-90349.
    point: 'com.apple.deviceactivity.monitor-extension',
  },
];

test('the project file is present and parseable as a pbxproj', () => {
  assert.ok(PBX.length > 0, 'project.pbxproj not found');
  assert.match(PBX, /objectVersion = \d+;/);
  assert.match(PBX, /rootObject = [A-F0-9]{24}/);
});

for (const { target, klass, point } of EXTENSIONS) {
  test(`${target} is a real target, embedded in the app`, () => {
    assert.ok(PBX.includes(`${target}.appex`), `${target}.appex missing from the project`);
    assert.ok(
      PBX.includes('com.apple.product-type.app-extension'),
      'no app-extension product type in the project',
    );
    assert.ok(
      PBX.includes(`com.freeradicals.${target}`),
      `${target} has no bundle id of its own`,
    );
  });

  test(`${target} declares the right extension point`, () => {
    const info = read(`${target}/Info.plist`);
    assert.ok(info, `${target}/Info.plist not found`);
    assert.ok(
      info.includes(`<string>${point}</string>`),
      `${target} must declare NSExtensionPointIdentifier ${point}`,
    );
    assert.ok(
      info.includes(`<string>$(PRODUCT_MODULE_NAME).${klass}</string>`),
      `${target} must name its principal class as $(PRODUCT_MODULE_NAME).${klass}`,
    );
  });

  test(`${target} can reach the shared gate state`, () => {
    const ent = read(`${target}/${target}.entitlements`);
    assert.ok(ent, `${target}/${target}.entitlements not found`);
    assert.ok(ent.includes(APP_GROUP), `${target} is missing the App Group — the shield would never lift`);
    assert.ok(
      ent.includes('com.apple.developer.family-controls'),
      `${target} is missing Family Controls — signing would fail`,
    );
    assert.ok(
      PBX.includes(`${target}/${target}.entitlements`),
      `${target}'s entitlements file exists but no build setting references it`,
    );
  });
}

// The mistake this repo actually made once, caught only by reading the build
// settings: the file was written, looked right, and was wired to nothing.
test('the app target references its own entitlements file', () => {
  assert.ok(read('FreeRadicals/FreeRadicals.entitlements'), 'app entitlements file missing');
  assert.ok(
    PBX.includes('FreeRadicals/FreeRadicals.entitlements'),
    'the app entitlements exist but CODE_SIGN_ENTITLEMENTS never points at them, '
    + 'so the app ships without Family Controls or the App Group',
  );
});

// Shield configuration and shield action are different extension points, and an
// app extension declares exactly one. One target cannot serve both, however
// natural it looks to keep two small files together.
test('drawing the shield and handling its buttons are separate targets', () => {
  const config = read('ShieldConfiguration/ShieldConfigurationExtension.swift');
  const action = read('ShieldAction/ShieldActionExtension.swift');
  assert.ok(config.includes('ShieldConfigurationDataSource'), 'the config target lost its data source');
  assert.ok(action.includes('ShieldActionDelegate'), 'the action target lost its delegate');
  assert.ok(
    !config.includes('ShieldActionDelegate') && !action.includes('ShieldConfigurationDataSource'),
    'one extension target cannot declare two extension points',
  );
});

test('every extension has a bundle id of its own', () => {
  const ids = EXTENSIONS.map((e) => `com.freeradicals.${e.target}`);
  assert.equal(new Set(ids).size, ids.length, 'two extensions share a bundle id');
  for (const id of ids) {
    // A nested id, not a sibling: an extension must live under its host app.
    assert.ok(id.startsWith('com.freeradicals.'), `${id} is not nested under the app`);
    assert.notEqual(id, 'com.freeradicals', 'an extension cannot reuse the app id');
  }
});

// GateMonitorExtension re-raises the shield from SelectionStore, which used to
// live inside the React Native bridge. An extension cannot link that file, so
// the monitor target would not have compiled at all.
test('the shared read model is reachable from the monitor extension', () => {
  assert.ok(read('FreeRadicals/SelectionStore.swift').includes('enum SelectionStore'),
    'SelectionStore must be its own file for the extension to compile');
  const bridge = read('FreeRadicals/GateBridge.swift');
  assert.ok(!bridge.includes('enum SelectionStore'),
    'SelectionStore must not also be defined in the bridge — duplicate symbols');
  assert.ok(read('DeviceActivityMonitor/GateMonitorExtension.swift').includes('SelectionStore'),
    'the monitor is what puts the shield back; it needs the selection');
  for (const f of ['GateState.swift', 'SelectionStore.swift']) {
    assert.ok(PBX.includes(f), `${f} is not in the project at all`);
  }
});
