import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { makeAgentTask } from '../fixtures/agent-task.mjs';
import { root } from './export-lib.mjs';
import { blurOn } from './blur-on.mjs';

const ext = process.env.ABX_EXT || path.join(root, 'extension'), out = process.argv[2];
if (out) fs.mkdirSync(out, { recursive: true });
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, viewport: { width: 1780, height: 1120 },
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
const phone = '+1 (212) 555-0173', email = 'brackenfern@example.invalid';
const cases = [
  ['phone-prefix', 'Phone: +1', `Phone: ${phone}`, phone],
  ['phone-suffix', '0173 today', `${phone} today`, phone],
  ['email-prefix', '<brackenfern', `<${email}`, email],
  ['email-suffix', 'invalid today', `${email} today`, email],
];
const errors = [], results = [];
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  for (const [key, term, line, contact] of cases) {
    const task = makeAgentTask({ seconds: 5, id: key, plan: { 1: { start: 0, clicks: [], every: 10 } } });
    const body = task.chunks[0].events[1].data.node.childNodes[0].childNodes[1];
    let id = 20;
    const el = (tagName, content, attributes = {}) => ({ type: 2, id: id++, tagName, attributes,
      childNodes: Array.isArray(content) ? content : [{ type: 3, id: id++, textContent: content }] });
    const row = (key, first, last, detail) => el('p', [
      el('span', [el('b', first + ' '), el('i', last)], { id: key, itemprop: 'name' }),
      el('br', []), el('span', detail, { id: key + '-detail' }),
    ]);
    body.attributes.style = 'margin:48px;font:28px/1.5 sans-serif;color:#222;background:white';
    body.childNodes.push(el('span', term, { id: 'pick' }), row('static', 'Mirelle', 'Fernwold', line),
      row('late', 'Della', 'Kilnside', 'Pending'), el('p', 'Account pending', { id: 'account' }),
      el('div', [el('span', line, { id: 'existing-detail' })]));
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(e.message));
    await p.goto(origin + 'library.html');
    await blurOn(p);
    const session = await p.evaluate(async dump => {
      const m = await import('/db.js'), db = await m.openDB();
      try { return await m.importDump(db, dump); } finally { db.close(); }
    }, task);
    await p.goto(`${origin}viewer.html?session=${session}&tab=1&t=300`);
    await p.waitForFunction(() => window.__abx?.blurs?.get(1)?.doc.getElementById('pick') && !document.body.classList.contains('loading-tabs'));
    const persisted = n => p.waitForFunction(async count => {
      const { get } = await import('/db.js'), s = window.__abx;
      return (await get(s.db, 'sessions', s.sessionId)).blurNodes?.length === count && !s.blurs.get(1).pending;
    }, n);
    await p.focus('#tlView');
    await p.keyboard.press('x');
    const xy = await p.evaluate(() => {
      const f = window.__abx.stage.tiles.get(1).r.iframe, b = f.getBoundingClientRect();
      const r = f.contentDocument.getElementById('pick').getBoundingClientRect();
      return [b.left + (r.x + r.width / 2) * b.width / f.offsetWidth, b.top + (r.y + r.height / 2) * b.height / f.offsetHeight];
    });
    await p.mouse.click(...xy);
    await p.keyboard.press('Escape');
    await persisted(1);
    assert.equal(await p.evaluate(() => window.__abx.model.session.blurNodes[0].text), term);
    const read = () => p.evaluate(() => {
      const s = window.__abx, b = s.blurs.get(1), d = b.doc;
      b.flush();
      const marked = id => !!d.getElementById(id)?.hasAttribute('data-abx-blur');
      const text = d.getElementById('late-detail').textContent;
      return { initial: marked('static'), late: marked('late'), inserted: marked('inserted'),
        covered: b.check(text).map(m => text.slice(m.start, m.end)), handles: [...s.selfTerms] };
    });
    const initial = await read();
    await p.evaluate(value => { window.__abx.blurs.get(1).doc.getElementById('late-detail').firstChild.data = value; }, line);
    const changed = await read();
    if (out) await p.screenshot({ path: path.join(out, key + '.png') });
    if (contact === email) await p.evaluate(value => {
      window.__abx.blurs.get(1).doc.getElementById('account').textContent = 'Signed in as ' + value;
    }, line);
    const account = await read();
    await p.evaluate(() => {
      const d = window.__abx.blurs.get(1).doc;
      d.getElementById('existing-detail').insertAdjacentHTML('beforebegin', '<span id="inserted" itemprop="name"><b>Eloise</b> Starling</span><br>');
    });
    const inserted = await read();
    await p.focus('#tlView');
    await p.keyboard.press('Control+z');
    await persisted(0);
    const undone = await read();
    if (out) await p.screenshot({ path: path.join(out, key + '-undo.png') });
    results.push({ key, initial, changed, account, inserted, undone });
    await p.close();
  }
  if (out) fs.writeFileSync(path.join(out, 'states.json'), JSON.stringify(results, null, 2));
  assert.deepEqual(errors, []);
  for (const [i, { key, initial, changed, account, inserted, undone }] of results.entries()) {
    const [, , line, contact] = cases[i];
    assert.ok(initial.initial && !initial.late && changed.initial && changed.late, key);
    assert.deepEqual(changed.covered, [line], key);
    assert.deepEqual(account.handles, contact === email ? ['brackenfern'] : [], key);
    assert.ok(inserted.inserted && undone.initial && undone.late && undone.inserted, key);
    assert.deepEqual(undone.covered, [contact], key);
    console.log('PASS', key, 'static, late detail, late name, complete range, account handles, Undo');
  }
} finally { await ctx.close(); }
