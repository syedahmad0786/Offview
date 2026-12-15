import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const dir = await mkdtemp(path.join(tmpdir(), 'abx-protected-render-'));
const extension = path.join(dir, 'extension');
await cp(new URL('../../extension/', import.meta.url), extension, { recursive: true });
const manifestPath = path.join(extension, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
manifest.permissions.push('offscreen');
await writeFile(manifestPath, JSON.stringify(manifest));
await cp(new URL('../../samples/sample-session.json', import.meta.url), path.join(extension, 'sample-fixture.json'));
await writeFile(path.join(extension, 'fixture.html'), '<!doctype html><script type="module" src="bootstrap.js"></script>');
await writeFile(path.join(extension, 'bootstrap.js'), `import('./fixture.js').catch(error =>
  chrome.runtime.sendMessage({ fixtureResult: { error: String(error.stack || error) } }));`);
await writeFile(path.join(extension, 'fixture.js'), `
import { createProtectedLayout } from './core/protected-agent-layout.js';
import { createProtectedSceneWindow } from './core/protected-agent-scene.js';
import { renderProtectedAgentVideo } from './core/protected-agent-video.js';
import { buildSession } from './core/session.js';
import { put, openDB } from './db.js';
const url = 'https://example.test/site';
const el = (id, tagName, childNodes, attributes = {}) => ({ type: 2, id, tagName, childNodes, attributes });
const text = (id, textContent) => ({ type: 3, id, textContent });
const start = 1000, end = 2250;
const tell = data => chrome.runtime.sendMessage(data);
const id = 'protected-offscreen-fixture';
const session = { id, startedAt: start, endedAt: end, sourceRevision: 'r1', blurNodes: [{ tabId: 1, nodeId: 16 }] };
const chunks = [{ tabId: 1, pageId: 'p', t0: start, t1: end, events: [
  { type: 4, timestamp: start, data: { href: url, width: 960, height: 600 } },
  { type: 2, timestamp: start, data: { node: { id: 1, type: 0, childNodes: [el(2, 'html', [
    el(3, 'head', [el(4, 'style', [text(5, '.randomclass,[aria-label]+p,img[src]+p{display:none} body{font:24px sans-serif;background:#effbfb} #cover{position:absolute;left:0;top:160px;width:100%;height:45px;background:#eee;pointer-events:none} #covered{position:absolute;left:20px;top:170px;margin:0}')])]),
    el(6, 'body', [el(7, 'h1', [text(8, 'Review pipeline')]), el(9, 'p', [text(10, 'Initial body state')]),
      el(11, 'p', [text(12, 'Plain sentence hidden by selector')], { class: 'randomclass' }),
      el(13, 'input', [], { value: 'Typed input secret' }),
      el(14, 'p', [text(15, 'Caption behind a pointer-transparent cover')], { id: 'covered' }),
      el(18, 'div', [], { id: 'cover' }), el(16, 'p', [text(17, 'Manual mask coverage')]),
      el(19, 'p', [text(20, 'jane@example.test')]),
      el(21, 'span', [], { 'aria-label': 'layout state' }),
      el(22, 'p', [text(23, 'Sentence suppressed by an aria selector')]),
      el(24, 'img', [], { src: 'https://never-load.test/fixture.png', width: '20', height: '20' }),
      el(25, 'p', [text(26, 'Sentence suppressed by an inert resource selector')]),
    ]),
  ])] } } },
  { type: 3, timestamp: 1650, data: { source: 0, texts: [{ id: 10, value: 'Finished body state with updates' }], attributes: [], adds: [], removes: [] } },
] }];
const model = buildSession({ session, tabs: [{ tabId: 1, url }], chunks, steps: [{ ts: start + 100, tabId: 1, kind: 'click', url, label: 'Clicked' }] });
try {
  await tell({ fixtureStage: 'started' });
  const db = await openDB();
  await put(db, 'sessions', session);
  db.close();
  let ticks = 0;
  requestAnimationFrame(() => ticks++);
  await tell({ fixtureStage: 'layout' });
  const layout = await createProtectedLayout();
  const range = createProtectedSceneWindow(chunks, model.tabs[0], {}, {}, null, session.blurNodes, layout.measure);
  const first = range(start).raster;
  const next = range(end).raster;
  const packaged = await fetch('sample-fixture.json').then(r => r.json());
  const sampleModel = buildSession(packaged);
  const sample = sampleModel.tabs.map(tab => {
    const input = packaged.chunks.filter(c => c.tabId === tab.tabId);
    try {
      const measure = createProtectedSceneWindow(input, tab, {}, {}, null, [], layout.measure);
      const frame = measure(tab.events.find(e => e.type === 2).timestamp);
      const body = frame.raster?.rows.map(row => row.text).join(' ');
      return { host: tab.host, coverage: frame.coverage, visibleRuns: frame.raster?.rows.length ?? 0,
        trailProse: tab.host === 'trails.test' ? /explore quiet paths between the forest and the lake/i.test(body) : null };
    } catch (e) {
      return { host: tab.host, coverage: 'rejected', error: String(e.stack).split('\\n').slice(0, 3).join('\\n') };
    }
  });
  layout.close();
  await tell({ fixtureStage: 'render' });
  const media = await renderProtectedAgentVideo({ model, settings: {}, blur: {},
    job: { kind: 'video', layout: 'director', range: { from: start, to: end }, tabIds: [1], fps: 15, speed: 1, skip: false },
    loadWindow: async () => ({ chunks }),
    save: async blob => {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      await tell({ fixtureBytes: Array.from(bytes) });
      return { requested: true };
    },
  });
  const { fillText, getImageData } = OffscreenCanvasRenderingContext2D.prototype;
  const { encode } = VideoEncoder.prototype;
  const cardLabels = new Set();
  OffscreenCanvasRenderingContext2D.prototype.fillText = function(text, ...args) {
    if (text.startsWith('Scene omitted:') || text.startsWith('(tab ')) cardLabels.add(text);
    return fillText.call(this, text, ...args);
  };
  const policy = async (cut, length, skip = false, corrupt = false, privateAt = null, fault = null) => {
    const tabId = 83, last = start + length;
    const bad = structuredClone(chunks[0]);
    Object.assign(bad, { tabId, t1: last });
    bad.events.splice(2);
    if (fault === 'late-paint') bad.events.push({ type: 3, timestamp: start + 600, data: {
      source: 0, texts: [{ id: 10, value: 'Later verified body' }],
    } });
    const cuts = Array.isArray(cut) ? cut : cut == null ? [] : [cut];
    for (const [index, ts] of cuts.entries()) {
      const change = index % 2 ? { removes: [{ id: 50, parentId: 3 }] } : { adds: [{
        parentId: 3, nextId: null, node: el(50, 'style', [text(51, 'input[value="Never reconstruct raw form values"] + p { display:none }')]),
      }] };
      bad.events.push({ type: 3, timestamp: start + ts, data: { source: 0, ...change } });
    }
    const steps = [{ ts: start + 100, tabId, kind: 'click', url }];
    if (skip) steps.push({ ts: start + 9500, tabId, kind: 'click', url });
    if (privateAt != null) steps.push({ ts: start + privateAt, tabId, kind: 'spa', url: 'https://example.test/private' });
    const mixed = buildSession({ session: { ...session, endedAt: last, blurNodes: [{ tabId, nodeId: 16 }] },
      tabs: [{ tabId, url }], chunks: [bad], steps });
    let saved = false, encoded = 0;
    const decode = HTMLImageElement.prototype.decode;
    const append = Element.prototype.append;
    if (fault === 'late-paint') HTMLImageElement.prototype.decode = function () {
      HTMLImageElement.prototype.decode = decode;
      return new Promise(() => {});
    };
    if (fault === 'late-layout') Element.prototype.append = function (...nodes) {
      if (this === document.body && nodes[0]?.tagName === 'IFRAME') return;
      return append.apply(this, nodes);
    };
    VideoEncoder.prototype.encode = function(...args) { encoded++; return encode.apply(this, args); };
    if (corrupt) OffscreenCanvasRenderingContext2D.prototype.getImageData = function(...args) {
      const image = getImageData.apply(this, args);
      image.data.fill(0);
      return image;
    };
    try {
      const output = await renderProtectedAgentVideo({ model: mixed, settings: { privateSites: ['example.test/private'] }, blur: {},
        job: { kind: 'video', layout: 'director', range: { from: start, to: last }, tabIds: [tabId], fps: 15, speed: 1, skip },
        loadWindow: async () => ({ chunks: [bad] }),
        save: async () => { saved = true; },
      });
      return { ...output, saved, encoded };
    } finally {
      HTMLImageElement.prototype.decode = decode;
      Element.prototype.append = append;
      OffscreenCanvasRenderingContext2D.prototype.getImageData = getImageData;
      VideoEncoder.prototype.encode = encode;
    }
  };
  const policies = {
    under: await policy(1400, 2000),
    half: await policy(1000, 2000),
    over: await policy(800, 2000),
    mixedOver: await policy([400, 1600, 1800, 3000, 3400], 4000),
    majorityBeforePaint: await policy([0, 1400], 2000, false, true),
    majorityBeforeTimeout: await policy([0, 1400], 2000, false, false, null, 'late-paint'),
    skip: await policy(9200, 10000, true),
    private: await policy(null, 2000, false, false, 1000),
    checksum: await policy(null, 2000, false, true),
    slowPaint: await policy(null, 2000, false, false, null, 'late-paint'),
    slowLayout: await policy(null, 2000, false, false, null, 'late-layout'),
  };
  OffscreenCanvasRenderingContext2D.prototype.fillText = fillText;
  const sampleChunk = packaged.chunks[0], sampleStart = sampleChunk.events[0].timestamp, sampleEnd = sampleStart + 4500;
  const sampleSession = { ...session, id: 'packaged-protected-fixture', startedAt: sampleStart, endedAt: sampleEnd, blurNodes: [] };
  const wikiModel = buildSession({ session: sampleSession, tabs: packaged.tabs.filter(t => t.tabId === sampleChunk.tabId),
    chunks: [sampleChunk], steps: [{ ts: sampleStart + 200, tabId: sampleChunk.tabId, kind: 'click' },
      { ts: sampleEnd, tabId: sampleChunk.tabId, kind: 'close' }] });
  const sampleDb = await openDB();
  await put(sampleDb, 'sessions', sampleSession);
  sampleDb.close();
  let wikiHeader;
  const wikiMedia = await renderProtectedAgentVideo({ model: wikiModel, settings: {}, blur: {},
    job: { kind: 'video', layout: 'director', range: { from: sampleStart, to: sampleEnd }, tabIds: [sampleChunk.tabId], fps: 15, speed: 1, skip: false },
    loadWindow: async () => ({ chunks: [sampleChunk] }),
    save: async blob => {
      wikiHeader = new TextDecoder().decode(await blob.slice(4, 8).arrayBuffer());
      return { requested: true };
    },
  });
  await tell({ fixtureResult: { first, next, sample, media, policies, cardLabels: [...cardLabels], wikiMedia, wikiHeader, ticks, viewport: [innerWidth, innerHeight] } });
} catch (error) {
  await tell({ fixtureResult: { error: error.stack } });
}
`);
execFileSync(process.execPath, ['--check', path.join(extension, 'fixture.js')], { stdio: 'inherit' });

const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
  headless: true, channel: 'chromium',
  args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension,
    '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
});
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  await sw.evaluate(() => {
    globalThis.renderResults = {};
    chrome.runtime.onMessage.addListener((msg, _sender, send) => {
      for (const key of ['fixtureStage', 'fixtureResult', 'fixtureBytes']) if (key in msg) globalThis.renderResults[key] = msg[key];
      if ('fixtureStage' in msg || 'fixtureResult' in msg || 'fixtureBytes' in msg) send(null);
    });
    return chrome.offscreen.createDocument({ url: 'fixture.html', reasons: ['DOM_PARSER'], justification: 'Isolated layout proof' });
  });
  let result;
  for (let i = 0; i < 900 && !result; i++) {
    result = await sw.evaluate(() => globalThis.renderResults.fixtureResult);
    if (!result) await delay(50);
  }
  assert.ok(result, 'Offscreen fixture did not complete: ' + JSON.stringify(await sw.evaluate(() => globalThis.renderResults.fixtureStage)));
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.ticks, 0, 'Fixture must not receive animation frames');
  assert.deepEqual(result.viewport, [0, 0]);
  const initial = result.first?.rows.map(r => r.text).join('\n');
  const final = result.next?.rows.map(r => r.text).join('\n');
  assert.match(initial, /Initial body state/);
  assert.match(final, /Finished body state with updates/);
  assert.doesNotMatch(initial + final, /hidden by selector|pointer-transparent cover|input secret|Manual mask coverage|jane@example|inert resource selector|aria selector/);
  assert.ok(result.sample.every(s => s.visibleRuns > 0), JSON.stringify(result.sample));
  assert.equal(result.sample.find(s => s.host === 'trails.test')?.trailProse, true, JSON.stringify(result.sample));
  assert.deepEqual([result.media.omittedScenes, result.media.omittedDurationMs, result.media.timelineDurationMs], [[], 0, Math.round(19000 / 15)]);
  // 'skip': a 10 s lane with idle skipping keeps 2.8 s of moments; the default cut holds a lane for 3 s
  // (core/export-scenes.js), so the stretch before its second moment starts 0.2 s earlier and the video is 3 s long
  for (const [name, from, to] of [['under', 1400, 2000], ['half', 1000, 2000], ['skip', 2200, 3000]]) {
    const output = result.policies[name];
    assert.equal(output.status, 'done', JSON.stringify(output));
    assert.equal(output.saved, true);
    assert.deepEqual(output.omittedScenes, [{ tab: 1, fromMs: from, toMs: to, durationMs: to - from }]);
    assert.deepEqual([output.omittedDurationMs, output.timelineDurationMs], [to - from, to]);
  }
  assert.deepEqual([result.policies.over.status, result.policies.over.reason, result.policies.over.saved], ['failed', 'omitted-majority', false]);
  assert.deepEqual(result.policies.over.omittedScenes, [{ tab: 1, fromMs: 800, toMs: 2000, durationMs: 1200 }]);
  assert.deepEqual([result.policies.over.omittedDurationMs, result.policies.over.timelineDurationMs], [1200, 2000]);
  const mixedOver = result.policies.mixedOver;
  assert.deepEqual([mixedOver.status, mixedOver.reason, mixedOver.saved, mixedOver.encoded], ['failed', 'omitted-majority', false, 27]);
  assert.deepEqual(mixedOver.omittedScenes, [
    { tab: 1, fromMs: 400, toMs: 1600, durationMs: 1200 },
    { tab: 1, fromMs: 1800, toMs: 3000, durationMs: 1200 },
    { tab: 1, fromMs: 3400, toMs: 4000, durationMs: 600 },
  ]);
  assert.deepEqual([mixedOver.omittedDurationMs, mixedOver.timelineDurationMs], [3000, 4000]);
  for (const majorityFirst of [result.policies.majorityBeforePaint, result.policies.majorityBeforeTimeout]) {
    assert.deepEqual([majorityFirst.reason, majorityFirst.omittedScenes, majorityFirst.timelineDurationMs, majorityFirst.encoded, majorityFirst.saved],
      ['omitted-majority', [{ tab: 1, fromMs: 0, toMs: 2000, durationMs: 2000 }], 2000, 0, false]);
  }
  assert.deepEqual([result.policies.private.status, result.policies.private.omittedScenes, result.policies.private.diag.maskedFrames], ['done', [], 15]);
  assert.deepEqual([result.policies.checksum.status, result.policies.checksum.reason, result.policies.checksum.saved], ['failed', 'privacy-checksum', false]);
  assert.deepEqual([result.policies.slowLayout.status, result.policies.slowLayout.reason, result.policies.slowLayout.saved], ['failed', 'timeout', false]);
  assert.deepEqual([result.policies.slowPaint.status, result.policies.slowPaint.omittedScenes, result.policies.slowPaint.saved],
    ['done', [{ tab: 1, fromMs: 0, toMs: 600, durationMs: 600 }], true]);
  for (const key of ['omittedScenes', 'omittedDurationMs', 'timelineDurationMs']) assert.equal(Object.hasOwn(result.policies.checksum, key), false);
  assert.ok(result.cardLabels.includes('Scene omitted: couldn’t render safely'));
  assert.ok(result.cardLabels.includes('(tab 1, 00:00:02.200–00:00:03.000)'));
  assert.equal(result.wikiMedia.status, 'done', JSON.stringify(result.wikiMedia));
  assert.equal(result.wikiHeader, 'ftyp');
  assert.ok(result.wikiMedia.diag.verifiedFrames >= 60, JSON.stringify(result.wikiMedia));
  assert.equal(result.media.status, 'done', JSON.stringify(result.media));
  assert.equal(result.media.diag.verifiedFrames, result.media.frames);
  const data = await sw.evaluate(() => globalThis.renderResults.fixtureBytes);
  const file = path.join(dir, 'video.mp4');
  await writeFile(file, Uint8Array.from(data));
  const frames = execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v',
    '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim();
  assert.equal(+frames, result.media.frames);
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'crop=500:200:120:150,scale=250:100:flags=neighbor,format=rgb24',
    '-threads', '1', '-f', 'rawvideo', '-'], { maxBuffer: 8 << 20 });
  const stride = 250 * 100 * 3;
  assert.notDeepEqual(pixels.subarray(0, stride), pixels.subarray(-stride));
  console.log(`Offscreen layout protected the CSS-hidden, covered, manually masked and typed/PII text; encoded ${frames} visibly changing frames`);
  console.log('Packaged recorded snapshots:', JSON.stringify(result.sample));
  console.log('Packaged trail guide MP4:', JSON.stringify(result.wikiMedia));
  console.log('Omission policy:', Object.fromEntries(Object.entries(result.policies).map(([name, r]) => [name, r.reason || `${r.omittedDurationMs}/${r.timelineDurationMs} ms`])));
} finally {
  await ctx.close();
  await rm(dir, { recursive: true, force: true });
}
