import React, { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { earnProgress, formatCountdown, getPlatform, pickQuote } from '../../core/index.js';
import { platformForAppId } from './appIds.js';

/**
 * The mobile block screen. Deliberately a near line-for-line translation of
 * extension/content/overlay.js: same snapshot in, same states out
 * (locked / pending / unlocked), same copy. Only the rendering primitives
 * differ, which is the point of keeping every decision in core/.
 *
 * On Android this is hosted by an activity the overlay service launches when a
 * blocked app comes to the foreground. On iOS it is the screen the Screen Time
 * shield's "unblock" button opens. See mobile/README.md.
 */
export function BlockScreen({ snapshot, onSubmit, onOpenComposer, onOverride, appId, mode }) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const { settings, stats, status } = snapshot;
  const platform = getPlatform(snapshot.session?.platformId) || null;
  // The phone-level gate is not guarding a feed, so it must not borrow the
  // feed's words. Saying "this feed is locked" when what is locked is the whole
  // phone is the kind of copy that makes someone think the app is broken.
  const device = mode === 'device';
  // `heading` opens a sentence, `inline` sits inside one. They differ only when
  // the app is one we do not recognise: "This feed" against "this feed".
  const { heading, inline } = device
    ? { heading: 'Your phone', inline: 'your phone' }
    : platform
      ? { heading: platform.name, inline: platform.name }
      : appLabel(appId);
  const accent = platform ? platform.accent : '#7c8cff';
  const long = text.trim().length >= settings.minChars;
  // Same function the extension's block screen calls, so the two shells quote
  // the same price for the same post.
  const earn = earnProgress(text, settings);

  async function submit() {
    if (busy || !long) return;
    setBusy(true);
    setError('');
    try {
      const res = await onSubmit(text, platform ? platform.id : null);
      if (res && res.ok === false) setError(res.message);
      else setText('');
    } finally {
      setBusy(false);
    }
  }

  if (status === 'pending') {
    return (
      <View style={styles.screen}>
        <View style={styles.row}>
          <ActivityIndicator color={accent} />
          <Text style={styles.waiting}>Waiting for your post to appear on {inline}…</Text>
        </View>
        <Text style={styles.echo}>{snapshot.journal[0]?.text}</Text>
        <Pressable style={[styles.primary, { backgroundColor: accent }]} onPress={onOpenComposer}>
          <Text style={styles.primaryText}>Open {inline}'s composer</Text>
        </Pressable>
        {snapshot.proofOverrideAvailable ? (
          <Pressable style={styles.ghost} onPress={onOverride}>
            <Text style={styles.ghostText}>I posted it anyway</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  const quote = settings.showQuotes ? pickQuote(snapshot.now) : null;

  return (
    <View style={styles.screen}>
      <Text style={[styles.eyebrow, { color: accent }]}>{heading.toUpperCase()} IS LOCKED</Text>
      <Text style={styles.title}>
        {device ? 'Write before you unlock.' : 'Post before you scroll.'}
      </Text>
      <Text style={styles.lede}>
        {device
          ? `Something written, sent for real, and ${inline} is yours for `
          : `Write something worth publishing. Posting it opens ${inline} for `}
        {settings.unlockMinutes} minutes
        {earn.earning ? ', and longer the more you write' : ''} — when the timer runs out,
        it {device ? 'locks again' : 'closes'} and you write again.
      </Text>

      <TextInput
        style={styles.input}
        value={text}
        onChangeText={(v) => { setText(v); setError(''); }}
        placeholder="What are you working on? What did you just learn?"
        placeholderTextColor="#5c6478"
        multiline
        autoFocus
      />

      <View style={styles.meta}>
        <Text style={[styles.count, long && styles.countOk]}>
          {text.trim().length} / {settings.minChars}
        </Text>
        {error ? <Text style={styles.error}>{error}</Text> : null}
      </View>

      {earn.earning ? (
        <View style={styles.earn}>
          <Text style={styles.earnText}>
            This post buys{' '}
            <Text style={[styles.earnTime, earn.atCap && styles.earnCapped]}>
              {formatCountdown(earn.ms)}
            </Text>
          </Text>
          <Text style={styles.earnNext}>
            {earn.atCap
              ? "that's the maximum"
              : long
                ? `${earn.charsToNext} more buys ${formatCountdown(earn.nextMinutes * 60_000)}`
                : `${earn.charsToNext} more to unlock posting`}
          </Text>
        </View>
      ) : null}

      <Pressable
        style={[styles.primary, { backgroundColor: accent }, !long && styles.disabled]}
        onPress={submit}
        disabled={!long || busy}
      >
        <Text style={styles.primaryText}>
          Post &amp; open for {formatCountdown(earn.ms)}
        </Text>
      </Pressable>

      <View style={styles.stats}>
        <Text style={styles.stat}><Text style={styles.statNum}>{stats.today}</Text> today</Text>
        <Text style={styles.stat}><Text style={styles.statNum}>{stats.streak}</Text> day streak</Text>
        <Text style={styles.stat}><Text style={styles.statNum}>{stats.words}</Text> words</Text>
      </View>

      {quote ? <Text style={styles.quote}>“{quote.text}” — {quote.by}</Text> : null}
    </View>
  );
}

/**
 * What to call the thing being blocked. Two forms, because the same label has
 * to open a sentence and sit inside one: an unrecognised app is "This feed" at
 * the start and "this feed" in the middle, and neither is ever a package name.
 */
function appLabel(appId) {
  const platform = platformForAppId(appId);
  return platform
    ? { heading: platform.name, inline: platform.name }
    : { heading: 'This feed', inline: 'this feed' };
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#0b0d12', padding: 24, gap: 16, justifyContent: 'center' },
  eyebrow: { fontSize: 12, letterSpacing: 2, fontWeight: '600' },
  title: { color: '#f4f4f5', fontSize: 28, fontWeight: '700', letterSpacing: -0.5 },
  lede: { color: '#a8b0c2', fontSize: 15, lineHeight: 23 },
  input: {
    minHeight: 150, borderRadius: 14, backgroundColor: '#12151d',
    borderWidth: 1, borderColor: '#262b38', color: '#f4f4f5',
    padding: 16, fontSize: 16, textAlignVertical: 'top',
  },
  meta: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  earn: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', gap: 10 },
  earnText: { color: '#8b93a7', fontSize: 13 },
  earnTime: { color: '#f4f4f5', fontSize: 15, fontWeight: '700' },
  earnCapped: { color: '#4ade80' },
  earnNext: { color: '#6f7789', fontSize: 12.5, flexShrink: 1, textAlign: 'right' },
  count: { color: '#6f7789', fontSize: 13 },
  countOk: { color: '#4ade80' },
  error: { color: '#fca5a5', fontSize: 13, flexShrink: 1, textAlign: 'right' },
  primary: { borderRadius: 12, paddingVertical: 15, alignItems: 'center' },
  primaryText: { color: '#0b0d12', fontSize: 16, fontWeight: '600' },
  disabled: { opacity: 0.45 },
  ghost: { borderRadius: 12, paddingVertical: 13, alignItems: 'center', borderWidth: 1, borderColor: '#2a3040' },
  ghostText: { color: '#a8b0c2', fontSize: 15 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  waiting: { color: '#d4d8e2', fontSize: 16, flexShrink: 1 },
  echo: {
    color: '#a8b0c2', backgroundColor: '#12151d', borderRadius: 12,
    borderWidth: 1, borderColor: '#262b38', padding: 14, fontSize: 14,
  },
  stats: { flexDirection: 'row', gap: 18, paddingTop: 12, borderTopWidth: 1, borderTopColor: '#1e232f' },
  stat: { color: '#8b93a7', fontSize: 13 },
  statNum: { color: '#f4f4f5', fontWeight: '700' },
  quote: { color: '#7b8397', fontSize: 13, fontStyle: 'italic', lineHeight: 20 },
});
