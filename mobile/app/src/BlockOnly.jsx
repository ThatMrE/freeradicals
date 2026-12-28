import React, { useCallback, useEffect, useState } from 'react';
import { Linking, Platform, SafeAreaView, StatusBar, StyleSheet } from 'react-native';

import { getPlatform } from '../../../core/index.js';
import { composeIntent } from '../../bridge/appIds.js';
import { BlockScreen } from '../../bridge/BlockScreen.jsx';
import { useGate } from '../../bridge/useGate.js';
import { android, beeper, compose, deviceGate, gateBridge } from './native.js';
import { theme } from './theme.js';

/**
 * The block screen on its own, with no app chrome around it.
 *
 * This is what Android's overlay service hosts when a blocked app comes to the
 * foreground, and where iOS's Screen Time shield sends the user when they press
 * its button. It renders the same component the ordinary app uses to compose,
 * so there is one block screen, not two that drift.
 */
export default function BlockOnly(props) {
  const gate = useGate({ native: gateBridge });
  const device = props.mode === 'device';
  const [room, setRoom] = useState(null);

  // Which Beeper chat a post goes to. The block screen is its own activity with
  // no settings screen around it, so it has to ask.
  useEffect(() => {
    if (!device) return;
    let live = true;
    deviceGate.state().then((s) => { if (live) setRoom(s.roomId || null); });
    return () => { live = false; };
  }, [device]);

  /**
   * In device mode the post has to actually leave through Beeper before the
   * phone opens. This is the whole difference between a gate and a reminder:
   * the window is bought with a message that exists, not with having typed.
   *
   * The order matters. Beeper first, and the gate's own window second, so a
   * refused send never opens anything. Doing it the other way round would mean
   * a failed post still unlocked the phone, which is the one outcome that makes
   * the feature pointless.
   */
  const submit = useCallback(async (text, platformId) => {
    // A Beeper chat, where one is set up, is still the strongest version of
    // this: the window is bought by a message that provably left. It is no
    // longer required, though. Requiring it meant someone who had not set
    // Beeper up could not open their own phone at all, and a send that
    // Beeper refused left the post stranded on a screen with no way out.
    if (device && room) {
      const result = await beeper.post(room, text);
      if (!result.sent) return { ok: false, message: explain(result) };
    }

    const res = await gate.submitPost(text, platformId);
    if (res && res.ok === false) return res;

    // The hand-off, after the window is earned and never as a condition of it.
    // A prefilled composer link is a request the networks are free to ignore,
    // so the clipboard is what actually carries the post across — and if
    // nothing opens, the text is still in hand rather than lost with the
    // screen that is about to close.
    const platform = getPlatform(platformId);
    await compose.handoff(text, composeIntent(platform, text, Platform.OS));
    return res;
  }, [device, room, gate]);

  // The post bought a window, so this screen's job is done. Native closes the
  // activity rather than JavaScript hiding its own contents, so the user lands
  // back in the app they opened instead of on a blank block screen.
  useEffect(() => {
    if (gate.snapshot.status === 'unlocked') android.dismissBlockScreen();
  }, [gate.snapshot.status]);

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar barStyle="light-content" backgroundColor={theme.bg} />
      <BlockScreen
        snapshot={gate.snapshot}
        appId={props.appId}
        mode={props.mode}
        onSubmit={submit}
        onOpenComposer={() => openComposer(gate.snapshot)}
        onOverride={gate.overrideProof}
      />
    </SafeAreaView>
  );
}

/**
 * Say what went wrong in words that name the fix.
 *
 * Each of these has a different remedy, and "could not post" leaves the user
 * guessing which — install, log in, grant, or try again.
 */
function explain(result) {
  switch (result.reason) {
    case 'notInstalled':
      return 'Beeper is not installed on this phone, so there is nothing to post through.';
    case 'noPermission':
      return 'Beeper has not given Free Radicals permission to send. Grant it in Settings, then try again.';
    case 'unsupported':
      return 'Posting through Beeper only works on Android.';
    default:
      return `Beeper did not accept the message${result.detail ? `: ${result.detail}` : '.'}`;
  }
}

/**
 * Hand the user off to the platform's own composer. Networks without a
 * published scheme (Facebook, Instagram) return null rather than a dead link,
 * so nothing is opened and the button simply does not appear.
 */
async function openComposer(snapshot) {
  const platform = getPlatform(snapshot.session && snapshot.session.platformId);
  const draft = snapshot.journal[0] ? snapshot.journal[0].text : '';
  const url = composeIntent(platform, draft);
  if (!url) return;
  if (await Linking.canOpenURL(url)) Linking.openURL(url);
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.bg },
});
