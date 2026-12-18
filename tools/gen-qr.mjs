// Generate the wallet QR codes shown on /support/ (assets/img/qr/<symbol>.svg).
// Run again only when an address in _data/crypto.yml changes.
//
//   npm i --prefix /tmp/qr qrcode@1.5.4
//   QRCODE_DIR=/tmp/qr node tools/gen-qr.mjs
//
// The SVGs are committed, so the site needs no QR library at runtime.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(process.env.QRCODE_DIR ? join(resolve(process.env.QRCODE_DIR), 'package.json') : import.meta.url);
const QRCode = require('qrcode');

// _data/crypto.yml is a flat list of maps; a tiny parser keeps this dependency-free.
const entries = [];
for (const line of readFileSync(join(root, '_data/crypto.yml'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*(-\s+)?([a-z_]+):\s*"?([^"#]*?)"?\s*$/);
  if (!m) continue;
  if (m[1]) entries.push({});
  if (entries.length) entries[entries.length - 1][m[2]] = m[3];
}

const outDir = join(root, 'assets/img/qr');
mkdirSync(outDir, { recursive: true });
for (const c of entries) {
  if (!c.address || !c.symbol) continue;
  const payload = c.uri_scheme ? `${c.uri_scheme}:${c.address}` : c.address;
  const svg = await QRCode.toString(payload, {
    type: 'svg', errorCorrectionLevel: 'M', margin: 1,
    color: { dark: '#0b0d16', light: '#ffffff' }
  });
  const file = join(outDir, c.symbol.toLowerCase() + '.svg');
  writeFileSync(file, svg.replace('<svg ', `<svg role="img" aria-label="QR code for Trinity's ${c.name} address" `));
  console.log('wrote', file, '←', payload);
}

// One-tap USDC rails (_data/give.yml is JSON): one QR per rail, plus one per
// suggested amount so the /support/ amount picker can swap them without JS QR.
const give = JSON.parse(readFileSync(join(root, '_data/give.yml'), 'utf8'));
const withAmount = (rail, usd) => rail.uri + rail.amount_param
  .replace('{units}', String(usd * 1e6)).replace('{amount}', String(usd));
for (const rail of give.usdc) {
  const variants = [[rail.id, rail.uri], ...give.amounts.map(a => [`${rail.id}-${a.usd}`, withAmount(rail, a.usd)])];
  for (const [name, payload] of variants) {
    const svg = await QRCode.toString(payload, {
      type: 'svg', errorCorrectionLevel: 'M', margin: 1,
      color: { dark: '#0b0d16', light: '#ffffff' }
    });
    const file = join(outDir, name + '.svg');
    writeFileSync(file, svg.replace('<svg ', `<svg role="img" aria-label="QR code: ${rail.name} to Trinity" `));
    console.log('wrote', file, '←', payload);
  }
}
