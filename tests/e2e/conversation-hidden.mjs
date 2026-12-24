// The default blur hides a name written right beside an email or phone in
// the Conversation pane, and "Hide the conversation text" (the eye button) saves chatHidden on the recording, after
// which Studio shows who spoke and when but none of the words, anywhere on the page; pressing it again shows them.
// Usage: node tests/e2e/conversation-hidden.mjs [outDir]  (screenshots go to outDir when given)
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { blurOn } from './blur-on.mjs';

const shots = process.argv[2] || null;
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-conv-hidden-'));
const extension = path.join(work, 'extension');
await fs.cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), extension, { recursive: true });
const start = 1765000000000, url = 'https://example.test/', end = start + 20000;
const WORDS = ['Dana Finch', 'dana.finch@example.invalid', 'Lee Park', '415 555 0134', 'clinic booking', 'Thursday at nine'];
const dump = {
  format: 'afr-session', version: 2,
  session: { id: 'conv-hidden', name: 'Conversation fixture', startedAt: start, endedAt: end },
  tabs: [{ tabId: 1, url, title: 'Booking' }],
  chunks: [{ tabId: 1, pageId: 'p1', t0: start, t1: end, events: [
    { type: 4, timestamp: start, data: { href: url, width: 1280, height: 720 } },
    { type: 2, timestamp: start + 1, data: { initialOffset: { top: 0, left: 0 }, node: { type: 0, id: 1, childNodes: [
      { type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [{ type: 2, id: 3, tagName: 'body', attributes: {}, childNodes: [{ type: 3, id: 4, textContent: 'Booking form' }] }] },
    ] } } },
  ] }],
  steps: [
    { tabId: 1, ts: start + 3000, kind: 'click', verb: 'Clicked', target: 'Book', label: 'Clicked "Book"', url },
    { tabId: 0, ts: start + 500, kind: 'chat', role: 'person', text: 'Contact Dana Finch at dana.finch@example.invalid. about the clinic booking', src: 'post' },
    { tabId: 0, ts: start + 1500, kind: 'chat', role: 'agent', intent: 'plan', text: 'Calling Lee Park on +1 415 555 0134 first', src: 'post' },
    { tabId: 0, ts: start + 9000, kind: 'chat', role: 'agent', text: 'Booked for Thursday at nine', src: 'post' },
  ],
};
let checks = 0;
const check = (name, ok, detail) => { assert.ok(ok, name + (detail === undefined ? '' : ' ' + JSON.stringify(detail))); checks++; console.log('ok', checks, name); };

