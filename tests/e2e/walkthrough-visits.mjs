import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { mediaBrowser, unclaimedTab } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliHeld, holdIn } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const server = http.createServer((req, res) => {
  const title = ({ '/batch': 'Batch', '/parcel': 'Parcel check', '/rates': 'Rates', '/summary': 'Summary' })[req.url];
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><title>${title}</title>
    <style>body { font: 24px system-ui; background: #fcfaf2; padding: 60px; color: #23342c }</style>
    <h1>${title}</h1><a href="/summary">Review summary</a>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const b = await mediaBrowser({ name: 'parcel-tabs', dumps: [], hosts: ['parcels.test'] });
const call = (...args) => b.cli('--session-key', 'parcel-tabs', ...args);
const open = async (route, followed = false) => {
  const page = await b.ctx.page(`http://parcels.test:${server.address().port}/${route}`);
  const title = await poll(() => page.evaluate(() => document.querySelector('h1')?.textContent), route);
  // a page of a followed site opened during the recording belongs to the task, so its title is listed
  const tabId = followed ? await poll(async () => (await call('tabs')).tabs.find(t => t.title === title)?.tabId, 'followed tab')
    : await unclaimedTab(b.settings, page, title, call);
  return { page, tabId };
};
try {
  const batch = await open('batch'), parcel = await open('parcel');
  const start = await cliHeld(b, 'parcel-tabs', call, batch.tabId, '--follow', 'parcels.test');
  await wait(350);
  const added = await holdIn(b.ctx, 'parcel-tabs', parcel.tabId);
  for (const claim of [start.tabs[0], added.tabs[0]]) {
    assert.equal(claim.outcome, 'added');
    assert.equal(claim.preexisting, true);
  }
  await wait(950);
  const rates = await open('rates', true);
  await wait(3300);
  await rates.page.evaluate(() => document.querySelector('a').click());
  await poll(() => rates.page.evaluate(() => document.title === 'Summary'), 'summary');
  await wait(1100);
  const { walkthrough: w } = await call('stop', '--export', 'walkthrough', { timeout: 180000 });
  assert.equal(w.status, 'done', w.error?.message || w.skipped);
  const events = await b.settings.evaluate(async ({ id, tabs }) => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    const { steps } = await loadSession(db, id);
    db.close();
    return tabs.map(tabId => steps.filter(s => s.tabId === tabId && ['open', 'scope', 'nav'].includes(s.kind)).map(s => s.kind));
  }, { id: start.sessionId, tabs: [batch.tabId, parcel.tabId, rates.tabId] });
  const guide = fs.readFileSync(w.sop.path, 'utf8');
  const side = JSON.parse(fs.readFileSync(w.sidecar.path, 'utf8'));
  const rows = guide.split('\n').filter(line => /^\d+\. /.test(line));
  console.log({ claims: 'two preexisting', events, rows, frames: w.video.frames });
  if (process.env.VISIT_OUT) for (const file of [w.video, w.sidecar, w.sop]) {
    fs.copyFileSync(file.path, path.join(process.env.VISIT_OUT, path.basename(file.path)));
  }
  assert.ok(events.slice(0, 2).every(kinds => !kinds.includes('open')));
  assert.ok(events[2].includes('nav'));
  assert.match(rows[0], /^1\. Recording started on \*\*Batch\*\*/);
  assert.match(rows[1], /^2\. Recording started on \*\*Parcel check\*\*/);
  assert.match(rows.at(-1), /Went to \*\*parcels\.test\/summary\*\*/);
  assert.deepEqual(rows.map(line => parseInt(line)), rows.map((_, i) => i + 1));
  const reasons = side.director.why.filter(w => w.code === 'read');
  assert.equal(reasons.length, 2);
  for (const [i, reason] of reasons.entries()) {
    assert.ok(reason.text.startsWith(`Recording started on lane ${i + 1} (parcels.test) at `), reason.text);
    assert.match(reason.text, /No click, scroll or typing was recorded\./);
    assert.doesNotMatch(reason.text, /opened|read/i);
  }
} finally {
  await b.close();
  server.close();
  fs.rmSync(b.dir, { recursive: true, force: true });
}
