import { chromium } from 'playwright';
import { serve } from './export-lib.mjs';

const PAGE = '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/extension/lib/afr-replay.css">'
  + '<div id="host" style="position:relative;width:1280px;height:720px"></div><script src="/extension/lib/afr-replay.js"></script>'
  + '<script type="module">import { defaultCreateReplayer } from "/extension/stage/stage.js"; window.create = defaultCreateReplayer; window.ready = true;</script>';

const BASE = 1_765_000_000_000;
const tag = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const text = (id, textContent) => ({ type: 3, id, textContent });
const doc = (after) => ({ type: 0, id: 1, childNodes: [
  { type: 1, id: 2, name: 'html', publicId: '', systemId: '' },
  tag(3, 'html', {}, [tag(4, 'head'), tag(5, 'body', { style: 'margin:0;font:24px sans-serif' }, [
    tag(6, 'button', { style: 'position:absolute;left:100px;top:100px;width:300px;height:60px' }, [after ? text(21, 'Moons revealed') : text(7, 'Reveal moons')]),
    tag(8, 'p', { style: 'position:absolute;left:100px;top:400px;width:300px;height:60px;margin:0' }, [text(9, 'Elsewhere')]),
  ])]),
] });
const move = (at, samples) => ({ type: 3, timestamp: BASE + at, data: { source: 1, positions: samples.map(([x, y, id, abs]) => ({ x, y, id, timeOffset: abs - at })) } });
const events = [
  { type: 4, timestamp: BASE, data: { href: 'https://moons.example/', width: 1280, height: 720 } },
  { type: 2, timestamp: BASE + 1, data: { node: doc(false), initialOffset: { top: 0, left: 0 } } },
  move(20000, [[500, 420, 9, 19900]]),
  { type: 3, timestamp: BASE + 24449, data: { source: 2, type: 2, id: 6, x: 150, y: 120 } },
  { type: 3, timestamp: BASE + 24452, data: { source: 0, texts: [], attributes: [], removes: [{ parentId: 6, id: 7 }], adds: [{ parentId: 6, nextId: null, node: text(21, 'Moons revealed') }] } },
  move(24659, [[150, 120, 6, 24283]]),
  move(25100, [[160, 121, 6, 24680], [170, 122, 6, 24800], [180, 123, 6, 24950]]),
  move(25480, [[190, 124, 6, 25100], [520, 430, 9, 25300]]),
  { type: 4, timestamp: BASE + 25600, data: { href: 'https://moons.example/', width: 1280, height: 720 } },
  { type: 2, timestamp: BASE + 25601, data: { node: doc(true), initialOffset: { top: 0, left: 0 } } },
  move(25900, [[200, 125, 6, 25500], [210, 126, 6, 25700], [220, 127, 6, 25850]]),
  move(26400, [[230, 128, 6, 26000]]),
];
const tab = { tabId: 1, name: 'moons', events };
const plain = (list) => JSON.stringify(list, (k, v) => k === 'delay' ? undefined : v);
const before = plain(events);

const { server, base } = await serve();
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
p.on('pageerror', (e) => errors.push(e.message));
await p.route('**/replay-pointer.html', route => route.fulfill({ contentType: 'text/html', body: PAGE }));
await p.goto(base + '/replay-pointer.html');
await p.waitForFunction(() => window.ready);
await p.evaluate((tab) => {
  window.tab = tab;
  window.make = (offline, events = window.tab.events) => {
    window.r?.destroy?.();
    const host = document.getElementById('host');
    host.replaceChildren();
    window.r = window.create({ events }, host, { offline });
  };
  window.look = () => {
    const d = window.r.iframe.contentDocument;
    const btn = d.querySelector('button');
    const m = window.r.wrapper.querySelector('.replayer-mouse');
    return { text: btn.textContent, nodes: btn.childNodes.length, moons: (d.body.textContent.match(/Moons revealed/g) || []).length,
      x: m.style.left ? Math.round(parseFloat(m.style.left)) : null, hoverBtn: btn.classList.contains(':hover') };
  };
  window.at = (t) => { window.r.pause(t); return window.look(); };
}, tab);

const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? ' · ' + detail : '')); };
const pointer = [];
let floor = 0;
for (const e of events) {
  if (e.type === 2 || e.type === 4) floor = e.timestamp - BASE;
  if (e.data?.source === 1) for (const s of e.data.positions) pointer.push({ t: Math.max(floor, e.timestamp - BASE + s.timeOffset), x: s.x, id: s.id });
  if (e.data?.source === 2) pointer.push({ t: e.timestamp - BASE, x: e.data.x, id: e.data.id, click: true });
}
pointer.sort((a, b) => a.t - b.t);
const sampleAt = (t) => { let x = {}; for (const s of pointer) if (s.t < t) x = s; return x; };

