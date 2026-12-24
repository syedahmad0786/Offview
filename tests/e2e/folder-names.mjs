// A folder of the person's computer, in a step title, a note, the request and the agent's words, is drawn in no video:
// the walkthrough in 16:9 and 9:16, the full recording and the Task view. Every word the export draws is looked at as
// it is drawn, so nothing is read back from pixels. Made-up words and pages.
//   node tests/e2e/folder-names.mjs [outDir]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright';
import { ffprobe, finishExport, root, savedViewer, startExport } from './export-lib.mjs';
import { recordTask } from './task-view-lib.mjs';

const PERSON = 'jordan-examplesson', WHERE = '/home/' + PERSON + '/plans/offsite.md';
const out = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'folder-names-'));
fs.mkdirSync(out, { recursive: true });
const dump = await recordTask({ tabs: 3, seconds: 14 });
const start = dump.session.startedAt, end = dump.session.endedAt, tabId = dump.tabs.at(-1).tabId, url = dump.tabs.at(-1).url;
const say = (role, intent) => dump.steps.find(s => s.kind === 'chat' && !s.actor && s.role === role && s.intent === intent);
say('person', 'instruction').text = 'Compare the venues and write the plan to ' + WHERE;
say('agent', 'plan').text = 'I will write to ' + WHERE;
dump.steps.findLast(s => s.kind === 'chat' && !s.actor && s.intent === 'result').text = 'The plan is in ' + WHERE;
for (const s of dump.steps) if (s.kind === 'chat' && s.actor && s.intent === 'result') s.text = 'The fares are in ' + WHERE;
dump.steps.push({ sessionId: 'task', tabId, ts: start + (end - start) * .5, kind: 'note', title: 'Saved to ' + WHERE, text: 'Kept a copy in ' + WHERE, label: 'Saved to ' + WHERE, url });
for (const f of [.3, .7, .9]) dump.steps.push({ sessionId: 'task', tabId, ts: start + (end - start) * f, kind: 'click', label: 'Clicked "' + WHERE + '"', url });
// a command and what it printed, for the terminal's lane
const run = 'a'.repeat(24), printed = [[0, `wrote ${WHERE}\n\x1b[31mred ${WHERE}\x1b[0m\nC:\\Users\\${PERSON}\\plan.md\n`]], term = (at, more) => dump.steps.push({ sessionId: 'task', tabId: 0, ts: start + (end - start) * at, kind: 'term', run, ...more });
term(.2, { op: 'open', agent: 'claude', cmd: 'cat ' + WHERE });
term(.3, { op: 'out', n: 0, z: gzipSync(JSON.stringify(printed)).toString('base64') });
term(.9, { op: 'end', code: 0 });
dump.steps.sort((a, b) => a.ts - b.ts);

