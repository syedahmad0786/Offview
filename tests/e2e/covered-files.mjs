// Covered exports hold none of the plain values: one recording with a name, an email, an amount, a company,
// a word the person listed and an element hidden by hand, each in the page text, an input's value, attributes, titles,
// the chat and the terminal. Every file an agent or Studio makes with blur on is searched for the values themselves,
// packed page data included.
// Usage: node tests/e2e/covered-files.mjs   (SHOTS=dir keeps the files)
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';

const VALUES = { name: 'Dana Finch', email: 'dana.finch@example.com', amount: '4,820.00', company: 'Northwind Traders Ltd', listed: 'Zebrawood', hand: 'Quiet corner', 'cut email': 'lindgren@exam', 'other amount': '4,433/-', 'dollar amount': '4,322', 'rupee amount': '4,396',
  'split amount': '4,655', 'amount before its currency': '4,766', 'amount in the next cell': '4,803', 'split address': 'quagga.six', 'address with a break in it': 'quagga.five', 'other company': 'Kestrel Mills', 'learned name': 'Marigold Tennant', 'encoded email': 'dana.finch%40example.com' };
const LINE = `Dana Finch <dana.finch@example.com> owes $4,820.00 to Northwind Traders Ltd for Zebrawood and 4,433/- to Kestrel Mills (Pvt.) Ltd., US$4,322 and 4,396 rupees`;
const id = 's-covered', key = 'covered-files', base = Date.now() - 600000, url = 'https://invoices.test/open';
let next = 1;
const text = textContent => ({ id: next++, type: 3, textContent });
const tag = (tagName, attributes, ...childNodes) => ({ id: next++, type: 2, tagName, attributes, childNodes });
const hand = tag('p', { title: 'Quiet corner' }, text('Quiet corner'));
const button = tag('button', { 'aria-label': 'Send to ' + LINE, style: 'font:32px sans-serif' }, text('Send'));
const area = tag('textarea', {}, text(LINE));
const typed = tag('input', { type: 'text', value: '' });
const page = { type: 0, id: next++, childNodes: [{ type: 1, id: next++, name: 'html', publicId: '', systemId: '' }, tag('html', {}, tag('head', {}, tag('title', {}, text(LINE))), tag('body', { style: 'font:24px sans-serif' },
  tag('h1', {}, text('Open invoice')), tag('p', {}, text('Marigold Tennant <marigold.t@example.com>')),
  tag('p', {}, tag('span', {}, text('$')), tag('span', { class: 'part' }, text('4,655'))), tag('p', {}, tag('b', { class: 'part' }, text('4,766')), text(' '), tag('span', {}, text('USD'))), tag('p', {}, tag('b', { class: 'plain' }, text('4,711')), text(' items')),
  tag('table', {}, tag('tbody', {}, tag('tr', {}, tag('td', {}, text('USD')), tag('td', {}, text('4,803'))))),
  tag('p', {}, tag('span', { class: 'part' }, text('quagga.six')), tag('span', { class: 'part' }, text('@example.com'))), tag('p', {}, text('quagga.five'), tag('wbr', {}), text('@example.com')),
  tag('table', {}, tag('tbody', {}, tag('tr', {}, tag('td', {}, text('Dana Finch')), tag('td', {}, text('dana.finch@example.com')), tag('td', {}, text('$4,820.00')), tag('td', {}, text('Northwind Traders Ltd')), tag('td', {}, text('Zebrawood'))))),
  tag('p', {}, text(LINE)), tag('p', { title: LINE, 'aria-label': LINE }, text('Details')), tag('img', { alt: LINE, src: '' }), tag('input', { type: 'text', value: LINE, placeholder: LINE }), typed,
  tag('select', {}, tag('option', { value: LINE, label: LINE, selected: true }, text(LINE))), area, hand, button))] };
