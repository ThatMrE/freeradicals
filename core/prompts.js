/**
 * Reflective prompts for the device gate.
 *
 * The feed gate asks you to publish something before a social app opens. The
 * device gate is a different question: before the phone opens at all, stop and
 * write a line. So these are not composer prompts — nothing here is meant to be
 * posted. They are meant to be answered honestly in one or two sentences, by a
 * person who is standing in a kitchen holding a phone they do not remember
 * picking up.
 *
 * What makes a prompt work here:
 *   - it is answerable in a breath, not a journalling session;
 *   - it is specific enough that a one-word answer feels like a dodge;
 *   - it names the reflex rather than scolding it.
 *
 * Context decides which band to draw from. The first unlock of the day, a
 * second pickup four minutes after the last window closed, and 1am are three
 * different moments, and asking all three "what matters today?" wastes the one
 * chance the gate gets.
 */

/** How soon after a window closes a pickup counts as "again". */
export const AGAIN_MS = 10 * 60 * 1000;

/**
 * Bands:
 *   first     the first unlock of the day — the one that sets the tone
 *   again     picked it up again within AGAIN_MS of the last window closing
 *   morning   05:00–11:59
 *   afternoon 12:00–16:59
 *   evening   17:00–21:59
 *   night     22:00–04:59
 *   any       fits any moment; the fallback pool
 */
export const PROMPTS = [
  // --- first unlock of the day -------------------------------------------
  { id: 'first-real-thing', band: 'first', text: 'What is the first real thing you will do today? Not the easiest one — the first.' },
  { id: 'first-true-tonight', band: 'first', text: 'Write the sentence you want to be true by tonight.' },
  { id: 'first-before-feed', band: 'first', text: 'Before anything else decides for you: what matters today?' },
  { id: 'first-slept', band: 'first', text: 'How did you sleep, and what do you need today? A few words each.' },
  { id: 'first-carried-over', band: 'first', text: 'What carried over from yesterday that you would rather not look at?' },

  // --- picked it up again, minutes later ----------------------------------
  { id: 'again-what-changed', band: 'again', text: 'You were just here. What changed?' },
  { id: 'again-looking-for', band: 'again', text: 'Second time in a few minutes. What are you actually looking for?' },
  { id: 'again-nothing-new', band: 'again', text: 'Nothing new has arrived since you last looked. Write what you hoped had.' },
  { id: 'again-avoiding', band: 'again', text: 'Name the thing you are avoiding by picking this up again.' },
  { id: 'again-last-window', band: 'again', text: 'What did you get out of the last window? Be honest — "nothing" is a fine answer to write.' },
  { id: 'again-interrupt', band: 'again', text: 'Did something interrupt you, or did you interrupt yourself?' },

  // --- morning -------------------------------------------------------------
  { id: 'morning-one-thing', band: 'morning', text: 'What is one thing you could finish before lunch?' },
  { id: 'morning-stuck', band: 'morning', text: 'What is the actual next step on the thing you are stuck on?' },
  { id: 'morning-working-on', band: 'morning', text: 'One sentence on what you are working on today.' },

  // --- afternoon -----------------------------------------------------------
  { id: 'afternoon-unfinished', band: 'afternoon', text: 'What is still unfinished from this morning?' },
  { id: 'afternoon-made', band: 'afternoon', text: 'What have you made today, rather than read?' },
  { id: 'afternoon-twenty', band: 'afternoon', text: 'What could you finish in the next twenty minutes?' },
  { id: 'afternoon-tired-or-bored', band: 'afternoon', text: 'Are you tired or bored? They want different things.' },

  // --- evening -------------------------------------------------------------
  { id: 'evening-made-today', band: 'evening', text: 'What did you make today? Anything counts.' },
  { id: 'evening-better', band: 'evening', text: 'One thing that went better than you expected.' },
  { id: 'evening-learned', band: 'evening', text: 'Name one thing you learned today.' },
  { id: 'evening-tomorrow', band: 'evening', text: 'What is the one thing you want waiting for you tomorrow morning?' },

  // --- night ---------------------------------------------------------------
  { id: 'night-hoping', band: 'night', text: 'It is late. What are you hoping to find on here?' },
  { id: 'night-morning', band: 'night', text: 'Will this still matter in the morning?' },
  { id: 'night-sleep-cost', band: 'night', text: 'What would going to sleep right now actually cost you?' },
  { id: 'night-putting-off', band: 'night', text: 'Name the thing you are putting off by picking this up.' },
  { id: 'night-today-sentence', band: 'night', text: 'Today, in one sentence. Then decide whether you still need the screen.' },

  // --- any time ------------------------------------------------------------
  { id: 'any-because', band: 'any', text: 'Finish this: I picked up my phone because ___' },
  { id: 'any-which-app', band: 'any', text: 'Which app, and what for? If you cannot say, put it down.' },
  { id: 'any-ten-seconds', band: 'any', text: 'What were you doing ten seconds ago?' },
  { id: 'any-instead', band: 'any', text: 'If the screen stayed black for ten more minutes, what would you do instead?' },
  { id: 'any-room', band: 'any', text: 'Describe the room you are in.' },
  { id: 'any-hear', band: 'any', text: 'What can you hear right now?' },
  { id: 'any-who-for', band: 'any', text: 'Who are you doing this for?' },
  { id: 'any-rather-not', band: 'any', text: 'What is the thing you would rather not write down right now?' },
  { id: 'any-next-week', band: 'any', text: 'What problem would you like solved by this time next week?' },
  { id: 'any-one-thing-back', band: 'any', text: 'Name the one thing you will do when you put this down again.' },
  { id: 'any-body', band: 'any', text: 'How does your body feel? Start with your shoulders and your jaw.' },
  { id: 'any-told-someone', band: 'any', text: 'What would you tell someone who asked how your day is going?' },
];

