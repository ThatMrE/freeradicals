#!/usr/bin/env node
/**
 * Known advisories in everything we install.
 *
 *   node tools/audit.mjs
 *
 * The repo has two dependency trees — the extension and tooling at the root,
 * and the React Native app under mobile/app — and Dependabot watches both. A
 * gate that checked only one would be a false green, so this checks both.
 *
 * Why this exists at all: the overrides in package.json that hold `css-what`
 * and `minimatch` past their vulnerable majors are guarded by tests that read
 * the lockfile's shape. Those catch an override being dropped. They cannot
 * catch a *new* advisory filed against something already installed, because
 * nothing in the lockfile changes when that happens. Only asking the registry
 * does.
 *
 * It fails on high and critical and reports the rest. Every dependency here is
 * build-and-test tooling that never reaches a store package, so a fresh
 * moderate with no fix yet should not be able to block a release — but it
 * should still be visible. Set FR_AUDIT_LEVEL=moderate to tighten that.
 *
 * Exit codes: 0 clean, 1 something at or above the floor, 2 bad arguments,
 * 3 a tree could not be audited at all. Preflight treats 3 as a skip, because
 * an npm outage should not block a release — but an audit that did not run is
 * not an audit that found nothing, and it is never reported as a pass.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TREES = ['.', 'mobile/app'];

const ORDER = ['info', 'low', 'moderate', 'high', 'critical'];
const FLOOR = ORDER.indexOf(process.env.FR_AUDIT_LEVEL || 'high');
if (FLOOR < 0) {
  console.error(`FR_AUDIT_LEVEL must be one of ${ORDER.join(', ')}`);
  process.exit(2);
}

/** @returns {{tree: string, advisories?: object[], unavailable?: string}} */
function audit(tree) {
  const cwd = join(ROOT, tree);
  if (!existsSync(join(cwd, 'package-lock.json'))) {
    return { tree, unavailable: 'no package-lock.json' };
  }

  const res = spawnSync('npm', ['audit', '--json'], {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });

  let report;
  try {
    report = JSON.parse(res.stdout);
  } catch {
    // npm writes nothing parseable when it cannot reach the registry at all.
    const why = (res.stderr || '').trim().split('\n').pop() || `npm exited ${res.status}`;
    return { tree, unavailable: why };
  }

  // A reachable registry always yields `vulnerabilities`, even when empty.
  // Anything else is npm reporting its own failure in JSON.
  if (!report.vulnerabilities) {
    const said = report.error?.summary || report.error?.code;
    return { tree, unavailable: said || `npm returned no audit data (exit ${res.status})` };
  }

  const advisories = Object.entries(report.vulnerabilities)
    .map(([name, v]) => ({ name, severity: v.severity, fixable: v.fixAvailable !== false }))
    .sort((a, b) => ORDER.indexOf(b.severity) - ORDER.indexOf(a.severity));
  return { tree, advisories };
}

const results = TREES.map(audit);

let blocking = 0;
let tolerated = 0;
let unavailable = 0;

for (const r of results) {
  const label = r.tree === '.' ? 'root' : r.tree;
  if (r.unavailable) {
    unavailable += 1;
    console.log(`  ? ${label.padEnd(12)} could not audit: ${r.unavailable}`);
    continue;
  }
  if (!r.advisories.length) {
    console.log(`  ✓ ${label.padEnd(12)} no known advisories`);
    continue;
  }
  const bad = r.advisories.filter((a) => ORDER.indexOf(a.severity) >= FLOOR);
  const rest = r.advisories.filter((a) => ORDER.indexOf(a.severity) < FLOOR);
  blocking += bad.length;
  tolerated += rest.length;
  console.log(`  ${bad.length ? '✗' : '!'} ${label.padEnd(12)} ${r.advisories.length} advisory/advisories`);
  for (const a of r.advisories) {
    const mark = ORDER.indexOf(a.severity) >= FLOOR ? '✗' : '·';
    console.log(`      ${mark} ${a.severity.padEnd(9)} ${a.name}${a.fixable ? '' : '  (no fix published)'}`);
  }
}

console.log('');
if (unavailable) {
  console.log(`${unavailable} tree(s) could not be audited — that is not a pass.`);
  process.exit(3);
}
if (tolerated) {
  console.log(`${tolerated} advisory/advisories below ${ORDER[FLOOR]} — reported, not blocking.`);
}
if (blocking) {
  console.log(`\n${blocking} advisory/advisories at ${ORDER[FLOOR]} or above.`);
  console.log('Run `npm audit fix` in the tree named above; if no upstream release');
  console.log('fixes it, an override in package.json may be the only way out — see');
  console.log('the css-what and minimatch notes in tests/package.test.js.');
  process.exit(1);
}
if (!tolerated) console.log('No known advisories in either dependency tree.');
