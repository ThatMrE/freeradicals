import assert from 'node:assert/strict';
import test from 'node:test';

import { AGAIN_MS, PROMPTS, bandFor, pickPrompt, promptsFor } from '../core/index.js';

const BANDS = ['first', 'again', 'morning', 'afternoon', 'evening', 'night', 'any'];

/** Local 09:00 on an arbitrary day, built in local time so bandFor agrees. */
function at(hour, minute = 0) {
  return new Date(2024, 4, 15, hour, minute, 0, 0).getTime();
}

test('every prompt has a unique id and a known band', () => {
  const ids = new Set();
  for (const p of PROMPTS) {
    assert.ok(p.id, 'a prompt is missing an id');
    assert.ok(!ids.has(p.id), `duplicate prompt id: ${p.id}`);
    ids.add(p.id);
    assert.ok(BANDS.includes(p.band), `${p.id} has an unknown band: ${p.band}`);
  }
});

test('every prompt is a question a person can answer in a breath', () => {
  for (const p of PROMPTS) {
    // Long enough to be specific, short enough to read while standing up.
    assert.ok(p.text.length >= 20, `${p.id} is too terse to stop anyone: ${p.text}`);
    assert.ok(p.text.length <= 140, `${p.id} is too long for a gate: ${p.text}`);
    assert.ok(/[?._]$/.test(p.text.trim()), `${p.id} should ask or prompt, not assert: ${p.text}`);
  }
});

test('every band has prompts of its own', () => {
  for (const band of BANDS) {
    assert.ok(promptsFor(band).length > 0, `band ${band} is empty`);
  }
});

test('a second pickup minutes later is its own moment', () => {
  const now = at(14);
  assert.equal(bandFor({ now, lastClosedAt: now - 60_000, unlocksToday: 3 }), 'again');
  // The point of the band: it beats the first unlock of the day, which would
  // otherwise ask what matters today for the second time in four minutes.
  assert.equal(bandFor({ now, lastClosedAt: now - 60_000, unlocksToday: 0 }), 'again');
});

test('once the window has been shut a while, the time of day decides', () => {
  const stale = (now) => ({ now, lastClosedAt: now - AGAIN_MS - 1, unlocksToday: 5 });
  assert.equal(bandFor(stale(at(8))), 'morning');
  assert.equal(bandFor(stale(at(14))), 'afternoon');
  assert.equal(bandFor(stale(at(19))), 'evening');
  assert.equal(bandFor(stale(at(23))), 'night');
  assert.equal(bandFor(stale(at(2))), 'night');
});

test('the first unlock of the day gets the first-unlock prompts', () => {
  assert.equal(bandFor({ now: at(8), lastClosedAt: 0, unlocksToday: 0 }), 'first');
  const picked = pickPrompt({ now: at(8), lastClosedAt: 0, unlocksToday: 0 });
  assert.equal(picked.band, 'first');
});

test('a prompt just shown is not shown again while the band has others', () => {
  const ctx = { now: at(23), lastClosedAt: 0, unlocksToday: 4 };
  const night = promptsFor('night').map((p) => p.id);
  const seen = [];
  for (let i = 0; i < night.length; i += 1) {
    const picked = pickPrompt({ ...ctx, recent: seen, seed: i });
    assert.equal(picked.band, 'night');
    assert.ok(!seen.includes(picked.id), `${picked.id} repeated before the band ran out`);
    seen.push(picked.id);
  }
  assert.deepEqual([...seen].sort(), [...night].sort(), 'the whole band should get used');
});

test('an exhausted band falls back rather than showing nothing', () => {
  const all = PROMPTS.map((p) => p.id);
  const picked = pickPrompt({ now: at(23), unlocksToday: 4, recent: all, seed: 0 });
  assert.ok(picked, 'a gate with no prompt is a gate that opens for free');
  assert.ok(all.includes(picked.id));
});

test('pickPrompt needs no arguments', () => {
  const picked = pickPrompt();
  assert.ok(picked.text.length > 0);
});
