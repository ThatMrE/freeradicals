import React, { useCallback, useEffect, useState } from 'react';
import {
  Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View,
} from 'react-native';

import { PLATFORMS, isPlatformEnabled } from '../../../../core/index.js';
import {
  android, beeper, deviceGate as phoneGate, enforcementRequirements, hasNativeModule, ios,
} from '../native.js';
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
  const [bp, setBp] = useState({ installed: false, canRead: false, canSend: false, hasChats: false });
  const [chats, setChats] = useState([]);
  const [room, setRoom] = useState(null);
  const [deviceGate, setDeviceGate] = useState(false);

  const refresh = useCallback(async () => {
    if (Platform.OS === 'android') setPermissions(await android.permissions());
    else setPermissions({ screenTime: await ios.isAuthorized() });

    // The gate answers on both platforms; Beeper only on Android.
    const current = await phoneGate.state();
    setDeviceGate(Boolean(current.enabled));
    setRoom(current.roomId || null);

    if (Platform.OS !== 'android') return;
    const status = await beeper.status();
    setBp(status);
    // Only ask for chats once Beeper will actually answer. Querying without the
    // read permission returns an empty list that looks exactly like "you have
    // no chats", which is the wrong thing to tell someone.
    setChats(status.canRead ? await beeper.chats() : []);
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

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
          ? 'Write something that posts through Beeper before the phone is yours. '
            + 'This cannot sit in front of your PIN — nothing can — but it lands the '
            + 'moment you unlock, and covers the home screen until a message goes.'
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
          <Text style={styles.note}>
            And the window here is bought with having written, not with a message that
            provably left: nothing on iOS can send through Beeper for you.
          </Text>
        </>
      ) : null}

      {Platform.OS === 'android' ? (
        <>
          {!bp.installed ? (
            <Text style={styles.note}>
              Beeper is not installed, so there is nothing to post through yet.
            </Text>
          ) : null}

          {bp.installed && !(bp.canRead && bp.canSend) ? (
            <Pressable
              style={styles.grant}
              onPress={() => beeper.requestPermissions().then(refresh)}
            >
              <Text style={styles.grantText}>Let Free Radicals post through Beeper</Text>
            </Pressable>
          ) : null}

          {bp.installed && bp.canRead && !bp.hasChats ? (
            <Text style={styles.note}>
              Beeper is installed and permitted but showing no chats, which
              usually means it is not logged in yet. Open Beeper and sign in.
            </Text>
          ) : null}

          {chats.length ? (
            <>
              <Text style={styles.note}>
                Post into — and everything you write to open your phone goes here:
              </Text>
              {chats.slice(0, 12).map((c) => (
                <Pressable
                  key={c.roomId}
                  style={[styles.chat, c.roomId === room ? styles.chatOn : null]}
                  onPress={() => { setRoom(c.roomId); phoneGate.set(deviceGate, c.roomId); }}
                >
                  <Text style={styles.chatText}>{c.title}</Text>
                  <Text style={styles.chatMeta}>{c.protocol}</Text>
                </Pressable>
              ))}
            </>
          ) : null}
        </>
      ) : null}

      <Toggle
        label="Gate the phone, not just the feeds"
        detail={deviceGateDetail({ android: Platform.OS === 'android', room, settings })}
        value={deviceGate}
        onChange={(on) => {
          // Android needs somewhere to post; a gate with nowhere to send would
          // never open. iOS has no such requirement, so it must not inherit the
          // Android guard — that would make the toggle permanently dead there.
          if (on && Platform.OS === 'android' && !room) return;
          setDeviceGate(on);
          phoneGate.set(on, room);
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
function deviceGateDetail({ android: isAndroid, room, settings }) {
  if (!isAndroid) {
    return `Unlocking asks for something written; ${settings.minChars} characters opens `
      + 'every shielded app.';
  }
  return room
    ? 'Unlocking asks for something written, and sends it through Beeper.'
    : 'Pick a chat above first — a gate with nowhere to post would never open.';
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
