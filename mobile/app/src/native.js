import { NativeModules, Platform } from 'react-native';

/**
 * The JavaScript side of the native bridge.
 *
 * Everything the gate decides stays in core/. Native code is asked only to
 * *enforce* — to watch the foreground app and put a screen over it, or to
 * raise and lower a Screen Time shield. That asymmetry is what let the same
 * gate ship in a browser extension first.
 *
 * The module is wrapped rather than used directly so that a JS-only run
 * (Metro on a simulator without the native build, or a unit test) degrades to
 * a no-op instead of crashing on `undefined.setGateState`.
 */
const Native = NativeModules.FreeRadicals || null;

export const hasNativeModule = Native !== null;

function warnOnce(method) {
  if (warnOnce.seen.has(method)) return;
  warnOnce.seen.add(method);
  console.warn(
    `[free radicals] native method "${method}" is unavailable. `
    + 'The JS gate still works; nothing is being blocked.',
  );
}
warnOnce.seen = new Set();

/** The one call the shared gate makes. See mobile/bridge/nativeMirror.js. */
export const gateBridge = {
  setGateState(state) {
    if (!Native) return warnOnce('setGateState');
    return Native.setGateState(state);
  },
};

/**
 * Android needs two permissions the user must grant by hand, in Settings:
 * usage access (to see which app is in front) and draw-over-other-apps (to
 * put the block screen there). Neither can be granted from a normal prompt.
 */
export const android = {
  async permissions() {
    if (Platform.OS !== 'android' || !Native) return { usageAccess: false, overlay: false };
    return Native.getPermissions();
  },
  openUsageAccessSettings() {
    if (Platform.OS !== 'android' || !Native) return;
    Native.openUsageAccessSettings();
  },
  openOverlaySettings() {
    if (Platform.OS !== 'android' || !Native) return;
    Native.openOverlaySettings();
  },
  dismissBlockScreen() {
    if (Platform.OS !== 'android' || !Native) return;
    Native.dismissBlockScreen();
  },
  startWatching() {
    if (Platform.OS !== 'android' || !Native) return;
    Native.startWatching();
  },
  stopWatching() {
    if (Platform.OS !== 'android' || !Native) return;
    Native.stopWatching();
  },
};

/**
 * The phone-level gate, which both platforms have.
 *
 * Android watches the foreground app and covers it; iOS raises a Screen Time
 * shield over every app and web category. They differ in mechanism and not in
 * what they promise: posting goes through Buffer over plain HTTPS, so the
 * window is bought the same way on both.
 *
 * It used to differ. The window was bought on Android with a message that
 * provably left through a bridge with no iOS equivalent, and on iOS with
 * merely having written. Buffer closed that gap, which is most of why it
 * replaced Beeper.
 *
 * Neither can gate the passcode itself. Nothing may precede it on either OS.
 */
export const deviceGate = {
  /** Turn it on or off. */
  set(enabled) {
    if (!Native) return;
    Native.setDeviceGate(enabled);
  },

  /**
   * What the gate is currently set to.
   *
   * Asked rather than assumed: a settings screen that starts the toggle at
   * false shows the gate as off while it is on, and the next tap turns it off
   * while looking like it turns it on.
   */
  async state() {
    if (!Native) return { enabled: false, roomId: null };
    return Native.getDeviceGate();
  },

  /** Whether a post on this platform can actually be sent and checked. */
  get verifiable() {
    return Platform.OS === 'android';
  },
};

/**
 * iOS cannot draw over another app, so the enforcement is Screen Time:
 * FamilyControls asks for authorization, the user picks the apps themselves in
 * a system picker (the app never learns what they picked), and ManagedSettings
 * raises the shield.
 */
/**
 * The hand-off: the post goes to the clipboard, and a composer opens.
 *
 * Deliberately separate from the gate. The window is bought by what was
 * written, and this runs after that decision — so a composer that will not
 * open, or a clipboard the system refuses, cannot cost someone a window they
 * already earned.
 */
export const compose = {
  async handoff(text, url) {
    if (!Native || !Native.copyAndCompose) return { copied: false, opened: false };
    return Native.copyAndCompose(text, url ?? null);
  },
};

export const ios = {
  async isAuthorized() {
    if (Platform.OS !== 'ios' || !Native) return false;
    return Native.isAuthorized();
  },
  async requestAuthorization() {
    if (Platform.OS !== 'ios' || !Native) return false;
    return Native.requestAuthorization();
  },
  presentAppPicker() {
    if (Platform.OS !== 'ios' || !Native) return;
    Native.presentAppPicker();
  },
};

/** What the current platform needs before it can block anything. */
export function enforcementRequirements() {
  return Platform.OS === 'ios'
    ? [{ key: 'screenTime', label: 'Screen Time access', detail: 'Lets Free Radicals shield the apps you choose.' }]
    : [
      { key: 'usageAccess', label: 'Usage access', detail: 'Lets Free Radicals see which app is in front.' },
      { key: 'overlay', label: 'Display over other apps', detail: 'Lets the block screen cover a feed.' },
    ];
}
