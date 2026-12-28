#!/usr/bin/env node
/**
 * Captures the mobile app's screens for the site.
 *
 *   node tools/capture-app.mjs
 *
 * The screens are the app's own: mobile/app/src/*, over mobile/bridge and the
 * same core/ gate, rendered by react-native-web and driven at phone size. What
 * that buys is that these images cannot drift from the app — change a screen
 * and re-run, and the site shows the change.
 *
 * What it is not: an Android build. React Native's own components render here,
 * not Android's, so spacing and the system font differ from a device by a hair.
 * The site says so next to the images rather than implying an emulator.
 *
 * Two substitutions, both only for this harness:
 *   - `react-native`  -> `react-native-web`
 *   - AsyncStorage    -> an in-memory map, so each run starts from a clean
 *                        install rather than from whatever the last one wrote.
 */
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'mobile/app/src');

/**
 * Two framings of the same screens. The site wants something that fits a phone
 * bezel on a web page; Google Play wants portrait PNGs between 320 and 3840
 * pixels on a side, which at a real phone's pixel density means rendering the
 * same 360-point-wide screen at 3x.
 */
const STORE = process.argv.includes('--store');
const OUT = STORE ? join(ROOT, 'store/play/screenshots') : join(ROOT, 'site/img');
const VIEWPORT = STORE ? { width: 360, height: 780 } : { width: 390, height: 844 };
const SCALE = STORE ? 3 : 2;

const POST = 'Shipped the earned-window rule today. The clock is now priced by the post: '
  + 'write more, and the gate hands back more of the feed. Five minutes is only the floor.';

/* ---------- build the app for the browser ---------- */

const work = mkdtempSync(join(tmpdir(), 'fr-app-'));

// The AsyncStorage 3.x surface mobile/bridge/storage.js actually calls:
// getMany/setMany/removeMany, taking and returning plain objects.
//
// This stub implemented the 1.x names (multiGet/multiSet/multiRemove) long
// after the adapter moved. The gate then threw on its first read, failed to
// load and failed to save, and every post silently did nothing — so the run
// captured the compose screen and labelled it "03-home", and the next step
// timed out looking for a Settings link that a stuck screen never shows.
writeFileSync(join(work, 'async-storage-stub.js'), `
const store = new Map();
export default {
  async getMany(keys) {
    return Object.fromEntries(keys.map((k) => [k, store.has(k) ? store.get(k) : null]));
  },
  async setMany(entries) { for (const [k, v] of Object.entries(entries)) store.set(k, v); },
  async removeMany(keys) { for (const k of keys) store.delete(k); },
  async getItem(k) { return store.has(k) ? store.get(k) : null; },
  async setItem(k, v) { store.set(k, v); },
  async removeItem(k) { store.delete(k); },
};
`);

writeFileSync(join(work, 'entry.jsx'), `
import React from 'react';
import { createRoot } from 'react-dom/client';

import App from ${JSON.stringify(join(APP, 'App.jsx'))};
import BlockOnly from ${JSON.stringify(join(APP, 'BlockOnly.jsx'))};

const view = new URLSearchParams(location.search).get('view');

// Three surfaces from the same component. 'device' is the phone-wide gate,
// which differs from the app gate only in what it says it is holding shut —
// the rules, the meter and the price are the same code.
const render = {
  overlay: <BlockOnly appId="com.instagram.android" />,
  device: <BlockOnly mode="device" />,
}[view] || <App />;

createRoot(document.getElementById('root')).render(render);
`);

await build({
  entryPoints: [join(work, 'entry.jsx')],
  bundle: true,
  outfile: join(work, 'app.js'),
  jsx: 'transform',
  loader: { '.js': 'jsx' },
  define: { 'process.env.NODE_ENV': '"production"', __DEV__: 'false' },
  alias: {
    'react-native': 'react-native-web',
    '@react-native-async-storage/async-storage': join(work, 'async-storage-stub.js'),
    // The app has its own copy of React; two Reacts in one bundle means hooks
    // throw on the first render. Everything resolves to the root copy.
    react: join(ROOT, 'node_modules/react'),
    'react-dom': join(ROOT, 'node_modules/react-dom'),
  },
  nodePaths: [join(ROOT, 'node_modules')],
  absWorkingDir: ROOT,
  logLevel: 'warning',
});

writeFileSync(join(work, 'index.html'), `<!doctype html>
<meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  html, body, #root { height: 100%; margin: 0; background: #0b0d12; }
  #root { display: flex; flex-direction: column; }
</style>
<div id="root"></div>
<script src="app.js"></script>
`);

/* ---------- serve it ---------- */

const server = createServer((req, res) => {
  const file = req.url.startsWith('/app.js') ? 'app.js' : 'index.html';
  res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(readFileSync(join(work, file)));
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;

/* ---------- drive it ---------- */

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ channel: 'chromium' });
const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: SCALE });

// A thrown render or a failed step otherwise surfaces only as a locator
// timeout thirty seconds later, pointing at whichever click came next rather
// than at what actually broke.
context.on('page', (page) => {
  page.on('pageerror', (e) => console.error(`  ! page error: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') console.error(`  ! ${m.type()}: ${m.text()}`);
  });
});

async function shot(page, name) {
  const file = join(OUT, STORE ? `${name}.png` : `app-${name}.jpg`);
  await page.screenshot(STORE ? { path: file } : { path: file, type: 'jpeg', quality: 72 });
  console.log(`  ${file.slice(ROOT.length + 1)}`);
}

try {
  /* The overlay: what Android's service puts over a blocked app. */
  const overlay = await context.newPage();
  await overlay.goto(`${base}/?view=overlay`, { waitUntil: 'load' });
  await overlay.waitForTimeout(800);
  await shot(overlay, '01-overlay');

  await overlay.getByPlaceholder(/what/i).first().fill(POST);
  await overlay.waitForTimeout(400);
  await shot(overlay, '02-earning');
  await overlay.close();

  /* The phone-wide gate: what lands the moment the phone is unlocked. */
  const device = await context.newPage();
  await device.goto(`${base}/?view=device`, { waitUntil: 'load' });
  await device.waitForTimeout(800);
  await shot(device, '05-device-gate');

  await device.getByPlaceholder(/what/i).first().fill(POST);
  await device.waitForTimeout(400);
  await shot(device, '06-device-earning');
  await device.close();

  /* The app itself: write, then home with the window running, then settings. */
  const app = await context.newPage();
  await app.goto(base, { waitUntil: 'load' });
  await app.waitForTimeout(800);

  await app.getByText('Write something').click();
  await app.waitForTimeout(400);
  await app.getByPlaceholder(/what/i).first().fill(POST);
  await app.waitForTimeout(300);
  await app.getByText(/^Post & open/).first().click();
  await app.waitForTimeout(900);
  await shot(app, '03-home');

  await app.getByText('Settings').first().click().catch(async (e) => {
    console.error(`  ! could not reach Settings. The screen reads:\n${await app.locator('body').innerText()}`);
    throw e;
  });
  await app.waitForTimeout(600);
  await shot(app, '04-settings');
} finally {
  await browser.close();
  server.close();
}
