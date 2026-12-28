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
 * The phone-level gate, and posting through Beeper.
 *
 * Beeper has no cloud API a phone can call — its REST API is bound to
 * localhost next to Beeper Desktop. What works on-device is Beeper Android's
 * ContentProvider, which is the only documented programmatic send path and is
 * labelled Experimental by Beeper. So every call here is written to fail
 * toward "we could not confirm" rather than toward "you posted".
 *
 * Android only. iOS has no equivalent: nothing there lets one app send through
 * another's account, and Screen Time cannot gate the unlock either.
 */
export const beeper = {
  /**
   * Four booleans, not one. "You cannot post" leaves the user guessing whether
   * to install Beeper, log in, or grant a permission; each has a different fix.
   */
  async status() {
    if (Platform.OS !== 'android' || !Native) {
      return { installed: false, canRead: false, canSend: false, hasChats: false };
    }
    return Native.getBeeperStatus();
  },

  /** Resolves with whether a prompt could be shown, not with the answer. */
  async requestPermissions() {
    if (Platform.OS !== 'android' || !Native) return false;
    return Native.requestBeeperPermissions();
  },

  async chats() {
    if (Platform.OS !== 'android' || !Native) return [];
    return Native.listBeeperChats();
  },

  /**
   * Post, and report what actually happened.
   *
   * `sent` is true only when Beeper handed back an id. `confirmed` is a
   * separate and weaker claim: null means "could not tell", which callers must
   * not render as a failure. Neither means "delivered" — Beeper's docs do not
   * say whether an accepted message has left the device.
   */
  async post(roomId, text) {
    if (Platform.OS !== 'android' || !Native) {
      return { sent: false, reason: 'unsupported', detail: 'Beeper posting is Android only' };
    }
    return Native.postToBeeper(roomId, text);
  },

};

/**
 * The phone-level gate, which both platforms have — in different strengths.
 *
 * Android watches the foreground app and covers it, and the window is bought
 * with a message that provably left through Beeper. iOS raises a Screen Time
 * shield over every app and web category, and the window is bought with having
 * written, because nothing on iOS can send through another app's account.
 *
 * Neither can gate the passcode itself. Nothing may precede it on either OS.
 */
export const deviceGate = {
  /**
   * Turn it on, and on Android say which Beeper chat a post goes to.
   *
   * `roomId` is meaningless on iOS and passed as null; the native signatures
   * match so one call serves both rather than the UI branching here.
   */
  set(enabled, roomId) {
    if (!Native) return;
    Native.setDeviceGate(enabled, roomId ?? null);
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
