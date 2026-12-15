import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { fixture, mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { configureAgent } from '../../agent/install-agents.mjs';

const key = 'reload-report';
const expected = [133, 67, 400, 66];
function sample(id, reloads) {
  const dump = fixture({ id, seconds: 9, tabs: 1, startedBy: { agent: 'aside', via: 'page', callerKey: key } });
  const { startedAt: start } = dump.session;
  const [tab] = dump.tabs;
  dump.tabs = [tab];
  const [meta, full] = dump.chunks[0].events;
  dump.steps = [{ tabId: tab.tabId, ts: start + 300, kind: 'click', target: 'Check' }];
  dump.chunks = [[0, 1], ...reloads].map(([nav, ready], i) => {
    if (nav) dump.steps.push({ tabId: tab.tabId, kind: 'nav', ts: start + nav, url: tab.url });
    return { tabId: tab.tabId, pageId: 'page-' + i, seq: 0, events: [
      { ...meta, timestamp: start + nav }, { ...full, timestamp: start + ready },
    ] };
  });
  return dump;
}

const dumps = [sample('reloads', [[590, 722], [2790, 2855], [4990, 5390], [7257, 7322]]), sample('steady', [])];
for (const bridge of [true, false]) {
  const b = await mediaBrowser({ name: 'holds', dumps, bridge });
  try {
    const run = async query => {
      const page = await b.ctx.page(pageUrl(`agent.html?agent=aside&key=${key}&${query}`));
      const reply = await poll(() => page.evaluate(() => window.offviewResult), query, 90000);
      assert.equal(reply.ok, true, reply.error?.message);
      const text = await page.evaluate(() => document.getElementById('result-status').textContent);
      return { ...reply.result, text };
    };
    for (const id of ['reloads', 'steady']) {
      const job = await run(`cmd=direct&id=${id}&presentation=plain`);
      assert.equal(job.status, 'done', job.error?.message);
      const receipt = await run('cmd=job&jobId=' + job.jobId);
      assert.equal(receipt.jobId, job.jobId);
      const report = bridge ? await readFile(job.sop.path, 'utf8') : job.sop.markdown;
      const lengths = id === 'reloads' ? expected : [];
      assert.equal(report.match(/Held frame/g)?.length || 0, lengths.length);
      if (bridge) {
        const map = JSON.parse(await readFile(job.sidecar.path, 'utf8'));
        assert.deepEqual(map.held || [], job.held || []);
      }
      for (const result of [job, receipt]) {
        assert.deepEqual((result.held || []).map(h => h.outToMs - h.outFromMs), lengths);
        assert.deepEqual(result.omitted, []);
        if (lengths.length) {
          assert.match(result.recordingAlert, /held.*4 times.*666 ms/i);
          assert.doesNotMatch(result.recordingAlert, /lost|missing|omitted|incomplete/i);
          assert.ok(result.text.includes(result.recordingAlert));
        } else {
          assert.equal(result.recordingAlert, undefined);
          assert.doesNotMatch(result.text, /held|recording warning/i);
        }
      }
      console.log('PASS', bridge ? 'native' : 'download', id, 'terminal job and command', lengths);
    }
  } finally {
    await b.close();
    await rm(b.dir, { recursive: true, force: true });
  }
}
assert.match(configureAgent('aside', null, null), /walkthrough\.held.*visible.*last verified image/i);
