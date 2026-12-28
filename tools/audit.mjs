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
 * A few advisories have no released fix at all — not "no fix yet", but no
 * combination of published versions that resolves them. Those are listed in
 * EXCUSED below, pinned to specific advisory IDs. An excused advisory is still
 * printed on every run, with the reason and what would make it fixable; it just
 * does not fail the build. See the rules above EXCUSED — in particular that an
 * excuse matching nothing is itself a failure, so these cannot quietly outlive
 * the problem they were written for.
 *
 * Exit codes: 0 clean, 1 something at or above the floor or a stale excuse,
 * 2 bad arguments, 3 a tree could not be audited at all. Preflight treats 3 as
 * a skip, because an npm outage should not block a release — but an audit that
 * did not run is not an audit that found nothing, and it is never reported as
 * a pass.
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

/**
 * Advisories that no released version can fix, and so do not fail the build.
 *
 * The rules this list plays by, because an allowlist that bends is worse than
 * no allowlist:
 *
 *   - Pinned to advisory IDs, not to a package name. A seventh advisory filed
 *     against the same package is NOT excused: it blocks, and someone looks.
 *   - Scoped to one tree. An excuse for the root does not cover mobile/app.
 *   - A package is excused only if EVERY advisory reaching it is excused. The
 *     chain below reaches seven packages; if any of them picks up an unrelated
 *     advisory tomorrow, that one still blocks.
 *   - Still printed, every run, with its reason. Excused is not hidden.
 *   - An excuse that matches nothing FAILS the build. When the fix finally
 *     ships, the next run says so and the entry has to go. That is what keeps
 *     this list from becoming permanent by inertia.
 */
const EXCUSED = [
  {
    tree: '.',
    root: 'domutils',
    // The six DoS advisories against domutils <=4.0.2, as of 2026-12-23.
    advisories: [
      'GHSA-42h4-gpjh-8xhf', 'GHSA-qx47-vpjg-465w', 'GHSA-f3vc-4w2g-4762',
      'GHSA-5pwf-qwq7-cwxj', 'GHSA-pvqx-4ghw-x6gp', 'GHSA-67qx-9g9r-35qr',
    ],
    why: 'no released cheerio stack leaves the vulnerable line; two overrides tried and both break addons-linter',
    recheck: 'cheerio-select publishing a release that takes css-select 7 — then re-try the domutils 4 + css-select 7 override',
    detail: 'tests/package.test.js',
  },
];

/** The advisory id npm reports, preferring the GHSA over its own number. */
function advisoryId(via) {
  const last = String(via.url || '').split('/').pop();
  return last.startsWith('GHSA-') ? last : String(via.source);
}

/**
 * Which packages a vulnerability actually originates from, and under which
 * advisories. npm reports the whole chain as vulnerable — seven entries for one
 * bad parser — with `via` holding package names for the inherited ones and
 * advisory objects for the root. Walking back to the roots is what lets an
 * excuse name one package and cover its dependents without naming them, while
 * still catching anything that arrives by another path.
 *
 * @returns {Map<string, Set<string>>} root package -> advisory ids
 */
function rootsOf(name, vulns, memo = new Map()) {
  const cached = memo.get(name);
  if (cached) return cached;

  const roots = new Map();
  memo.set(name, roots); // Set before recursing: a cycle resolves to what we have.

  for (const via of vulns[name]?.via || []) {
    if (typeof via === 'object') {
      if (!roots.has(name)) roots.set(name, new Set());
      roots.get(name).add(advisoryId(via));
      continue;
    }
    for (const [root, ids] of rootsOf(via, vulns, memo)) {
      if (!roots.has(root)) roots.set(root, new Set());
      for (const id of ids) roots.get(root).add(id);
    }
  }
  return roots;
}

/**
 * The excuse covering this vulnerability, if one does.
 *
 * Every root must be excused, and every advisory under each root must be named
 * by that excuse. A single unlisted advisory anywhere in the chain means the
 * whole thing blocks.
 */
function excuseFor(tree, roots) {
  if (!roots.size) return null;

  let used = null;
  for (const [root, ids] of roots) {
    const excuse = EXCUSED.find((e) => e.tree === tree && e.root === root);
    if (!excuse) return null;
    if ([...ids].some((id) => !excuse.advisories.includes(id))) return null;
    used = excuse;
  }
  return used;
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

  const vulns = report.vulnerabilities;
  const memo = new Map();
  const advisories = Object.entries(vulns)
    .map(([name, v]) => ({
      name,
      severity: v.severity,
      fixable: v.fixAvailable !== false,
      excuse: excuseFor(tree, rootsOf(name, vulns, memo)),
    }))
    .sort((a, b) => ORDER.indexOf(b.severity) - ORDER.indexOf(a.severity));
  return { tree, advisories };
}