const ctx = await chromium.launchPersistentContext(path.join(work, 'profile'), {
  channel: 'chromium', headless: true, viewport: { width: 1440, height: 900 },
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const control = await ctx.newPage();
  await control.goto(origin + 'settings.html');
  await blurOn(control);
  const id = await control.evaluate(async (d) => {
    const { importDump, openDB } = await import('/db.js');
    const db = await openDB();
    try { return await importDump(db, d); } finally { db.close(); }
  }, dump);
  const row = () => control.evaluate(async (rid) => { const { openDB, get } = await import('/db.js'); const db = await openDB(); try { return await get(db, 'sessions', rid); } finally { db.close(); } }, id);
  const errors = [];
  const studio = await ctx.newPage();
  studio.on('pageerror', (e) => errors.push(e.message));
  const ready = async () => {
    await studio.waitForFunction(() => window.__abx?.model && window.__abx.stage && window.__abx.chat && !window.__abx.rest, null, { timeout: 60000 });
    if (!(await studio.evaluate(() => window.__abx.chat.isOpen))) await studio.click('#convToggle');
  };
  await studio.goto(origin + 'viewer.html?session=' + encodeURIComponent(id));
  await ready();
  const pane = () => studio.$$eval('#convList .cv-m', (els) => els.map((e) => ({ who: e.querySelector('.cv-meta b')?.textContent, text: e.querySelector('.cv-text')?.textContent })));
  const page = () => studio.evaluate(() => document.documentElement.outerHTML);
  let items = await pane();
  check('the pane lists the three messages', items.length === 3, items);
  check('a name beside an email or phone is blurred with it in the pane', !/Dana Finch|Lee Park|dana\.finch|415 555/.test(items.map((i) => i.text).join(' ')), items);
  check('the rest of the words are readable until hidden', /clinic booking/.test(items[0].text) && /Thursday at nine/.test(items[2].text), items);
  if (shots) await studio.screenshot({ path: path.join(shots, 'conversation-shown.png') });
  const media = (m) => studio.evaluate((msg) => chrome.runtime.sendMessage({ cmd: 'agent.media', ...msg }), { id, ...m });
  const saved = await media({ op: 'direct', save: true });
  const cards = (r) => JSON.stringify((r?.track?.items || r?.cards || []).filter((c) => c.kind === 'card' || c.title));
  check('a walkthrough saved before hiding has the message words on its cards', saved?.version != null && /Thursday at nine/.test(cards(saved)), saved?.error || cards(saved));
  // a version an agent named with the words, saved before hiding (Studio's Edits dialog reads the rows itself)
  await studio.evaluate(async ({ sid, edit }) => {
    const { openMediaDB, putEdit } = await import('/core/media-db.js');
    await putEdit(await openMediaDB(), { sessionId: sid, version: 40, label: 'Clinic booking, Thursday at nine', edit, by: { agent: 'e2e', via: 'native', key: null }, at: Date.now(), summary: null });
  }, { sid: id, edit: { offviewEdit: 1 } });
  const before = await row();
  const mask = studio.locator('#convMask');
  check('the eye button is offered, not pressed', await mask.isVisible() && (await mask.getAttribute('aria-pressed')) === 'false');

  await Promise.all([studio.waitForEvent('load'), mask.click()]);
  await ready();
  const hidden = await row();
  check('the choice is saved on the recording and marks its source edited', hidden.chatHidden === true && hidden.sourceRevision && hidden.sourceRevision !== before.sourceRevision, { chatHidden: hidden.chatHidden });
  items = await pane();
  check('every message reads [hidden], who spoke stays', items.length === 3 && items.every((i) => i.text === '[hidden]') && items.map((i) => i.who).join() === 'You,Agent,Agent', items);
  const html = await page();
  const leaked = WORDS.filter((w) => html.includes(w));
  check('none of the words is anywhere in Studio (pane, track, labels)', !leaked.length, leaked);
  await studio.evaluate(() => document.getElementById('edits').click());
  await studio.waitForFunction(() => document.querySelectorAll('#editsList .ve-row, #editsList > *').length >= 2, null, { timeout: 15000 }).catch(() => {});
  const dialogText = await studio.evaluate(() => document.querySelector('dialog[open]')?.textContent || '');
  check('Studio\'s Edits dialog lists the versions by number, without their names', dialogText.length > 0 && !WORDS.some((w) => dialogText.includes(w)) && !dialogText.includes('Clinic booking') && dialogText.includes('Edit 40'), dialogText.slice(0, 400));
  await studio.keyboard.press('Escape');
  const later = await media({ op: 'describe', version: saved.version });
  const left = WORDS.filter((w) => JSON.stringify(later).includes(w));
  check('that saved walkthrough, read again, shows [hidden] on its message cards and none of the words', later?.ok !== false && !later?.error && !left.length && cards(later).includes('[hidden]'), { left, error: later?.error, cards: cards(later) });
  check('the button now offers to show them', (await studio.locator('#convMask').getAttribute('aria-pressed')) === 'true');
  if (shots) await studio.screenshot({ path: path.join(shots, 'conversation-hidden.png') });

  await Promise.all([studio.waitForEvent('load'), studio.locator('#convMask').click()]);
  await ready();
  check('pressing it again shows the words', (await row()).chatHidden === false && /Thursday at nine/.test((await pane())[2].text));
  check('and the saved walkthrough has them again', /Thursday at nine/.test(cards(await media({ op: 'describe', version: saved.version }))));
  check('no page errors', !errors.length, errors);
  console.log(`conversation-hidden: ${checks} checks passed`);
} finally {
  await ctx.close();
  await fs.rm(work, { recursive: true, force: true });
}
