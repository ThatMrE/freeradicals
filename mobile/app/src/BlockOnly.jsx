import React, { useCallback, useEffect, useState } from 'react';
import { Linking, Platform, SafeAreaView, StatusBar, StyleSheet } from 'react-native';

import { getPlatform } from '../../../core/index.js';
import { composeIntent } from '../../bridge/appIds.js';
import { BlockScreen } from '../../bridge/BlockScreen.jsx';
import { useGate } from '../../bridge/useGate.js';
import { android, compose, deviceGate, gateBridge } from './native.js';
import * as buffer from './buffer.js';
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
  const [channel, setChannel] = useState(null);

  // Which Buffer channel a post goes to. The block screen is its own activity
  // with no settings screen around it, so it has to ask.
  useEffect(() => {
    if (!device) return;
    let live = true;
    buffer.status().then((s) => {
      if (live && s.connected && s.channelId) setChannel(s);
    });
    return () => { live = false; };
  }, [device]);

  /**
   * In device mode, where a Buffer channel is set up, the post has to be
   * accepted before the phone opens. That is the difference between a gate and
   * a reminder: the window is bought with a post that exists, not with having
   * typed.
   *
   * The order matters. Buffer first, the gate's own window second, so a refused
   * post never opens anything. The other way round would mean a failed post
   * still unlocked the phone, which is the one outcome that makes the feature
   * pointless.
   */
  const submit = useCallback(async (text, platformId) => {
    // A connected Buffer channel is the strong version of this: the window is
    // bought by a post the service accepted. It stays optional, as the Beeper
    // chat it replaces became — requiring it would mean someone who has not
    // connected an account cannot open their own phone at all, and a refusal
    // would strand the post on a screen with no way out.
    //
    // Unlike Beeper, this is not Android-only: Buffer is plain HTTPS, so the
    // same promise holds on iOS.
    if (device && channel?.channelId) {
      const result = await buffer.post(text, channel.channelId);
      if (!result.ok) return { ok: false, message: result.message };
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
  }, [device, channel, gate]);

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
