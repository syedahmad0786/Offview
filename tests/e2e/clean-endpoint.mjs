import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeAgentTask, START } from '../fixtures/agent-task.mjs';
import { createRig } from './crash-safe-lib.mjs';
import { finishBackgroundExport } from './export-lib.mjs';

const rig = await createRig();
const dir = await mkdtemp(path.join(os.tmpdir(), 'clean-endpoint-'));
try {
  for (const [fps, tail] of [[15, 'hold'], [30, 'hold'], [15, 'chat'], [30, 'stop']]) {
    const dump = makeAgentTask({ seconds: 0.9, plan: { 1: { start: 0 }, 2: { start: 0.012 } }, id: `end-${fps}-${tail}` });
    dump.session.startedBy = { agent: 'test-runner', via: 'page' };
    const result = START + 613;
    for (const chunk of dump.chunks) {
      chunk.t1 = result;
      chunk.events[2] = { type: 3, timestamp: result, data: { source: 0, adds: [], removes: [], texts: [],
        attributes: [{ id: 4, attributes: { style: 'margin:0;min-height:100vh;background:#00805f' } }] } };
    }
    if (tail === 'stop') dump.session.endedAt = result;
    if (tail === 'chat') dump.steps.push({ ts: START + 823, tabId: 0, kind: 'chat', src: 'post', role: 'agent', text: 'Done' });
    const id = await rig.control.evaluate(async dump => {
      const { openDB, importDump } = await import('/db.js'), db = await openDB();
      try { return await importDump(db, dump); } finally { db.close(); }
    }, dump);
    const page = await rig.browser.newPage();
    await page.goto(new URL('/viewer.html?session=' + id, rig.worker.url()).href);
    await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    if (tail === 'chat') assert.ok(await page.evaluate(() => window.__abx.model.chat.length));
    await page.click('#export');
    await page.click('#insExport [data-kind=video]');
    await page.click('#insExport [data-presentation=clean]');
    await page.click(`#insExport [data-fps="${fps}"]`);
    await page.click('#insExport [data-go]');
    const { file, info } = await finishBackgroundExport(page, rig.worker, dir);
    assert.equal(info?.status, 'done', info?.message);
    await page.close();
    const folder = path.join(dir, dump.session.id);
    execFileSync('unzip', ['-q', file, '-d', folder]);
    const index = JSON.parse(await readFile(path.join(folder, 'index.json')));
    assert.equal(index.fps, fps);
    // a chat is a lane of its own, first, and the whole task one more, last; the pages between them are judged as without them
    const pages = index.lanes.filter(l => l.kind === 'page');
    assert.deepEqual(index.lanes.map(l => l.kind), tail === 'chat' ? ['chat', 'page', 'page', 'task'] : ['page', 'page']);
    if (tail === 'chat') assert.equal(index.lanes[0].file, 'lane-00-chat-unblurred.mp4');
    assert.equal(pages.length, 2);
    for (const lane of pages) {
      const rgb = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', path.join(folder, lane.file),
        '-vf', 'crop=16:16:960:540,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
      assert.equal(rgb.length, lane.frames * 3);
      assert.equal(lane.frames, Math.round(lane.durationMs * fps / 1000));
      const green = Array.from({ length: lane.frames }, (_, i) => rgb[3 * i] < 40 && rgb[3 * i + 1] > 100 && rgb[3 * i + 2] < 120);
      const first = Math.min(lane.frames - 1, Math.ceil((result - START - lane.startMs) * fps / 1000));
      assert.deepEqual(green, green.map((_, i) => i >= first), `${fps} fps ${tail} ${lane.file}`);
    }
    console.log(`PASS ${fps} fps ${tail}: aligned and off-grid page results`);
  }
} finally {
  await rig.close();
  await rm(dir, { recursive: true, force: true });
}
