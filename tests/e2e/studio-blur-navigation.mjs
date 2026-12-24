import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { traceFixture } from '../trace-fixture.mjs';
import { root } from './export-lib.mjs';
import { blurOn } from './blur-on.mjs';

const dump = traceFixture(), start = dump.session.startedAt;
const contact = 'Mara Maplewood', hours = 'Open hours: nine to five';
const label = (id, tagName, textContent, attributes = {}) => ({ id, type: 2, tagName, attributes,
  childNodes: [{ id: id + 1, type: 3, textContent }] });
dump.tabs = [{ tabId: 41, title: 'Weekly report', url: 'https://cedar.test/1' }];
dump.steps = [{ ts: start + 4306, tabId: 41, kind: 'nav', url: dump.tabs[0].url, verb: 'Went to', target: 'cedar.test/1' }];
dump.session.endedAt = start + 10000;
for (const [i, chunk] of dump.chunks.entries()) {
  chunk.tabId = 41;
  const [meta, snapshot, , , end] = chunk.events;
  meta.timestamp = chunk.t0 = start + (i ? 5263 : 0);
  meta.data.href = i ? dump.tabs[0].url : 'https://amber.test/0';
  snapshot.timestamp = meta.timestamp + (i ? 5 : 4);
  const body = snapshot.data.node.childNodes[1].childNodes[1];
  body.attributes.style = 'background:white;color:#172c3d;padding:62px;font:36px sans-serif';
  body.childNodes = [label(6, 'h1', i ? 'Summit' : 'Harbor'),
    label(8, 'strong', i ? hours : contact, i ? {} : { itemprop: 'name' }),
    label(10, 'span', ' contact@unit.invalid'), label(12, 'p', i ? 'Reviewer: ' + contact : 'Reviewer unassigned')];
  end.timestamp = chunk.t1 = start + (i ? 10000 : 4280);
  chunk.events = [meta, snapshot, end];
}

const ext = process.env.ABX_EXT || path.join(root, 'extension'), out = process.argv[2];
if (out) fs.mkdirSync(out, { recursive: true });
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', viewport: { width: 1440, height: 900 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href, p = await ctx.newPage();
  await p.goto(origin + 'library.html');
  await blurOn(p);
  const id = await p.evaluate(async dump => {
    const { openDB, importDump } = await import('/db.js'), db = await openDB();
    try { return await importDump(db, dump); } finally { db.close(); }
  }, dump);
  await p.addInitScript(() => {
    if (window !== top) return;
    window.samples = [];
    function sample() {
      requestAnimationFrame(sample);
      const doc = document.querySelector('.tile-cam iframe')?.contentDocument;
      if (doc?.querySelector('h1')?.textContent !== 'Summit') return;
      const p = doc.querySelector('p'), title = doc.querySelector('strong');
      if (!p || !title) return;
      const marks = [...doc.defaultView.CSS.highlights.get('abx-blur') || []];
      window.samples.push({
        masked: marks.some(r => r.startContainer === p.firstChild && r.startOffset === 'Reviewer: '.length && r.endOffset === p.textContent.length),
        clear: !title.hasAttribute('data-abx-blur') && !marks.some(r => r.intersectsNode(title)),
      });
    }
    requestAnimationFrame(sample);
  });
  for (const cold of [false, true]) {
    const mode = cold ? 'cold' : 'warm';
    await p.goto(`${origin}viewer.html?session=${id}&t=${cold ? 8788 : 3957}`);
    await p.waitForFunction(() => window.__abx?.blurs.size && !document.body.classList.contains('loading-tabs'));
    if (!cold) {
      await p.click('#play');
      await p.waitForFunction(() => window.__abx.T - window.__abx.model.start >= 8788);
    }
    await p.waitForFunction(() => window.samples.length >= 3);
    if (out) await p.screenshot({ path: path.join(out, mode + '.png') });
    const result = await p.evaluate(() => {
      const s = window.__abx;
      return { at: s.T - s.model.start, names: [...s.knownNames], samples: window.samples.length,
        clear: window.samples.every(f => f.clear), exposed: window.samples.filter(f => !f.masked).length };
    });
    console.log(mode, result);
    if (cold) assert.equal(result.at, 8788);
    assert.ok(result.clear, 'the public label reusing the old node id stays clear');
    assert.equal(result.exposed, 0, `${mode}: the repeated name must be covered on every frame`);
    assert.ok(result.names.includes(contact));
    assert.equal(await p.evaluate(() => window.__abx.blurs.get(41).doc.querySelector('strong').textContent), hours);
  }
} finally { await ctx.close(); }
