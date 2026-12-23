import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// The excuse list is the part of the audit most likely to quietly stop meaning
// anything, so it is tested against a fake registry rather than trusted. A stub
// `npm` on PATH lets the real script run end to end — root resolution, excuse
// matching, staleness, exit codes — over advisories that do not exist.
function runAudit(trees) {
  const dir = mkdtempSync(join(tmpdir(), 'fr-audit-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(dir, 'root.json'), JSON.stringify(trees.root ?? { vulnerabilities: {} }));
  writeFileSync(join(dir, 'mobile.json'), JSON.stringify(trees.mobile ?? { vulnerabilities: {} }));

  // npm audit is the only npm call the script makes; cwd says which tree.
  writeFileSync(join(bin, 'npm'), [
    '#!/bin/sh',
    'case "$PWD" in',
    '  */mobile/app) cat "$FR_FIXTURES/mobile.json" ;;',
    '  *) cat "$FR_FIXTURES/root.json" ;;',
    'esac',
  ].join('\n'));
  chmodSync(join(bin, 'npm'), 0o755);

  const res = spawnSync(process.execPath, ['tools/audit.mjs'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FR_FIXTURES: dir },
  });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

const DOMUTILS_IDS = [
  'GHSA-42h4-gpjh-8xhf', 'GHSA-qx47-vpjg-465w', 'GHSA-f3vc-4w2g-4762',
  'GHSA-5pwf-qwq7-cwxj', 'GHSA-pvqx-4ghw-x6gp', 'GHSA-67qx-9g9r-35qr',
];

/** The real shape npm reports: the root owns advisory objects, dependents name it. */
function domutilsChain(ids = DOMUTILS_IDS) {
  const advisory = (id) => ({
    source: 1,
    url: `https://github.com/advisories/${id}`,
    severity: 'high',
    title: `domutils: ${id}`,
    range: '<=4.0.2',
  });
  return {
    vulnerabilities: {
      domutils: { severity: 'high', fixAvailable: false, via: ids.map(advisory) },
      'css-select': { severity: 'high', fixAvailable: false, via: ['domutils'] },
      htmlparser2: { severity: 'high', fixAvailable: false, via: ['domutils'] },
      'cheerio-select': { severity: 'high', fixAvailable: false, via: ['css-select', 'domutils'] },
      cheerio: { severity: 'high', fixAvailable: false, via: ['cheerio-select', 'domutils', 'htmlparser2'] },
      'addons-linter': { severity: 'high', fixAvailable: false, via: ['cheerio'] },
      'web-ext': { severity: 'high', fixAvailable: false, via: ['addons-linter'] },
    },
  };
}

test('the known domutils chain is excused, and still reported', () => {
  const { status, out } = runAudit({ root: domutilsChain() });
  assert.equal(status, 0, `expected a pass, got:\n${out}`);
  assert.match(out, /excused/, 'an excused advisory must still be printed');
  assert.match(out, /cheerio-select publishing a release/, 'the recheck condition must be printed');
  // All seven, not just the root: silence about the dependents would misreport.
  for (const name of ['domutils', 'cheerio', 'web-ext', 'addons-linter']) {
    assert.match(out, new RegExp(name), `${name} should still appear`);
  }
});

test('a seventh advisory against the same package is NOT excused', () => {
  const { status, out } = runAudit({
    root: domutilsChain([...DOMUTILS_IDS, 'GHSA-newnewnew-0000']),
  });
  assert.equal(status, 1, `an unlisted advisory must block, got:\n${out}`);
  assert.match(out, /at high or above/);
});

test('an unrelated advisory elsewhere in the chain still blocks', () => {
  const chain = domutilsChain();
  // cheerio picks up a problem of its own, on top of what it inherits.
  chain.vulnerabilities.cheerio.via = [
    'cheerio-select', 'domutils', 'htmlparser2',
    {
      source: 2,
      url: 'https://github.com/advisories/GHSA-cheerio-own-1',
      severity: 'high',
      title: 'cheerio: something of its own',
      range: '<2',
    },
  ];
  const { status, out } = runAudit({ root: chain });
  assert.equal(status, 1, `cheerio's own advisory must block, got:\n${out}`);
});

test('the same chain in another tree is not covered by the root excuse', () => {
  const { status, out } = runAudit({ root: { vulnerabilities: {} }, mobile: domutilsChain() });
  assert.equal(status, 1, `an excuse is scoped to one tree, got:\n${out}`);
});

test('an excuse whose advisories are gone fails, so it cannot outlive them', () => {
  const { status, out } = runAudit({ root: { vulnerabilities: {} } });
  assert.equal(status, 1, `an excuse covering nothing must fail, got:\n${out}`);
  assert.match(out, /no longer needed/);
  assert.match(out, /Delete the entry/);
});

// The two ways of covering nothing read the same to a naive check and mean
// opposite things. Telling someone to delete the excuse at the moment a new
// advisory lands would be the worst possible advice, so the wording is pinned.
test('advisories that changed are not reported as a fix that shipped', () => {
  const { status, out } = runAudit({
    root: domutilsChain(['GHSA-something-else-0001']),
  });
  assert.equal(status, 1, `an unmatched advisory must fail, got:\n${out}`);
  assert.match(out, /no longer matches its advisories/);
  assert.doesNotMatch(out, /no longer needed/, 'nothing was fixed here');
  assert.doesNotMatch(out, /Delete the entry/, 'deleting the excuse now would be wrong');
  assert.match(out, /at high or above/, 'the blocking count must still be reported');
});

test('a registry that cannot be reached is a skip, not a pass or a stale excuse', () => {
  const { status, out } = runAudit({ root: { error: { summary: 'offline' } } });
  assert.equal(status, 3, `unreachable must exit 3, got:\n${out}`);
  assert.doesNotMatch(out, /stale excuse/, 'an outage must not be read as a shipped fix');
});