const results = TREES.map(audit);

let blocking = 0;
let tolerated = 0;
let unavailable = 0;
let excused = 0;
const excusesUsed = new Set();
const rootsSeen = new Set();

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
  const atFloor = (a) => ORDER.indexOf(a.severity) >= FLOOR;
  const bad = r.advisories.filter((a) => atFloor(a) && !a.excuse);
  const waived = r.advisories.filter((a) => atFloor(a) && a.excuse);
  const rest = r.advisories.filter((a) => !atFloor(a));
  blocking += bad.length;
  excused += waived.length;
  tolerated += rest.length;
  for (const a of waived) excusesUsed.add(a.excuse);
  for (const a of r.advisories) rootsSeen.add(`${r.tree}\u0000${a.name}`);

  console.log(`  ${bad.length ? '✗' : '!'} ${label.padEnd(12)} ${r.advisories.length} advisory/advisories`);
  for (const a of r.advisories) {
    const mark = a.excuse ? '~' : atFloor(a) ? '✗' : '·';
    const note = a.excuse ? '  (excused)' : a.fixable ? '' : '  (no fix published)';
    console.log(`      ${mark} ${a.severity.padEnd(9)} ${a.name}${note}`);
  }
}

console.log('');

// Printed on every run, not only when something changes. An excuse nobody reads
// is an excuse nobody revisits.
for (const e of excusesUsed) {
  console.log(`~ ${e.advisories.length} advisory/advisories excused in ${e.tree === '.' ? 'root' : e.tree}: ${e.root}`);
  console.log(`    why:     ${e.why}`);
  console.log(`    recheck: ${e.recheck}`);
  if (e.detail) console.log(`    detail:  ${e.detail}`);
}

// An excuse that covers nothing has outlived its problem — but there are two
// ways to cover nothing, and they need different words. If the package it names
// has no advisories left, the fix shipped and the entry should go. If the
// package is still flagged under advisories the entry does not list, nothing is
// fixed: the advisories moved, and those are already blocking below. Calling
// that second case "stale" would tell someone to delete the excuse at the exact
// moment the problem got worse.
const unused = unavailable ? [] : EXCUSED.filter((e) => !excusesUsed.has(e));
const gone = unused.filter((e) => !rootsSeen.has(`${e.tree}\u0000${e.root}`));
const changed = unused.filter((e) => rootsSeen.has(`${e.tree}\u0000${e.root}`));

for (const e of changed) {
  console.log(`✗ the excuse for ${e.root} no longer matches its advisories.`);
  console.log('    The package is still flagged, under advisory ids this entry does not');
  console.log('    list, so nothing here is fixed. They are blocking above. Read the new');
  console.log('    advisory before deciding whether it belongs in the list.');
}
for (const e of gone) {
  console.log(`✓ the excuse for ${e.root} (${e.tree === '.' ? 'root' : e.tree}) is no longer needed.`);
  console.log(`    Nothing is flagged against it any more — ${e.recheck.split(' — ')[0]}, or`);
  console.log('    the advisories were withdrawn. Delete the entry from tools/audit.mjs:');
  console.log('    an excuse kept past its problem is how an allowlist stops meaning');
  console.log('    anything. This failure is the reminder, and it is the only thing');
  console.log('    standing between this list and permanence.');
}

if (unavailable) {
  console.log(`${unavailable} tree(s) could not be audited — that is not a pass.`);
  process.exit(3);
}
if (tolerated) {
  console.log(`${tolerated} advisory/advisories below ${ORDER[FLOOR]} — reported, not blocking.`);
}
if (gone.length || changed.length) {
  if (blocking) {
    console.log(`\n${blocking} advisory/advisories at ${ORDER[FLOOR]} or above.`);
  }
  process.exit(1);
}
if (blocking) {
  console.log(`\n${blocking} advisory/advisories at ${ORDER[FLOOR]} or above.`);
  console.log('Run `npm audit fix` in the tree named above; if no upstream release');
  console.log('fixes it, an override in package.json may be the only way out — see');
  console.log('the css-what and minimatch notes in tests/package.test.js.');
  process.exit(1);
}
if (!tolerated && !excused) console.log('No known advisories in either dependency tree.');
