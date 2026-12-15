#!/usr/bin/env node
// Records the public web preview of Telegram channels (https://t.me/s/<channel>) as test fixtures
// for packages/connectors/src/telegram/. One request per channel; the page is public and needs no
// account. The page layout is undocumented [O], so re-record when the parser tests start failing
// against a fresh page. When a name has no preview (Telegram redirects), its profile page
// (https://t.me/<name>) is recorded instead as <name>.profile.html: it tells a group from a channel
// with the preview turned off.
//
//   node tools/record-telegram.mjs [channel ...]     (default: BIoomberg daycapital3 whitelist1)
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'packages/connectors/src/telegram/fixtures');
const channels = process.argv.slice(2);
if (channels.length === 0) channels.push('BIoomberg', 'daycapital3', 'whitelist1');

mkdirSync(out, { recursive: true });
for (const channel of channels) {
  const res = await fetch(`https://t.me/s/${encodeURIComponent(channel)}`, { redirect: 'manual' });
  if (res.status >= 300 && res.status < 400) {
    await new Promise((r) => setTimeout(r, 1_000));
    const profile = await fetch(`https://t.me/${encodeURIComponent(channel)}`, { redirect: 'manual' });
    const html = await profile.text();
    const file = path.join(out, `${channel}.profile.html`);
    writeFileSync(file, html);
    console.log(
      `${channel}: no web preview; profile page ${html.length} chars -> ${path.relative(root, file)}`,
    );
    await new Promise((r) => setTimeout(r, 1_000));
    continue;
  }
  if (res.status !== 200) {
    console.error(`${channel}: HTTP ${res.status}`);
    continue;
  }
  const html = await res.text();
  const file = path.join(out, `${channel}.html`);
  writeFileSync(file, html);
  console.log(`${channel}: ${html.length} chars -> ${path.relative(root, file)}`);
  await new Promise((r) => setTimeout(r, 1_000));
}
