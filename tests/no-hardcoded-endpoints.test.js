import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Offview runs no cloud service: every endpoint is the person's own Worker, found at setup or pairing time.
// The extension, CLI, Worker and docs must not carry anyone's workers.dev host, account ID or database ID.
const root = path.join(import.meta.dirname, '..');
const scanned = ['extension', 'agent', 'cloud', 'docs', 'README.md', 'PRIVACY.md', 'SECURITY.md', 'package.json'];
const skip = /(^|\/)(node_modules|package-lock\.json)(\/|$)|\.(png|jpe?g|gif|webp|woff2?|ttf|ico|zip|mp4|webm|wasm|exe|dll)$/i;

function files(entry) {
  const full = path.join(root, entry);
  if (!fs.existsSync(full)) return [];
  if (fs.statSync(full).isFile()) return [entry];
  return fs.readdirSync(full, { recursive: true }).map(f => path.join(entry, f).split(path.sep).join('/'))
    .filter(f => !skip.test(f) && fs.statSync(path.join(root, f)).isFile());
}

export const RULES = [
  ['a workers.dev host', /\b[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\b/i],
  ['a Cloudflare account ID', /account[\w ."'\x60:=/-]{0,40}\b[0-9a-f]{32}\b|\/accounts\/[0-9a-f]{32}\b/i],
  ['a D1 database ID', /database_id["'\s:=]+["']?(?!0{8}-0{4}-0{4}-0{4}-0{12})[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
  ['a default Offview Cloud endpoint', /(OFFVIEW_CLOUD_ENDPOINT|endpoint|origin)\s*(\|\||\?\?|=|:)\s*["'\x60]https:\/\/(?!127\.0\.0\.1)[^"'\x60\s]*(workers\.dev|offview)/i],
];

export function findings(text) {
  return RULES.filter(([, re]) => re.test(text)).map(([name]) => name);
}

test('the rules catch planted endpoints and account values, and allow placeholders', () => {
  const id = 'f'.repeat(31) + '0';
  for (const bad of ['fetch("https://offview-cloud.someone1234.workers.dev/pair")', 'CLOUDFLARE_ACCOUNT_ID=' + id, 'GET /accounts/' + id + '/r2/buckets',
    '"database_id": "1234abcd-0000-4000-8000-00000000abcd"', "const endpoint = 'https://cloud.offview.example'"]) {
    assert.notDeepEqual(findings(bad), [], bad);
  }
  for (const fine of ['https://offview-cloud.<your-subdomain>.workers.dev', "'https://' + NAMES.worker + '.' + name + '.workers.dev'",
    '"database_id": "00000000-0000-0000-0000-000000000000"', 'export CLOUDFLARE_ACCOUNT_ID=<32-character account ID>']) {
    assert.deepEqual(findings(fine), [], fine);
  }
});

test('the extension, CLI, Worker and docs contain no hardcoded workers.dev host, account or default endpoint', () => {
  const list = scanned.flatMap(files);
  assert.ok(list.some(f => f === 'agent/cloud-setup.mjs') && list.some(f => f === 'extension/settings-cloud.js') && list.length > 100);
  const hits = [];
  for (const file of list) {
    const lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n');
    lines.forEach((line, i) => { for (const name of findings(line)) hits.push(file + ':' + (i + 1) + ' ' + name); });
  }
  assert.deepEqual(hits, []);
});
