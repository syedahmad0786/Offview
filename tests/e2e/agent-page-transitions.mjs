import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';
import { A } from '../aside-fixture.mjs';

if (process.platform === 'win32') process.exit(0);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-transition-'));
const out = process.argv[2] ? path.resolve(process.argv[2]) : tmp;
fs.mkdirSync(out, { recursive: true });
const profile = path.join(tmp, 'profile'), ext = path.resolve('extension');
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(tmp, 'agent'), OFFVIEW_MEDIA_DIR: path.join(tmp, 'media'), OFFVIEW_ASIDE_DB: path.join(tmp, 'bayside.sqlite') };
const db = new DatabaseSync(env.OFFVIEW_ASIDE_DB);
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session,seq))');
const insert = db.prepare('INSERT INTO bayside_events VALUES (?,?,0,?,?,?)');
const sites = ['search.test', 'ranking.test', 'reference.test'];
const colors = ['#107895', '#a02380', '#179545'];
function decode(file) {
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=64:36', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 8 << 20 });
  const frames = [], size = 64 * 36 * 3;
  for (let i = 0; i < pixels.length; i += size) {
    const [r, g, b] = pixels.subarray(i + size / 2 + 96, i + size / 2 + 99);
    frames.push(b - r > 80 ? sites[0] : r - g > 80 ? sites[1] : g - b > 50 ? sites[2] : 'card');
  }
  return frames;
}
fs.mkdirSync(profile);
execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', profile], { env });
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env,
  args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  await ctx.route(/^https?:/, async route => {
    const u = new URL(route.request().url());
    const i = sites.indexOf(u.hostname);
    if (i < 0) return route.abort();
    if (u.pathname === '/wait.js') {
      await wait(i === 1 ? 640 : 470);
      return route.fulfill({ contentType: 'text/javascript', body: `addEventListener('load', () => setTimeout(() => document.body.className = 'ready', 220));` });
    }
    const title = ['Find a source', 'Annual ranking', 'Edition details'][i];
    const load = i ? `<style>
      .loading header { visibility:hidden }
      .shade { position:fixed; inset:0; background:#888; transition:opacity .3s }
      @scope (.ready) { header:not(.open) .shade { opacity:0 } }
    </style><header><div class="shade"></div></header><div hidden>${'<span>Item</span>'.repeat(5500)}</div>` : '';
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>${title}</title>${i ? '<script src="/wait.js"></script>' : ''}
      <body class="loading" style="background:${colors[i]};color:white;font:32px sans-serif"><h1>${title}</h1>${load}</body>` });
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = p => new URL('/' + p, sw.url()).href;
  const settings = await ctx.newPage();
  await settings.goto(url('settings.html#agent'));
  await settings.click('label[for="agent-on"]');
  await settings.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected');
  await settings.click('label[for="aside-chat"]');
  await settings.waitForFunction(async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' })).asideChat === true);
  const agent = q => url(`agent.html?agent=aside&key=research-fixture&${q}`);
  const cmd = async q => {
    const p = await ctx.newPage();
    await p.goto(agent(q));
    await p.waitForFunction(() => window.offviewResult, null, { timeout: 120000 });
    const result = await p.evaluate(() => window.offviewResult);
    await p.close();
    assert.ok(result.ok, JSON.stringify(result.error));
    return result.result;
  };
  insert.run(A, 1, Date.now(), 'input', JSON.stringify({ message: { role: 'user', content: [{ type: 'text', text: 'Read the two sources.' }] } }));
  insert.run(A, 2, Date.now(), 'turnStart', JSON.stringify({ kind: 'turnStart', turnId: 'read' }));
  for (const i of [1, 2]) {
    const p = await ctx.newPage();
    const from = `http://${sites[0]}/results-${i}`;
    await p.goto(agent(`cmd=open&${i === 1 ? `start=true&asideTask=${A}&` : ''}url=${encodeURIComponent(from)}`));
    await p.waitForURL(from);
    await wait(1300);
    await p.goto(`http://${sites[i]}/read`);
    await wait(1700);
  }
  const { sessionId, walkthrough: w } = await cmd('cmd=stop&export=walkthrough');
  assert.equal(w.status, 'done', JSON.stringify(w).slice(0, 900));
  const commits = await settings.evaluate(async id => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    const { session, steps, chunks } = await loadSession(db, id);
    db.close();
    return steps.filter(s => s.kind === 'nav').map(s => {
      const events = chunks.filter(c => c.tabId === s.tabId).flatMap(c => c.events).sort((a, b) => a.timestamp - b.timestamp);
      const meta = events.find(e => e.type === 4 && e.data.href === s.url);
      const full = events.find(e => e.type === 2 && e.timestamp >= meta?.timestamp);
      const next = events.find(e => e.type === 4 && e.timestamp > full?.timestamp);
      const closed = events.find(e => e.type === 3 && e.timestamp > full?.timestamp && e.timestamp < (next?.timestamp ?? Infinity) &&
        e.data.attributes?.some(a => a.attributes.class === 'ready'));
      return { site: new URL(s.url).hostname, t: s.ts - session.startedAt, meta: meta?.timestamp - s.ts, ready: full?.timestamp - s.ts,
        ...(closed && { closed: closed.timestamp - s.ts }) };
    }).sort((a, b) => a.t - b.t);
  }, sessionId);
  const side = JSON.parse(fs.readFileSync(w.sidecar.path, 'utf8'));
  const guide = fs.readFileSync(w.sop.path, 'utf8');
  const frames = decode(w.video.path);
  const cuts = frames.flatMap((site, i) => site !== frames[i - 1] ? [{ i, site }] : []);
  console.log({ commits, clips: side.clips, omitted: side.omitted, held: side.held, cuts, frames: frames.length });
  console.log(guide.split('## Sources')[0]);
  if (out !== tmp) {
    for (const [file, name] of [[w.video, 'video.mp4'], [w.sop, 'guide.md'], [w.sidecar, 'manifest.json']]) fs.copyFileSync(file.path, path.join(out, name));
    fs.writeFileSync(path.join(out, 'decoded.json'), JSON.stringify({ commits, cuts, frames: frames.length }, null, 2));
  }
  assert.equal(w.label, 'As recorded');
  const expected = [sites[0], sites[1], sites[0], sites[2]];
  assert.deepEqual(commits.map(c => c.site), expected);
  assert.ok(commits[1].ready > 400 && commits[3].ready > 300);
  assert.equal(frames.length, side.frames);
  assert.deepEqual(side.omitted, []);
  assert.equal(side.held.length, 2);
  for (const [i, hold] of side.held.entries()) {
    const c = commits[2 * i + 1], arrival = side.clips.find(clip => clip.site === c.site);
    assert.ok(hold.srcMs < c.t);
    assert.equal(hold.outToMs, arrival.outFromMs);
    assert.equal(arrival.srcFromMs, c.t + c.ready);
    assert.ok(c.closed > c.ready && c.t + c.closed < arrival.srcToMs);
    const request = times => cmd(`req=${encodeURIComponent(JSON.stringify({ cmd: 'media.frame', args: { t: times, lane: hold.lane } }))}`);
    const sampled = await request([c.t + c.ready, c.t + c.meta, c.t + 33, c.t - 80]);
    assert.deepEqual(sampled.frames.map(f => [f.coverage, f.site]), [['page', c.site], ['omitted', ''], ['omitted', ''], ['page', sites[0]]]);
  }
  const shown = side.clips.flatMap(c => {
    const part = frames.slice(Math.round(c.outFromMs * side.fps / 1000), Math.round(c.outToMs * side.fps / 1000));
    assert.deepEqual([...new Set(part)], [c.site]);
    return part;
  });
  assert.deepEqual(shown.filter((site, i) => site !== shown[i - 1]), expected);
  assert.ok(guide.split('\n')[2].endsWith(sites.join(', ')));
  assert.deepEqual([...guide.matchAll(/^## (.+\.test)$/gm)].map(m => m[1]), expected);
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { privateSites: ['ranking.test'], exclusions: ['reference.test'] } }));
  const masked = await cmd('cmd=direct');
  assert.equal(masked.status, 'done');
  const protectedSide = JSON.parse(fs.readFileSync(masked.sidecar.path, 'utf8'));
  const protectedFrames = decode(masked.video.path);
  assert.deepEqual(protectedSide.held ?? [], []);
  assert.deepEqual(protectedSide.omitted, []);
  for (const h of side.held) {
    const first = Math.round(h.outFromMs * side.fps / 1000);
    assert.equal(protectedFrames[first - 1], sites[0]);
    assert.equal(protectedFrames[first], 'card');
  }
  assert.ok(protectedFrames.every(f => f === sites[0] || f === 'card'));
  await settings.evaluate(async ({ id, t }) => {
    await chrome.storage.local.set({ abxSettings: {} });
    const { openDB, get, editReplaySource } = await import('/db.js');
    const db = await openDB();
    const session = await get(db, 'sessions', id);
    const from = session.startedAt + t + 100;
    await editReplaySource(db, id, {
      damaged: { from, to: from + 200, chunks: 1 },
      settings: { ...session.settings, privateSites: ['reference.test'] },
    });
    db.close();
  }, { id: sessionId, t: commits[1].t });
  const missing = await cmd('cmd=direct');
  assert.equal(missing.status, 'done');
  const gaps = JSON.parse(fs.readFileSync(missing.sidecar.path, 'utf8'));
  const withheld = decode(missing.video.path);
  // the page change stays held although a part of the next page cannot be read: only that one, with the page before it,
  // and nothing into or out of the private site
  assert.deepEqual(gaps.held, [side.held[0]]);
  assert.deepEqual([...new Set(withheld.slice(Math.round(gaps.held[0].outFromMs * side.fps / 1000), Math.round(gaps.held[0].outToMs * side.fps / 1000)))], [sites[0]]);
  assert.ok(gaps.gaps.some(g => g.lane === 1 && g.fromMs === commits[1].t + 100 && g.toMs === commits[1].t + 300));
  assert.deepEqual(gaps.omitted, []);
  assert.ok(withheld.includes(sites[1]) && !withheld.includes(sites[2]));
  console.log('Protected transitions, stills, guide, private/excluded sites and capture gap: OK');
} finally {
  await ctx.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
