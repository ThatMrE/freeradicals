#!/usr/bin/env node
/**
 * Checks the built site: every local link resolves to a file that exists.
 *
 *   node tools/check-site.mjs      (after `npm run build:site`)
 *
 * The download links are the ones worth guarding. They point at generated
 * files, so a rename in the build script breaks them silently and the first
 * person to find out is someone clicking a 404 on the install page.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = join(dirname(fileURLToPath(import.meta.url)), '..', 'site');
// Recursive: the OAuth landing page lives in site/oauth/, and a page nobody
// scans is a page whose broken links and blocked scripts nobody finds.
const htmlUnder = (dir, prefix = '') => readdirSync(join(SITE, dir), { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory()
    ? htmlUnder(join(dir, entry.name), `${prefix}${entry.name}/`)
    : (entry.name.endsWith('.html') ? [`${prefix}${entry.name}`] : [])));
const pages = htmlUnder('.');
const problems = [];
let checked = 0;

// Anything netlify.toml answers with a redirect rather than a file.
const REDIRECTS = new Set(['/privacy', '/download', '/source']);

for (const pageName of pages) {
  const html = readFileSync(join(SITE, pageName), 'utf8');
  for (const [, url] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    if (!url.startsWith('/') || url.startsWith('//')) continue; // external or in-page
    const path = url.split('#')[0].split('?')[0];
    if (path === '/' || REDIRECTS.has(path)) continue;
    checked += 1;
    if (!existsSync(join(SITE, path))) problems.push(`${pageName} -> ${path}`);
  }
}

// netlify.toml serves the site under a CSP with no 'unsafe-inline' and no
// script-src at all. A browser silently ignores what that forbids, so the page
// renders subtly wrong in production and correctly on a local file:// open.
// Check the pages against the policy actually being served.
// netlify.toml carries more than one policy now: the site-wide one, and a
// narrower one for /oauth/*, which is the single page allowed a script. Match
// each page against the most specific block that covers it, or a page would be
// checked against a policy that is not the one serving it — in either
// direction.
const toml = readFileSync(join(SITE, '..', 'netlify.toml'), 'utf8');
const policies = [...toml.matchAll(
  /for = "([^"]+)"\s*\[headers\.values\]\s*Content-Security-Policy = "([^"]+)"/g,
)].map(([, forPath, policy]) => ({ forPath, policy }));

if (!policies.length) {
  problems.push('netlify.toml declares no Content-Security-Policy');
} else {
  const policyFor = (pageName) => {
    const path = `/${pageName}`;
    const matches = policies.filter(({ forPath }) => {
      const base = forPath.replace(/\*$/, '');
      return forPath.endsWith('*') ? path.startsWith(base) : path === forPath;
    });
    // Longest prefix wins, which is how a specific rule is meant to beat /*.
    return matches.sort((a, b) => b.forPath.length - a.forPath.length)[0]?.policy ?? '';
  };

  for (const pageName of pages) {
    const csp = policyFor(pageName);
    const directive = (name) => new RegExp(`(?:^|;)\\s*${name} ([^;]+)`).exec(csp)?.[1] ?? '';
    const styleSrc = directive('style-src') || directive('default-src');
    const scriptSrc = directive('script-src') || directive('default-src');
    const html = readFileSync(join(SITE, pageName), 'utf8');
    if (/ style="/.test(html) && !styleSrc.includes("'unsafe-inline'")) {
      problems.push(`${pageName} uses inline style attributes, which style-src (${styleSrc.trim()}) drops`);
    }
    if (/<script/i.test(html) && (scriptSrc.includes("'none'") || !scriptSrc)) {
      problems.push(`${pageName} has a script tag, which script-src (${scriptSrc.trim()}) blocks`);
    }
  }
}

// Link previews ignore a relative og:image, and a page with no title is what
// a shared link falls back to the URL for. Both are invisible when you open
// the file yourself.
for (const pageName of pages) {
  const html = readFileSync(join(SITE, pageName), 'utf8');
  if (!/<title>[^<]+<\/title>/.test(html)) problems.push(`${pageName} has no <title>`);
  if (!/<meta name="description" content="[^"]+"/.test(html)) {
    problems.push(`${pageName} has no meta description`);
  }
  if (!/property="og:title"/.test(html) || !/property="og:description"/.test(html)) {
    problems.push(`${pageName} is missing Open Graph title or description`);
  }
  if (!/property="og:image" content="https:\/\/[^"]+"/.test(html)) {
    problems.push(`${pageName} og:image is missing or not an absolute URL`);
  }
  if (!/rel="icon" href="\/favicon\.svg"/.test(html)) problems.push(`${pageName} has no favicon`);
}

if (!pages.includes('privacy.html')) problems.push('privacy.html was not generated');
if (!existsSync(join(SITE, 'downloads/checksums.txt'))) problems.push('downloads/checksums.txt missing');

for (const p of problems) console.error(`broken: ${p}`);
console.log(`${pages.length} pages, ${checked} local links checked, ${problems.length} broken`);
process.exit(problems.length ? 1 : 0);