for (const offline of [false, true]) {
  const mode = offline ? ' (offline)' : '';
  await p.evaluate((o) => window.make(o), offline);
  const steps = await p.evaluate(() => Array.from({ length: 56 }, (_, i) => {
    const f = 345 + i, t = Math.round(f * 1000 / 15);
    return { f, t, ...window.at(t) };
  }));
  const bad = steps.filter((s) => s.t > 24452 && (s.moons !== 1 || s.nodes !== 1));
  check('forward 15 fps stepping keeps one "Moons revealed" text node' + mode, bad.length === 0 && steps.some((s) => s.moons === 1),
    bad.length ? bad.slice(0, 8).map((s) => 'frame ' + s.f + ' (' + s.t + ' ms): ' + s.moons).join(', ') : steps.length + ' frames');
  const pre = steps.filter((s) => s.t < 24452);
  check('frames before the mutation show the old text' + mode, pre.every((s) => s.text === 'Reveal moons' && s.moons === 0), pre.length + ' frames');
  const cur = steps.filter((s) => s.x !== sampleAt(s.t).x);
  check('cursor on the last recorded sample before each frame' + mode, cur.length === 0, cur.slice(0, 4).map((s) => s.t + ':' + s.x + '≠' + sampleAt(s.t).x).join(', '));
  const hov = steps.filter((s) => !sampleAt(s.t).click && s.hoverBtn !== (sampleAt(s.t).id === 6));
  check('hover follows the samples onto and off the button' + mode, hov.length === 0, hov.slice(0, 4).map((s) => s.t + ':' + s.hoverBtn).join(', '));
}

await p.evaluate(() => window.make(false));
const same = await p.evaluate(() => [25000, 25000, 25000, 25000, 25000].map((t) => window.at(t).moons));
check('same-time scrubbing (5x at 25,000 ms) stays at 1', same.every((n) => n === 1), same.join(','));
const rewind = await p.evaluate(() => [25500, 24300, 24452, 24500, 25200, 24460, 25550, 24000, 25580].map((t) => ({ t, ...window.at(t) })));
check('rewind scrubbing: 0 before the mutation, 1 after, cursor on its sample', rewind.every((s) => s.moons === (s.t > 24452 ? 1 : 0) && s.nodes === 1 && s.x === sampleAt(s.t).x), rewind.map((s) => s.t + ':' + s.moons + '@' + s.x).join(' '));
const across = await p.evaluate(() => [25590, 25650, 25750, 25880, 26100, 26500].map((t) => ({ t, ...window.at(t) })));
check('re-snapshot boundary: one text node and the cursor bounded to the new document', across.every((s) => s.moons === 1 && s.nodes === 1 && s.x === sampleAt(s.t).x) && across[0].x === 520 && across[1].x === 200, across.map((s) => s.t + ':' + s.moons + '@' + s.x).join(' '));
await p.evaluate(() => window.make(false));
const seek = await p.evaluate(() => window.at(25400));
check('single direct seek', seek.moons === 1 && seek.nodes === 1 && seek.x === sampleAt(25400).x, JSON.stringify(seek));
await p.evaluate(() => window.make(false));
await p.evaluate(() => { window.r.play(24300); });
await p.waitForTimeout(1500);
const played = await p.evaluate(() => { const state = window.r.service.state.value; window.r.pause(); return { state, after: window.r.service.state.value, ...window.look() }; });
check('playing through the batches, then pausing, keeps one text node', played.state === 'playing' && played.after === 'paused' && played.moons === 1 && played.nodes === 1, JSON.stringify(played));
const resumed = await p.evaluate(() => [25300, 25400, 25500].map((t) => window.at(t).moons));
check('steps after playing stay at 1', resumed.every((n) => n === 1), resumed.join(','));
const last = await p.evaluate(() => {
  window.make(true, window.tab.events.slice(0, 6));
  return [24453, 24520, 24600, 24659, 24660, 24660, 24660].map(t => window.at(t).moons);
});
check('a trailing backdated batch never repeats the last mutation', last.every(n => n === 1), last.join(','));
const kept = plain(await p.evaluate(() => window.tab.events));
check('recorded events are not changed (apart from the delay the vendor replayer sets on each)', kept === before);
check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
await b.close(); server.close();
const failed = results.filter((ok) => !ok).length;
console.log('\n' + (results.length - failed) + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