const events = [
  { type: 4, timestamp: base, data: { href: url, width: 1280, height: 800 } },
  { type: 2, timestamp: base + 1, data: { node: page, initialOffset: { left: 0, top: 0 } } },
  { type: 3, timestamp: base + 1500, data: { source: 5, id: typed.id, text: LINE, isChecked: false } },
  { type: 3, timestamp: base + 2000, data: { source: 2, type: 2, id: button.id, x: 100, y: 500 } },
  { type: 3, timestamp: base + 2100, data: { source: 0, removes: [], adds: [{ parentId: button.id, nextId: null, node: text(LINE) }], texts: [{ id: hand.childNodes[0].id, value: 'Quiet corner again' }], attributes: [{ id: button.id, attributes: { title: LINE } }] } },
  { type: 3, timestamp: base + 6000, data: { source: 3, id: 1, x: 0, y: 0 } },
];
const chat = (role, at, words, more = {}) => ({ sessionId: id, tabId: 0, ts: base + at, kind: 'chat', role, src: 'claude', text: words, verb: role === 'person' ? 'Person' : 'Agent', label: words, target: words, ...more });
const z = s => gzipSync(s).toString('base64');
const dump = {
  format: 'afr-session', version: 2,
  session: { id, name: LINE, startedAt: base, endedAt: base + 7000, originalFields: true, blurNodes: [{ tabId: 1, nodeId: hand.id, text: 'Quiet corner' }],
    agents: [{ id: 1, title: LINE, inputs: [{ ts: base + 100, text: LINE }] }], startedBy: { kind: 'agent', agent: 'media-e2e', via: 'native', callerKey: key } },
  tabs: [{ sessionId: id, tabId: 1, url, title: LINE }], chunks: [{ sessionId: id, tabId: 1, pageId: 'p1', seq: 0, t0: base, t1: base + 6000, events }],
  steps: [chat('person', 100, LINE), chat('agent', 200, LINE, { intent: 'plan' }), chat('agent', 6500, LINE, { intent: 'result' }),
    chat('agent', 6600, 'Then open Marigold Tennant'),
    chat('agent', 3500, `send --to "${LINE}"`, { intent: 'command' }), chat('agent', 3600, `Sent: ${LINE}`, { intent: 'output' }),
    chat('agent', 3700, 'Used web_search', { intent: 'trace', trace: { tool: 'web_search', sources: [{ kind: 'search', value: LINE }, { kind: 'page', value: 'https://crm.test/u/dana.finch%40example.com' }, { kind: 'page', value: 'https://crm.test/u/dana.finch@example.com/inbox' }, { kind: 'file', value: 'reports/dana.finch@example.com.pdf' }] } }),
    { sessionId: id, tabId: 1, ts: base + 1500, kind: 'input', verb: 'Typed', target: LINE, label: 'Typed a value in ' + LINE, url },
    { sessionId: id, tabId: 1, ts: base + 2000, kind: 'click', verb: 'Clicked', target: 'Send to ' + LINE, label: 'Clicked Send to ' + LINE, url },
    { sessionId: id, tabId: 1, ts: base + 2500, kind: 'click', verb: 'Clicked', target: 'Send to r.lindgren@exam…', label: 'Clicked Send to r.lindgren@exam…', url },
    { sessionId: id, tabId: 1, ts: base + 3000, kind: 'note', verb: 'Note', text: LINE, label: LINE, target: LINE, url },
    { sessionId: id, tabId: 0, ts: base + 4000, kind: 'term', op: 'open', run: 'run00001', agent: 'claude', cmd: `echo "${LINE}"`, cwd: '/work' },
    { sessionId: id, tabId: 0, ts: base + 4100, kind: 'term', op: 'out', run: 'run00001', n: 0, z: z(LINE + '\n') },
    { sessionId: id, tabId: 0, ts: base + 4200, kind: 'term', op: 'end', run: 'run00001', code: 0 }],
};

