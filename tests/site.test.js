import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * What a stranger sees before they install anything.
 *
 * A missing title, a relative share image, or a header that was dropped from
 * netlify.toml all look fine when you open the file locally. They are wrong
 * in a link preview and in the headers the live site actually sends.
 */

const index = readFileSync(join(ROOT, 'site/index.html'), 'utf8');
const netlify = readFileSync(join(ROOT, 'netlify.toml'), 'utf8');
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');

test('the landing page names itself for browsers and link previews', () => {
  assert.match(index, /<title>Free Radicals — post before you scroll<\/title>/);
  assert.match(index, /<meta name="description" content="[^"]{20,}"/);
  assert.match(index, /rel="canonical" href="https:\/\/free-radicals\.netlify\.app\/"/);
  assert.match(index, /property="og:title"/);
  assert.match(index, /property="og:description"/);
  assert.match(index, /property="og:type" content="website"/);
  assert.match(index, /property="og:url" content="https:\/\/free-radicals\.netlify\.app\/"/);
  assert.match(
    index,
    /property="og:image" content="https:\/\/free-radicals\.netlify\.app\/img\/01-blocked\.jpg"/,
  );
  assert.match(index, /name="twitter:card" content="summary_large_image"/);
  assert.match(index, /rel="icon" href="\/favicon\.svg"/);
});

test('netlify keeps the build and serves the standard security headers', () => {
  assert.match(netlify, /publish = "site"/);
  assert.match(netlify, /command = "npm run build:site"/);
  assert.match(netlify, /from = "\/privacy"/);
  assert.match(netlify, /from = "\/download"/);
  assert.match(netlify, /from = "\/source"/);
  assert.ok(netlify.includes('Content-Security-Policy = "'));
  assert.ok(netlify.includes('X-Frame-Options = "DENY"'));
  assert.ok(netlify.includes('X-Content-Type-Options = "nosniff"'));
  assert.ok(netlify.includes('Referrer-Policy = "strict-origin-when-cross-origin"'));
  assert.ok(netlify.includes('Permissions-Policy = "camera=(), microphone=(), geolocation=()"'));
  assert.ok(netlify.includes('Strict-Transport-Security = "max-age=31536000; includeSubDomains"'));
});

test('the readme points at the live site, the dev commands, and the architecture', () => {
  assert.match(readme, /https:\/\/free-radicals\.netlify\.app/);
  assert.match(readme, /npm ci/);
  assert.match(readme, /npm test/);
  assert.match(readme, /npm run build/);
  assert.match(readme, /npm run build:site/);
  assert.match(readme, /docs\/ARCHITECTURE\.md/);
});

test('the license is MIT, copyright 2026 Elliot Roth', () => {
  const license = readFileSync(join(ROOT, 'LICENSE'), 'utf8');
  assert.match(license, /^MIT License/);
  assert.match(license, /Copyright \(c\) 2026 Elliot Roth/);
});
