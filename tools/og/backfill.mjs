#!/usr/bin/env node
/*
 * backfill.mjs: give every SVG-illustrated entry a 1200x630 JPEG social card.
 *
 * Social sites (X, Facebook, LinkedIn, Slack, iMessage...) do not render SVG,
 * so link previews of the 2026 SVG entries showed nothing. This renders each
 * entry's SVG in headless Chromium (the same engine readers see it in),
 * centre-crops it to 1200x630, writes assets/journal/<stem>-og.jpg, and adds
 * `og_image:` to the post's front matter. Entries that already have og_image
 * are skipped, so it is safe to re-run. New entries get their card from
 * tools/trinity/publish.py and never need this.
 *
 *   cd tools/og && npm install --no-save playwright && npx playwright install chromium
 *   node backfill.mjs            # write
 *   node backfill.mjs --check    # list what would change
 */
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const POSTS = join(REPO, '_posts');
const W = 1200, H = 630, CENTER_Y = 0.45; // same crop as tools/trinity/lib/images.py
const check = process.argv.includes('--check');

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---/;
const jobs = [];
for (const name of readdirSync(POSTS).filter(f => f.endsWith('.md')).sort()) {
  const path = join(POSTS, name);
  const text = readFileSync(path, 'utf8');
  const fm = FM_RE.exec(text);
  if (!fm || /^og_image:/m.test(fm[1])) continue;
  const m = /^image:\s*"?([^"\r\n]+\.svg)"?\s*$/m.exec(fm[1]);
  if (!m) continue;
  const svgPath = join(REPO, m[1].replace(/^\//, ''));
  if (!existsSync(svgPath)) { console.warn(`missing image for ${name}: ${m[1]}`); continue; }
  const ogRel = m[1].replace(/\.svg$/, '-og.jpg');
  jobs.push({ name, path, text, svgPath, ogRel });
}

console.log(`${jobs.length} entries need a social card${check ? ' (check only)' : ''}`);
if (check || !jobs.length) process.exit(0);

// CHROME_PATH lets you reuse an installed Chromium instead of downloading one.
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
const page = await browser.newPage({ deviceScaleFactor: 1 });
let done = 0;
try {
  for (const j of jobs) {
    const svg = readFileSync(j.svgPath, 'utf8');
    const vb = /viewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"/.exec(svg);
    const [vw, vh] = vb ? [Number(vb[1]), Number(vb[2])] : [1600, 900];
    // Cover the 1200x630 card: scale to the wider fit, then crop.
    const scale = Math.max(W / vw, H / vh);
    const rw = Math.round(vw * scale), rh = Math.round(vh * scale);
    await page.setViewportSize({ width: rw, height: rh });
    await page.goto(pathToFileURL(j.svgPath).href, { waitUntil: 'load' });
    await page.waitForTimeout(150); // let filters settle
    const x = Math.round((rw - W) / 2), y = Math.round((rh - H) * CENTER_Y);
    const jpg = await page.screenshot({ type: 'jpeg', quality: 84, clip: { x, y, width: W, height: H } });
    writeFileSync(join(REPO, j.ogRel.replace(/^\//, '')), jpg);

    const line = `og_image: "${j.ogRel}"`;
    const updated = j.text.replace(FM_RE, (all, body) => {
      const eol = all.includes('\r\n') ? '\r\n' : '\n';
      return all.replace(body, body + eol + line);
    });
    writeFileSync(j.path, updated);
    done++;
    console.log(`ok  ${j.name}  (${Math.round(jpg.length / 1024)} KB)`);
  }
} finally {
  await browser.close();
}
console.log(`done: ${done}/${jobs.length}`);