// The file as a reader with an editor sees it: packed page data opened, escapes undone.
const plain = file => {
  const lanes = [...file.matchAll(/<script type="application\/octet-stream" id="([^"]+)">([^<]*)<\/script>/g)].map(m => gunzipSync(Buffer.from(m[2], 'base64')).toString('utf8'));
  return [file, ...lanes].join('\n').replace(/\\(?=[^nrtu])/g, '').replace(/&(?:#39|quot|lt|gt|amp);/g, m => ({ '&#39;': "'", '&quot;': '"', '&lt;': '<', '&gt;': '>', '&amp;': '&' })[m]);
};
const found = {};
async function search(name, file) {
  if (process.env.SHOTS) { await mkdir(process.env.SHOTS, { recursive: true }); await writeFile(path.join(process.env.SHOTS, name), file); }
  const seen = plain(file);
  for (const [kind, value] of Object.entries(VALUES)) for (let at = -1; (at = seen.indexOf(value, at + 1)) >= 0;) ((found[name] ||= {})[kind] ||= []).push(seen.slice(Math.max(0, at - 70), at + value.length + 10).replace(/\s+/g, ' '));
}

const b = await mediaBrowser({ name: 'covered-files', dumps: [dump] });
try {
  await b.settings.evaluate(async () => {
    const P = globalThis.ABX.privacy, stored = (await chrome.storage.local.get(P.SETTINGS_KEY))[P.SETTINGS_KEY], next = P.withDefaults(stored);
    next.blur = { ...next.blur, enabled: true, chosen: true, terms: ['Zebrawood'] };
    await chrome.storage.local.set({ [P.SETTINGS_KEY]: next });
  });
  const cli = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['agent/offview.mjs', ...args, '--session-key', key], { env: b.env, timeout: 180000, maxBuffer: 64 << 20 });
    try { return JSON.parse(stdout); } catch { return { text: stdout }; }
  };
  const file = async result => { const at = result.path || result.file || result.html?.path; return at ? readFile(at, 'utf8') : result.text || result.markdown || result.html || JSON.stringify(result); };
  const html = path.join(b.dir, 'handoff.html');
  await cli('handoff', id, '--out', html);
  await search('handoff.html', await readFile(html, 'utf8'));
  await search('guide.md', await file(await cli('sop', id)));
  await search('SKILL.md', await file(await cli('skill', id)));
  await search('show.json', JSON.stringify(await cli('show', id)));
  const masked = path.join(b.dir, 'masked.json');
  await cli('export', id, '--out', masked);
  await search('recording.json', await readFile(masked, 'utf8'));
  const walk = await cli('render', id, '--wait');
  assert.equal(walk.status, 'done', JSON.stringify(walk).slice(0, 500));
  await search('walkthrough.json', JSON.stringify(walk));
  for (const at of new Set(JSON.stringify(walk).match(/\/[^"\s]+\.(?:md|json|vtt|srt)/g) || [])) await search('walkthrough-' + path.basename(at), await readFile(at, 'utf8'));

  const studio = await b.ctx.page(pageUrl('viewer.html?session=' + id));
  await poll(() => studio.evaluate(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs')), 'Studio');
  // the picture too: Studio's page and a video of it blur each part, and leave a plain number alone
  const parts = () => studio.evaluate(() => [...document.querySelectorAll('iframe')].flatMap(f => { try { return [...f.contentDocument.querySelectorAll('.part, .plain')].map(e => [e.textContent, e.hasAttribute('data-abx-blur')]); } catch { return []; } }).slice(0, 5));
  await poll(async () => (await parts()).filter(([, blurred]) => blurred).length >= 4, 'the parts to be blurred').catch(() => {});
  assert.deepEqual(await parts(), [['4,655', true], ['4,766', true], ['4,711', false], ['quagga.six', true], ['@example.com', true]]);
  const direct = await studio.evaluate(async (id) => {
    const [{ recordingSopMarkdown, recordingSkill }, { buildHandoff }, dbm] = await Promise.all([import('./core/studio-sop.js'), import('./handoff/export.js'), import('./db.js')]);
    const { privacy: P, detect: D } = globalThis.ABX, settings = P.withDefaults((await chrome.storage.local.get(P.SETTINGS_KEY))[P.SETTINGS_KEY]);
    const copied = []; navigator.clipboard.writeText = async t => { copied.push(t); };
    const wait = async (test, ms = 20000) => { for (const t0 = Date.now(); Date.now() - t0 < ms;) { const v = test(); if (v) return v; await new Promise(r => setTimeout(r, 100)); } throw new Error('Timed out: ' + test); };
    document.querySelector('#export').click();
    (await wait(() => document.querySelector('#insExport[data-open] [data-kind="sop"]'))).click();
    (await wait(() => document.querySelector('#insExport [data-copy]'))).click();
    await wait(() => copied.length);
    return { 'library-sop.md': (await recordingSopMarkdown(id, { dbm, settings, P, D })).md, 'library-SKILL.md': JSON.stringify(await recordingSkill(id, { dbm, settings, P, D })),
      'studio.html': await buildHandoff({ db: await dbm.openDB(), id, model: window.__abx.model, settings }), 'studio-sop.md': copied[0] };
  }, id);
  for (const [name, made] of Object.entries(direct)) await search(name, made);
  for (const [name, kinds] of Object.entries(found)) for (const [kind, where] of Object.entries(kinds)) console.log(name, kind, where.length, JSON.stringify(where.slice(0, 4)));
  assert.deepEqual(Object.entries(found).map(([name, kinds]) => name + ': ' + Object.keys(kinds)), [], 'no covered file holds a plain value');
  console.log('PASS with blur on, no file holds a name, email, amount, company, listed word or hidden element');
} finally {
  await b.close();
  await rm(b.dir, { recursive: true, force: true });
}
