import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { placement } from '../../extension/media/paint.js';
import { makeAgentTask } from '../fixtures/agent-task.mjs';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { root } from './export-lib.mjs';

if (process.platform === 'win32') process.exit(0);
const task = makeAgentTask({ seconds: 7, plan: {
  1: { start: 0, clicks: [], every: 10 },
  2: { start: 0, clicks: [1.908], every: 10 },
} });
const events = task.chunks[1].events;
const click = events.find(e => e.data.source === 2);
Object.assign(click.data, { x: 135, y: 612 });
events.push({ type: 3, timestamp: task.session.startedAt + 400, data: { source: 4, width: 794, height: 718 } },
  { type: 5, timestamp: click.timestamp, data: { tag: 'abx-roi', payload: { x: 28, y: 435, w: 725, h: 271 } } });
events.sort((a, b) => a.timestamp - b.timestamp);

const dir = await mkdtemp(path.join(os.tmpdir(), 'studio-first-zoom-'));
let ctx;
try {
  ctx = await nativeBrowser(path.join(dir, 'profile'), process.env.ABX_EXT || path.join(root, 'extension'), dir);
  const worker = await poll(async () => (await ctx.targets()).find(t => t.type === 'service_worker' && t.url === workerURL), 'worker');
  const origin = new URL('/', worker.url).href;
  const control = await ctx.page(origin + 'library.html');
  await poll(() => control.evaluate(() => chrome.runtime?.id && document.readyState === 'complete'), 'library');
  const id = await control.evaluate(async dump => {
    const { openDB, importDump } = await import('/db.js'), db = await openDB();
    try { return await importDump(db, dump); } finally { db.close(); }
  }, task);
  const read = () => control.evaluate(async id => {
    const { openMediaDB, listEdits } = await import('/core/media-db.js'), db = await openMediaDB();
    try { return (await listEdits(db, id)).map(r => r.edit); } finally { db.close(); }
  }, id);
  const cuts = [];
  for (const active of [false, true]) {
    const url = `${origin}viewer.html?session=${encodeURIComponent(id)}&t=900`;
    const tab = await control.evaluate(async opts => (await chrome.tabs.create(opts)).id, { url, active });
    const studio = await ctx.target(url);
    await poll(() => studio.evaluate(active => {
      const s = window.__abx, tile = s?.stage?.tiles.get(2);
      return !!s?.tl?.cut && (!active || (s.stage.mainId === 2 && !!tile?.r?.iframe.contentDocument?.querySelector('button')));
    }, active), 'ready for a cut', 20000);
    const result = await studio.evaluate(() => {
      const s = window.__abx, press = sel => document.querySelector(sel).click();
      if (s.tl.collapsed) press('#tlToggle');
      press('[data-split]');
      press('[data-clip="0"]');
      press('.cut-bar [data-remove]');
      const before = { ...s.stage.dir }, tile = s.stage.tiles.get(s.stage.mainId);
      const size = tile && [tile.vw, tile.vh];
      press('[data-add-zoom]');
      const depth = document.querySelector('[data-depth]').valueAsNumber;
      const label = document.querySelector('[data-zoom]').textContent;
      press('.cut-bar [data-save]');
      return { hidden: document.hidden, main: s.stage.mainId, size, before, after: s.stage.dir, depth, label };
    });
    assert.equal(result.hidden, !active);
    assert.equal(result.main, active ? 2 : null);
    if (active) assert.deepEqual(result.size, [794, 718]);
    assert.deepEqual(result.before, result.after);
    await poll(() => studio.evaluate(() => !!document.querySelector('#editsDetail .ve-clip')), 'saved cut');
    const edits = await read();
    if (active) assert.deepEqual(edits.at(-1), cuts[0].edit);
    cuts.push({ edit: edits[0], depth: result.depth, label: result.label });
    await control.evaluate(id => chrome.tabs.remove(id), tab);
  }
  const [hidden, shown] = cuts;
  console.log('Add zoom before and after the first frame:', hidden.label, shown.label);
  assert.equal(shown.depth, 1.2);
  assert.equal(shown.label, '1.2×');
  assert.deepEqual(hidden, shown);
  assert.equal((await read()).length, 1);
  const [{ from, to, rect }] = hidden.edit.zoom;
  assert.deepEqual([hidden.edit.segments[0].from, from, to], [900, 900, 2900]);
  const { page, view, scale } = placement(794, 718, rect);
  assert.ok(Math.abs(scale - hidden.depth) < 1e-6);
  assert.ok(Math.abs(view.x - page.x) < 1e-6 && Math.abs(view.y + view.h - page.y - page.h) < 1e-6);
} finally {
  await ctx?.close();
  await rm(dir, { recursive: true, force: true });
}
