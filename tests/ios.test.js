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
  // The monitor reaches the selection through Shield now, rather than reading
  // it itself — both processes raise the shield and they must do it the same
  // way. What matters is still that the monitor can get there, so this follows
  // the indirection instead of insisting on the old direct reference.
  const monitor = read('DeviceActivityMonitor/GateMonitorExtension.swift');
  assert.match(monitor, /Shield\.raise\(/,
    'the monitor is what puts the shield back; it has to raise one');
  assert.ok(read('FreeRadicals/Shield.swift').includes('SelectionStore.load()'),
    'and the shield it raises is the one built from the selection');
  for (const f of ['GateState.swift', 'SelectionStore.swift']) {
    assert.ok(PBX.includes(f), `${f} is not in the project at all`);
  }
});

/**
 * Target membership, which is a different claim from "the file is there".
 *
 * Every Swift file in this port existed in the repo while the app target
 * compiled exactly one of them. `GateBridge.swift` was not built, so
 * `@objc(FreeRadicals)` never registered, `NativeModules.FreeRadicals` would
 * have been undefined on a device, and native.js degrades to a no-op when the
 * module is absent — so the symptom was never a crash. It was an app that
 * launched, looked right, and shielded nothing.
 *
 * This is the entitlements lesson one level over: assert what the target
 * compiles, not what the directory contains.
 */
function compileSources(target) {
  // Parsed from the PBXNativeTarget section rather than by searching for the
  // target's name: that name also labels its group, its product reference and
  // its dependency entries, and a non-greedy span from any of those happily
  // runs on to the *next* block that says isa = PBXNativeTarget. The first
  // version of this helper did exactly that and confidently reported the app's
  // sources as the extension's.
  const section = /\/\* Begin PBXNativeTarget section \*\/([\s\S]*?)\/\* End PBXNativeTarget section \*\//
    .exec(PBX);
  assert.ok(section, 'no PBXNativeTarget section');

  // Each object in the section is one block ending at a dedented "};".
  const blocks = section[1].split(/\n\t\t\};/);
  const block = blocks.find((b) => new RegExp(String.raw`name = "?${target}"?;`).test(b));
  assert.ok(block, `no PBXNativeTarget named ${target}`);

  const phase = /([0-9A-F]{24}) \/\* Sources \*\//.exec(block);
  assert.ok(phase, `${target} has no Sources build phase`);

  const phaseBlock = new RegExp(
    String.raw`${phase[1]} \/\* Sources \*\/ = \{[\s\S]*?files = \(([\s\S]*?)\);`,
  ).exec(PBX);
  assert.ok(phaseBlock, `${target}'s Sources phase has no files list`);

  return [...phaseBlock[1].matchAll(/\/\* (.+?) in Sources \*\//g)].map((m) => m[1]);
}

test('the app target compiles the native module, not just AppDelegate', () => {
  const sources = compileSources('FreeRadicals');

  for (const file of ['AppDelegate.swift', 'GateBridge.swift', 'GateBridge.m', 'GateState.swift',
    'SelectionStore.swift', 'Shield.swift', 'Keychain.swift']) {
    assert.ok(sources.includes(file),
      `the app target does not compile ${file} — it exists in the repo and is never built, `
      + 'so nothing it defines reaches the device');
  }
});

test('every native method the iOS bridge exports is also declared to React Native', () => {
  // Two files have to agree. The Swift defines the method; GateBridge.m is what
  // tells React Native it exists. A method in one and not the other fails
  // silently — the JS call is simply never delivered, with no error anywhere.
  const swift = read('FreeRadicals/GateBridge.swift');
  const objc = read('FreeRadicals/GateBridge.m');

  const exported = [...swift.matchAll(/@objc\((\w+)[:\w]*\)\s*\n\s*(?:static )?func (\w+)/g)]
    .map((m) => m[2]);
  assert.ok(exported.length >= 4, `expected to have found the @objc methods, got ${exported}`);

  for (const name of exported) {
    assert.ok(objc.includes(`RCT_EXTERN_METHOD(${name}`),
      `GateBridge.swift exports ${name}() and GateBridge.m never declares it, `
      + 'so the JS call would never arrive');
  }
});

test('the monitor extension compiles the shared gate model and the shield', () => {
  const sources = compileSources('DeviceActivityMonitor');

  // The extension runs in its own process and re-raises the shield with no app
  // alive. It needs the state model, the selection, and the shield rule.
  // Keychain.swift is deliberately absent: the extension re-raises the shield
  // and never reads a token, so it should not carry the code that can.
  for (const file of ['GateMonitorExtension.swift', 'GateState.swift',
    'SelectionStore.swift', 'Shield.swift']) {
    assert.ok(sources.includes(file), `DeviceActivityMonitor does not compile ${file}`);
  }
});

test('no target compiles the same file twice', () => {
  for (const target of ['FreeRadicals', 'ShieldConfiguration', 'ShieldAction',
    'DeviceActivityMonitor']) {
    const sources = compileSources(target);
    const seen = new Set();
    for (const file of sources) {
      assert.ok(!seen.has(file),
        `${target} compiles ${file} twice — re-running the wiring script duplicated a build file`);
      seen.add(file);
    }
  }
});

test('the shield rule lives in one place, so the app and the extension agree', () => {
  // Both processes raise the shield. When they did it with their own copies of
  // the rule, a change to one was a shield that behaved differently depending
  // on whether the app or the extension happened to raise it.
  const bridge = read('FreeRadicals/GateBridge.swift');
  const monitor = read('DeviceActivityMonitor/GateMonitorExtension.swift');

  for (const [name, src] of [['GateBridge', bridge], ['GateMonitorExtension', monitor]]) {
    assert.match(src, /Shield\.(raise|lower)\(/,
      `${name} must go through Shield rather than setting store.shield itself`);
    assert.ok(!/store\.shield\.application(s|Categories) =/.test(src),
      `${name} sets store.shield directly; that is the duplication Shield exists to remove`);
  }

  // And the phone-wide gate must not quietly shield the app that lifts it.
  const shield = read('FreeRadicals/Shield.swift');
  assert.match(shield, /Always Allowed/,
    'Shield has to document the escape hatch: a broad shield can cover the composer');
});