/**
 * Which band this moment belongs to.
 *
 * `again` beats everything, including the first unlock of the day: a second
 * pickup four minutes later is the moment the gate most needs to name, and
 * "what matters today?" would be asking the wrong question twice.
 */
export function bandFor({ now = Date.now(), lastClosedAt = 0, unlocksToday = 0 } = {}) {
  if (lastClosedAt > 0 && now - lastClosedAt < AGAIN_MS) return 'again';
  if (unlocksToday === 0) return 'first';

  const hour = new Date(now).getHours();
  if (hour >= 22 || hour < 5) return 'night';
  if (hour < 12) return 'morning';
  if (hour < 17) return 'afternoon';
  return 'evening';
}

/** Every prompt in a band, in declaration order. */
export function promptsFor(band) {
  return PROMPTS.filter((p) => p.band === band);
}

/**
 * Pick a prompt for this moment.
 *
 * `recent` is the ids last shown, newest first. A prompt you answered an hour
 * ago has lost most of its power to stop you, so it is skipped while anything
 * else in the band is available. The band's own prompts come first; `any` is
 * the fallback, not a dilution of them.
 */
export function pickPrompt({
  now = Date.now(),
  lastClosedAt = 0,
  unlocksToday = 0,
  recent = [],
  seed = now,
} = {}) {
  const band = bandFor({ now, lastClosedAt, unlocksToday });
  const seen = new Set(recent);

  const unseen = (list) => list.filter((p) => !seen.has(p.id));

  // In band, then in band ignoring `recent`, then anywhere. The last two only
  // matter once a band is exhausted, which is exactly when repeating is better
  // than showing nothing.
  const pool =
    unseen(promptsFor(band)).length ? unseen(promptsFor(band))
    : unseen(promptsFor('any')).length ? unseen(promptsFor('any'))
    : promptsFor(band).length ? promptsFor(band)
    : PROMPTS;

  return pool[Math.abs(Math.floor(seed)) % pool.length];
}
