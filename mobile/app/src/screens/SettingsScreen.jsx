import React, { useCallback, useEffect, useState } from 'react';
import {
  Linking, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View,
} from 'react-native';

import { PLATFORMS, isPlatformEnabled } from '../../../../core/index.js';
import {
  android, deviceGate as phoneGate, enforcementRequirements, hasNativeModule, ios,
} from '../native.js';
import * as buffer from '../buffer.js';
import { theme } from '../theme.js';

/**
 * The same settings as the extension, plus the part that has no browser
 * equivalent: the OS permissions without which nothing can be blocked at all.
 *
 * Those are surfaced first and honestly. An app that silently fails to block
 * because the user never granted usage access is worse than one that says so.
 */
export default function SettingsScreen({ gate, onBack }) {
  const { settings } = gate.snapshot;
  const [permissions, setPermissions] = useState({ usageAccess: false, overlay: false, screenTime: false });
  const [buf, setBuf] = useState({ connected: false, channelId: null, channelName: null });
  const [channels, setChannels] = useState([]);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [deviceGate, setDeviceGate] = useState(false);

  // Whether connecting is possible at all: a registered client, somewhere safe
  // to keep the token, and real randomness. Checked before the button is shown,
  // because offering one that cannot finish is worse than saying why.
  const ready = buffer.readiness();

  const refresh = useCallback(async () => {
    if (Platform.OS === 'android') setPermissions(await android.permissions());
    else setPermissions({ screenTime: await ios.isAuthorized() });

    const current = await phoneGate.state();
    setDeviceGate(Boolean(current.enabled));

    // Buffer answers on both platforms: it is plain HTTPS, not an app bridge.
    const status = await buffer.status();
    setBuf(status);
    // Only ask for channels once there is a token to ask with. Listing without
    // one returns an empty array that looks exactly like "you have no
    // channels", which is the wrong thing to tell someone.
    setChannels(status.connected ? await buffer.channels().catch(() => []) : []);
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  // The OAuth callback comes back as a deep link, bounced off the site because
  // Buffer requires an HTTPS redirect. It can arrive while this screen is open
  // (the usual case) or while the app was backgrounded mid-flow, so both the
  // live event and the launch URL are handled.
  useEffect(() => {
    const handle = async (url) => {
      if (!url || !url.includes('oauth/buffer')) return;
      setBusy('finishing');
      try {
        await buffer.finish(url);
        await refresh();
      } catch (err) {
        setBusy(null);
        setError(err.message);
        return;
      }
      setBusy(null);
    };
    const sub = Linking.addEventListener('url', ({ url }) => handle(url));
    Linking.getInitialURL().then(handle);
    return () => sub.remove();
  }, [refresh]);

  const grant = (key) => {
    if (key === 'usageAccess') android.openUsageAccessSettings();
    else if (key === 'overlay') android.openOverlaySettings();
    else if (key === 'screenTime') ios.requestAuthorization().then(refresh);
  };

  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Pressable onPress={onBack} hitSlop={12}><Text style={styles.link}>← Back</Text></Pressable>
      <Text style={styles.title}>Settings</Text>

      <Text style={styles.section}>ENFORCEMENT</Text>
      {!hasNativeModule ? (
        <Text style={styles.warning}>
          The native module is not loaded, so nothing can be blocked. This is a JavaScript-only run.
        </Text>
      ) : null}
      {enforcementRequirements().map((req) => (
        <View key={req.key} style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>{req.label}</Text>
            <Text style={styles.rowDetail}>{req.detail}</Text>
          </View>
          {permissions[req.key] ? (
            <Text style={styles.granted}>granted</Text>
          ) : (
            <Pressable style={styles.small} onPress={() => grant(req.key)}>
              <Text style={styles.smallText}>Grant</Text>
            </Pressable>
          )}
        </View>
      ))}
      {Platform.OS === 'ios' ? (
        <Pressable style={styles.ghost} onPress={ios.presentAppPicker}>
          <Text style={styles.ghostText}>Choose apps to block</Text>
        </Pressable>
      ) : null}

      <Text style={styles.section}>THE DEAL</Text>
      <NumberField
        label="Base window"
        detail="What a post that just clears the minimum buys, in minutes."
        value={settings.unlockMinutes}
        onChange={(v) => gate.updateSettings({ unlockMinutes: v })}
      />
      <NumberField
        label="Minimum length"
        detail="Characters required before you can post."
        value={settings.minChars}
        onChange={(v) => gate.updateSettings({ minChars: v })}
      />
      <Toggle
        label="Earn a longer window by writing more"
        detail={`Every ${settings.earnPerChars} characters past the minimum buys another minute, up to ${settings.maxUnlockMinutes}.`}
        value={settings.durationMode === 'earned'}
        onChange={(on) => gate.updateSettings({ durationMode: on ? 'earned' : 'fixed' })}
      />
      <Toggle
        label="Refuse repeats"
        detail="The same text cannot buy a second window."
        value={settings.blockDuplicatePosts}
        onChange={(v) => gate.updateSettings({ blockDuplicatePosts: v })}
      />

      <Text style={styles.section}>GATE THE WHOLE PHONE</Text>
      <Text style={styles.note}>
        {Platform.OS === 'android'
          ? 'Write something before the phone is yours. This cannot sit in front of '
            + 'your PIN — nothing can — but it lands the moment you unlock, and '
            + 'covers the home screen until a post goes.'
          : 'Write something before the phone is yours. iOS cannot put anything in '
            + 'front of your passcode, and no app may draw over another, so this '
            + 'raises a Screen Time shield over every app and site instead.'}
      </Text>

      {Platform.OS === 'ios' ? (
        <>
          <Text style={styles.note}>
            Two things to know. The shield is broad, not total: apps you have put in
            Screen Time's <Text style={styles.em}>Always Allowed</Text> list are not
            covered, so Phone and Messages stay reachable.
          </Text>
          <Text style={styles.note}>
            That gap is also the way out. Put Free Radicals in Always Allowed, or the
            gate can shield the only app that lifts it — a shield's button cannot open
            an app, so there would be no route back to the composer.
          </Text>
        </>
      ) : null}

      <Text style={styles.note}>
        Posting goes through Buffer, which publishes to your own accounts. It
        works the same on both platforms, so what the gate promises here does
        not depend on which phone you are holding.
      </Text>

      {!ready.ready ? (
        <Text style={styles.note}>{ready.why}</Text>
      ) : !buf.connected ? (
        <Pressable
          style={styles.grant}
          onPress={() => {
            setError(null);
            setBusy('connecting');
            buffer.connect().catch((err) => { setError(err.message); setBusy(null); });
          }}
        >
          <Text style={styles.grantText}>
            {busy === 'connecting' ? 'Opening Buffer…' : 'Connect a Buffer account'}
          </Text>
        </Pressable>
      ) : (
        <>
          <Text style={styles.note}>
            {busy === 'finishing' ? 'Finishing the connection…' : 'Buffer is connected.'}
            {buf.channelName ? ` Posts go to ${buf.channelName}.` : ''}
          </Text>

          {channels.length ? (
            <>
              <Text style={styles.note}>
                Post to — and everything you write to open your phone goes here:
              </Text>
              {channels.slice(0, 12).map((c) => (
                <Pressable
                  key={c.id}
                  style={[styles.chat, c.id === buf.channelId ? styles.chatOn : null]}
                  onPress={() => buffer.chooseChannel(c).then(refresh)}
                >
                  <Text style={styles.chatText}>{c.displayName || c.name}</Text>
                  <Text style={styles.chatMeta}>
                    {c.service}
                    {c.isQueuePaused ? ' · queue paused' : ''}
                    {/* Buffer marks a notification post "sent" once it has
                        nudged you, and you still publish it by hand. For a gate
                        that is a weaker promise, so it says so. */}
                    {buffer.remindsOnly(c) ? ' · reminder only' : ''}
                  </Text>
                </Pressable>
              ))}
            </>
          ) : (
            <Text style={styles.note}>
              No channels yet. Connect a social account inside Buffer, then come back.
            </Text>
          )}

          <Pressable style={styles.grant} onPress={() => buffer.disconnect().then(refresh)}>
            <Text style={styles.grantText}>Disconnect Buffer</Text>
          </Pressable>
        </>
      )}

      {error ? <Text style={styles.note}>{error}</Text> : null}

      <Toggle
        label="Gate the phone, not just the feeds"
        detail={deviceGateDetail({ channelName: buf.channelName, settings })}
        value={deviceGate}
        onChange={(on) => {
          // No posting target is required to turn this on. It used to be, on
          // Android, and that made the toggle dead for anyone who had not set
          // up a chat — someone could not gate their own phone at all. A
          // connected Buffer channel strengthens what the window costs; it is
          // not the price of having the gate.
          setDeviceGate(on);
          phoneGate.set(on);
        }}
      />

      <Text style={styles.section}>WHERE IT APPLIES</Text>
      {PLATFORMS.map((p) => (
        <Toggle
          key={p.id}
          label={p.name}
          value={isPlatformEnabled(settings, p.id)}
          onChange={(on) => gate.updateSettings({
            platformOverrides: { ...settings.platformOverrides, [p.id]: on },
          })}
        />
      ))}
    </ScrollView>
  );
}

/**
 * What arming the toggle will actually do, in the user's own terms.
 *
 * Split out because it differs by platform in two ways at once — what gets
 * covered, and what the window costs — and a nested ternary in the JSX was
 * unreadable at three branches.
 */
function deviceGateDetail({ channelName, settings }) {
  const written = `Unlocking asks for something written; ${settings.minChars} characters `
    + 'opens the phone.';
  // A connected channel changes what the window actually costs, from having
  // typed to having published, so it is worth saying which one is in force.
  return channelName
    ? `Unlocking asks for something written, and publishes it to ${channelName}.`
    : written;
}

function Toggle({ label, detail, value, onChange }) {
  return (
    <View style={styles.row}>
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{label}</Text>
        {detail ? <Text style={styles.rowDetail}>{detail}</Text> : null}
      </View>
      <Switch value={value} onValueChange={onChange} trackColor={{ true: theme.accent }} />
    </View>
  );
}

function NumberField({ label, detail, value, onChange }) {
  const [text, setText] = useState(String(value));
  return (
    <View style={styles.row}>
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{label}</Text>
        {detail ? <Text style={styles.rowDetail}>{detail}</Text> : null}
      </View>
      <TextInput
        style={styles.input}
        value={text}
        onChangeText={setText}
        onEndEditing={() => onChange(Number.parseInt(text, 10) || value)}
        keyboardType="number-pad"
        returnKeyType="done"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  note: { color: theme.muted, fontSize: 13, lineHeight: 19, marginBottom: 10 },
  em: { color: theme.text, fontWeight: '600' },
  grant: {
    backgroundColor: theme.accent, borderRadius: 10, paddingVertical: 11,
    alignItems: 'center', marginBottom: 12,
  },
  grantText: { color: '#06070c', fontWeight: '700', fontSize: 14 },
  chat: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    borderWidth: 1, borderColor: theme.line, borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, marginBottom: 6,
  },
  chatOn: { borderColor: theme.accent },
  chatText: { color: theme.text, fontSize: 14, flexShrink: 1 },
  chatMeta: { color: theme.muted, fontSize: 11, marginLeft: 8 },
  page: { padding: 20, gap: 4, paddingBottom: 60 },
  title: { color: theme.text, fontSize: 22, fontWeight: '700', marginBottom: 8 },
  link: { color: theme.muted, fontSize: 15, marginBottom: 12 },
  section: {
    color: theme.muted, fontSize: 12, letterSpacing: 1.6, fontWeight: '600',
    marginTop: 22, marginBottom: 6,
  },
  warning: {
    color: theme.warn, fontSize: 13, lineHeight: 19, paddingVertical: 8,
  },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 14,
    borderTopWidth: 1, borderTopColor: theme.line, paddingVertical: 12,
  },
  rowText: { flex: 1 },
  rowTitle: { color: theme.text, fontSize: 15, fontWeight: '500' },
  rowDetail: { color: theme.muted, fontSize: 12.5, lineHeight: 18, marginTop: 2 },
  granted: { color: theme.good, fontSize: 13 },
  small: {
    paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999,
    borderWidth: 1, borderColor: theme.line,
  },
  smallText: { color: theme.text, fontSize: 13 },
  ghost: {
    borderRadius: 12, paddingVertical: 13, alignItems: 'center', marginTop: 12,
    borderWidth: 1, borderColor: theme.line,
  },
  ghostText: { color: theme.muted, fontSize: 15 },
  input: {
    width: 74, textAlign: 'center', color: theme.text, fontSize: 15,
    backgroundColor: theme.panel, borderColor: theme.line, borderWidth: 1,
    borderRadius: 10, paddingVertical: 8,
  },
});