const ext = process.env.ABX_EXT || path.join(root, 'extension');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-names-prof-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: ['--load-extension=' + ext, '--disable-extensions-except=' + ext, '--window-size=1600,1000'] });
const drawn = new Map();
let during = null;
try {
  await ctx.exposeBinding('__drawn', (_, where, text) => { if (during) { const key = during + ' | ' + where + (where.startsWith('model ') ? ' ' + text : ''); if (!drawn.has(key)) drawn.set(key, text); } });
  // Offview's own words only: the replayed pages are documents of their own, and hold no such folder
  await ctx.addInitScript(person => {
    if (!/^chrome-extension:/.test(location.href)) return;
    const look = () => {
      const walk = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT);
      for (let n; (n = walk.nextNode());) if (n.data.includes(person) || n.data.includes('[local file]') || n.parentElement?.closest('.tv-model')) {
        const names = [];
        for (let e = n.parentElement; e && names.length < 6; e = e.parentElement) names.push(e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().replace(/\s+/g, '.') : ''));
        window.__drawn((n.data.includes(person) ? 'FOLDER ' : n.data.includes('[local file]') ? 'hidden ' : 'model ') + location.pathname + ' ' + names.join(' < '), n.data.slice(0, 120)).catch(() => {});
      }
    };
    new MutationObserver(look).observe(document, { childList: true, subtree: true, characterData: true });
  }, PERSON);
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const viewer = await savedViewer(ctx, sw, dump);
  // A model run from the person's own folder. Offview does not save such a name (core/trace-facts.js safeModel), so it is
  // put into the saved recording itself: what draws it must hide it too. One helper keeps an ordinary model.
  const saved = await ctx.newPage();
  await saved.goto(new URL('settings.html', viewer).href);
  const models = await saved.evaluate(async ([id, model]) => {
    const { openDB, get } = await import('/db.js'), db = await openDB(), session = await get(db, 'sessions', id), was = session.agents.map(a => a.model);
    for (const a of session.agents) if (a.id !== 3) a.model = model;
    session.pageBlur = { enabled: false }; // blur would cover the name in a folder by itself, and prove nothing here
    const tx = db.transaction('sessions', 'readwrite');
    tx.objectStore('sessions').put(session);
    await new Promise((done, fail) => { tx.oncomplete = done; tx.onerror = tx.onabort = () => fail(tx.error); });
    db.close();
    return was;
  }, [new URL(viewer).searchParams.get('session'), '/home/' + PERSON + '/models/small.gguf']);
  assert.deepEqual(models, ['claude-opus-5-6', 'gpt-6.2-sol', 'claude-opus-5-5'], 'an ordinary model is saved with its agent');
  await saved.close();
  for (const [name, options] of Object.entries({
    'walkthrough 16x9': { format: '16x9', cut: 'walkthrough', captions: true }, 'walkthrough 9x16': { format: '9x16', cut: 'walkthrough', captions: true },
    'full 16x9': { format: '16x9', cut: 'full', captions: true }, task: null, clean: null })) {
    const p = await ctx.newPage();
    await p.addInitScript(() => { window.__abxExportInStudio = true; });
    await p.goto(viewer);
    await p.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'), null, { timeout: 120000 });
    await p.bringToFront();
    during = name;
    const blurred = await p.evaluate(() => window.__abx.blurOn);
    let t0;
    if (options) t0 = await startExport(p, { kind: 'video', ...options });
    else {
      await p.click('#export');
      await p.click(name === 'task' ? '[data-presentation="task"]' : '[data-kind="video"]');
      if (name === 'clean') {
        await p.click('[data-presentation="clean"]');
        await p.waitForFunction(() => { const go = document.querySelector('#insExport [data-go]'); return go && !go.disabled; });
      }
      await p.evaluate(() => { window.__abxLastExport = null; });
      p.once('download', d => { p.__abxDownload = d; });
      await p.click('#insExport [data-go]');
      t0 = Date.now();
    }
    const { file, info } = await finishExport(p, out, t0, { timeoutMs: 600000 });
    during = null;
    assert.equal(info?.status, 'done', name + ': ' + JSON.stringify(info));
    assert.equal(blurred, false, name + ' was made without blur');
    if (name === 'clean') { fs.renameSync(file, path.join(out, 'clean.zip')); await p.close(); continue; }
    const kept = path.join(out, name.replace(' ', '-') + '.mp4'), { duration } = (fs.renameSync(file, kept), ffprobe(kept));
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', kept, '-vf', 'fps=' + (12 / duration).toFixed(4) + ',scale=480:-1,tile=4x3', '-frames:v', '1', kept.replace('.mp4', '.png')]);
    await p.close();
  }
  // Studio itself, on the person's own screen, keeps the words as they are; only what goes into a file counts
  const inFiles = [...drawn].filter(([key]) => key.includes(' /export.html '));
  if (process.env.OFFVIEW_SHOW) for (const [key, text] of drawn) console.log(key, '::', text);
  const shown = inFiles.filter(([key]) => key.includes('| FOLDER '));
  assert.deepEqual(shown, [], 'the folder was drawn');
  assert.ok(inFiles.some(([key, text]) => key.startsWith('task | model ') && text === 'Claude Opus 5.5'), 'an ordinary model is drawn by its name');
  // and every place that would have drawn it did draw the words around it
  for (const [name, places] of Object.entries({ 'walkthrough 16x9': ['.xp-title-card', '.cr-text', '.cap-t', '.ovl-bubble'], 'walkthrough 9x16': ['.xp-title-card', '.cr-text', '.cap-t', '.ovl-bubble'],
    'full 16x9': ['.cap-t', '.ovl-bubble'], task: ['.tv-cap', '.tv-lbl', '.tv-agent', '.tv-model', '.cp-ask', '.cp-agent', '.ovl-bubble'], clean: ['.term-prompt', '.tl-line'] })) {
    for (const place of places) assert.ok(inFiles.some(([key]) => key.startsWith(name + ' | hidden ') && key.includes(place)), name + ' drew nothing in ' + place);
    console.log('PASS ' + name + ': the folder is hidden in ' + places.join(', '));
  }
} finally { await ctx.close(); fs.rmSync(profile, { recursive: true, force: true }); }
