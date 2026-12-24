// The conversation lane in Studio, the SOP and the exported walkthrough, on the sample recording with a
// task chat added: Studio's Conversation pane and track (chips and rings seek, the message in force marked, steps
// folded under each message, \ collapses); the SOP grouping the steps under what was asked with the agent's result; the 16:9 video drawing the
// conversation in a panel beside the page (the page is moved over, never covered) and none with the setting off; the
// 9:16 video as a band under the page. The email and phone number in the request are never readable.
// Usage: node tests/e2e/conversation-studio.mjs [outDir]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { root, serve, launch, openViewer, startExport, finishExport, ffprobe } from './export-lib.mjs';

const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'abx-conv-'));
fs.mkdirSync(out, { recursive: true });
const RAW = ['dana.whitfield', '415 555 0134', '555 0134'];
const d = JSON.parse(fs.readFileSync(path.join(root, 'samples/sample-session.json'), 'utf8'));
const S = d.session.startedAt;
const CHAT = [
  [0, 'person', '', 'Look up how Chrome relates to Chromium on Wikipedia, check the Hacker News thread about it, then fill the pizza order for Dana (dana.whitfield@example.invalid, +1 415 555 0134).'],
  [2000, 'agent', 'plan', 'Plan: Wikipedia (Web browser, then Google Chrome), the top Hacker News thread, then the order form.'],
  [21500, 'agent', 'action', 'Google Chrome article is loading. Opening the Hacker News thread meanwhile.'],
  [33000, 'agent', 'action', 'Filling the order: name, phone, Large, extra cheese and mushroom.'],
  [38500, 'agent', '', 'Order form filled.'],
  [45000, 'person', '', 'Also add delivery instructions: leave it at the front desk.'],
  [74500, 'agent', '', 'Done. Chrome is the Google build of the open-source Chromium project; the order has the delivery note.'],
];
for (const [t, role, intent, text] of CHAT) d.steps.push({ tabId: 0, ts: S + t, kind: 'chat', role, ...(intent ? { intent } : {}), text, src: 'post' });
// an agent marker after the closing answer: not video activity, so with idle skipped the frames stop before it
d.steps.push({ tabId: d.tabs[0].tabId, ts: S + 75500, kind: 'marker', label: 'wrap-up', verb: 'Marker', target: 'wrap-up' });
const sessionFile = path.join(out, 'session.json');
fs.writeFileSync(sessionFile, JSON.stringify(d));
const { server, base } = await serve(sessionFile);
const { ctx } = await launch();
// nothing the conversation adds reaches the network. (Page images inside the replay frames are left out of this check:
// on this http harness the sample's Wikipedia stylesheet images load from the replay's about:blank frames on main
// too, with offline replay on; that belongs to the replay's offline policy, not to the conversation.)
const remote = [];
let requests = 0, replayImages = 0;
ctx.on('request', (r) => {
  requests++;
  const u = new URL(r.url());
  if (['chrome-extension:', 'data:', 'blob:'].includes(u.protocol) || ['127.0.0.1', 'localhost'].includes(u.hostname)) return;
  if (r.resourceType() === 'image' && r.frame()?.url() === 'about:blank') { replayImages++; return; }
  remote.push(r.resourceType() + ' ' + u.host + ' <- ' + (r.frame()?.url() || '?').slice(0, 60));
});
const errors = [];
let passed = 0;
const ok = (name) => { passed++; console.log('PASS ' + name); };
// mean RGB of a region of a video frame at time s
const region = (file, s, [x, y, w, h]) => {
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(s), '-i', file, '-frames:v', '1', '-vf', 'crop=' + w + ':' + h + ':' + x + ':' + y + ',scale=1:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  return [...buf.subarray(0, 3)];
};
const near = (a, b, tol = 6) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
try {
  const p = await openViewer(ctx, base, errors);
  await p.waitForFunction(() => !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 60000 });

  await p.click('#blur'); // Studio starts with blur off
  assert.equal(await p.getAttribute('#blur', 'aria-pressed'), 'true');

  // Studio: the conversation pane on the left, the Conversation track on the timeline
  assert.equal(await p.locator('#conv').isVisible(), true);
  assert.equal(await p.locator('.vm.conv-on').count(), 1, 'a recording with messages opens the pane');
  assert.equal((await p.locator('#convN').textContent()).trim(), '7');
  assert.equal(await p.locator('#convList .cv-m').count(), 7);
  const paneBox = await p.locator('#conv').boundingBox(), stageBox = await p.locator('#stage').boundingBox();
  assert.ok(paneBox.x < 2 && stageBox.x >= paneBox.x + paneBox.width - 1, 'the pane sits left of the replay: ' + JSON.stringify([paneBox, stageBox]));
  const listText = await p.locator('#convList').textContent();
  assert.match(listText, /Look up how Chrome relates/);
  for (const raw of RAW) assert.ok(!listText.includes(raw), 'Studio blurs ' + raw);
  assert.equal(await p.locator('.tl-lab.chat-row').count(), 1);
  assert.ok(await p.locator('.tl-lane.chat-row .mk.chat').count() >= 6);
  const rel = (i) => p.evaluate((i) => window.__abx.model.chat[i].ts - window.__abx.model.start, i);
  const now = () => p.evaluate(() => window.__abx.T - window.__abx.model.start);
  await p.locator('#convList .cv-m[data-i="5"] .cv-t').click();
  assert.ok(Math.abs(await now() - await rel(5)) < 50, 'the mm:ss chip seeks');
  assert.equal(await p.locator('#convList .cv-m.cur').getAttribute('data-i'), '5');
  assert.equal(await p.locator('#convList .cv-m.later').count(), 1);
  assert.equal(await p.locator('.tl-lane .mk.chat.now').getAttribute('data-c'), '5', 'the track marks the message in force');
  await p.locator('.tl-lane .mk.chat[data-c="1"]').click();
  assert.ok(Math.abs(await now() - await rel(1)) < 50, 'a dot on the track seeks');
  assert.equal(await p.locator('#convList .cv-m.cur').getAttribute('data-i'), '1');
  const fold = p.locator('#convList .cv-m[data-i="1"] .cv-fold');
  const n = Number((await fold.textContent()).match(/\d+/)[0]);
  assert.ok(n >= 1);
  assert.equal(await p.locator('#convList .cv-m[data-i="1"] .cv-steps').count(), 0, 'the steps start folded');
  await fold.click();
  assert.equal(await p.locator('#convList .cv-m[data-i="1"] .cv-steps li').count(), n);
  const stepBtn = p.locator('#convList .cv-m[data-i="1"] .cv-steps button').last();
  const stepI = Number(await stepBtn.getAttribute('data-step'));
  await stepBtn.click();
  const stepAt = await p.evaluate((i) => window.__abx.model.steps[i].ts - window.__abx.model.start, stepI);
  assert.ok(Math.abs(await now() - stepAt - 250) < 50, 'a step under a message seeks (to just after it, like the step log)');
  await p.screenshot({ path: path.join(out, 'studio.png') });
  await p.evaluate(() => document.activeElement?.blur());
  await p.keyboard.press('Backslash');
  assert.equal(await p.locator('.vm.conv-min').count(), 1, '\\ collapses the pane');
  assert.equal(await p.locator('#convList').isVisible(), false);
  const wide = await p.locator('#stage').boundingBox();
  assert.ok(wide.width > stageBox.width + 200, 'the replay takes the room back');
  await p.click('#convToggle');
  assert.equal(await p.locator('.vm.conv-on').count(), 1);
  assert.equal(await p.evaluate(() => localStorage.getItem('abx.conv.open')), '1', 'the choice is remembered');
  ok('Studio: conversation pane (chips seek, message in force highlighted, steps folded under each message, \\ collapses), Conversation track, blurred text');

  // SOP
  let t0 = await startExport(p, { kind: 'sop' });
  let r = await finishExport(p, out, t0, { timeoutMs: 120000 });
  const md = await p.evaluate(() => window.__abxLastExport?.md || '');
  assert.equal(r.info?.status, 'done', JSON.stringify(r.info));
  assert.equal((md.match(/\*\*Asked:\*\*/g) || []).length, 2, md.slice(0, 1500));
  assert.match(md, /\*\*Plan:\*\* Plan: Wikipedia/);
  assert.match(md, /\*\*Result:\*\* Order form filled\./);
  assert.match(md, /\*\*Result:\*\* Done\./);
  assert.ok(md.indexOf('Asked:** Look up') < md.indexOf('1. '), 'the request comes before the first step');
  for (const raw of RAW) assert.ok(!md.includes(raw), 'SOP blurs ' + raw);
  fs.writeFileSync(path.join(out, 'sop.md'), md);
  // the SOP carries the conversation as text: its step pictures are the page alone, at full width
  const zip = fs.readdirSync(out).find((f) => f.endsWith('-sop.zip'));
  const unz = path.join(out, 'sop');
  execFileSync('unzip', ['-o', '-q', path.join(out, zip), '-d', unz]);
  const shot = path.join(unz, 'images', 'step-05.png');
  const px = (crop) => [...execFileSync('ffmpeg', ['-v', 'error', '-i', shot, '-vf', 'crop=' + crop + ',scale=1:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])];
  // the lower right, where a panel would be, shows the backdrop
  const corner = px('iw*0.07:ih*0.3:iw*0.895:ih*0.6'), backdrop = px('12:300:4:ih*0.3');
  assert.ok(near(corner, backdrop, 6), 'step pictures have no conversation panel: ' + corner + ' vs backdrop ' + backdrop);
  ok('SOP: steps under what was asked, with the plan and the result; nothing sensitive readable');

  // video, 16:9, with the conversation
  const seen = new Set();
  let rendering = false;
  const peek = async () => { const w = await p.__abxPopup; for (rendering = true; rendering && w && !w.isClosed();) { const t = await w.evaluate(() => document.querySelector('.chat-rail')?.textContent || '').catch(() => ''); if (t) seen.add(t); await new Promise((res) => setTimeout(res, 150)); } };
  t0 = await startExport(p, { kind: 'video', format: '16x9', speed: 4, skip: true });
  const peeking = peek();
  r = await finishExport(p, out, t0, { timeoutMs: 600000 });
  rendering = false;
  await peeking;
  assert.equal(r.info?.status, 'done', JSON.stringify(r.info));
  const withChat = r.file;
  fs.renameSync(withChat, path.join(out, 'with-chat-16x9.mp4'));
  const v1 = path.join(out, 'with-chat-16x9.mp4');
  assert.deepEqual([ffprobe(v1).width, ffprobe(v1).height], [1920, 1080]);
  const all = [...seen].join('\n');
  assert.ok(seen.size >= 2 && /Look up how Chrome/.test(all) && /Also add delivery/.test(all), [...seen].map((x) => x.slice(0, 80)).join(' | '));
  assert.match(all, /Done\. Chrome is the Google build/, 'the closing answer reaches the video');
  for (const raw of RAW) assert.ok(!all.includes(raw), 'the video panel never holds ' + raw);
  // the empty lower part of the panel, the gap between the page and the panel, an empty strip of the page beside its labels (backdrop when there is no panel), the backdrop
  const railWith = region(v1, 5, [1600, 790, 240, 70]);
  const gapWith = region(v1, 5, [1345, 200, 36, 600]);
  const pageLeftWith = region(v1, 5, [260, 400, 44, 300]);
  const bgWith = region(v1, 5, [8, 300, 40, 500]);
  ok('16:9 video: the conversation panel follows the replay (' + seen.size + ' states), text blurred');

  // video, 16:9, with the setting off
  await p.evaluate(() => { window.__abx.settings.chatInVideo = false; });
  t0 = await startExport(p, { kind: 'video', format: '16x9', speed: 4, skip: true });
  r = await finishExport(p, out, t0, { timeoutMs: 600000 });
  assert.equal(r.info?.status, 'done', JSON.stringify(r.info));
  fs.renameSync(r.file, path.join(out, 'no-chat-16x9.mp4'));
  const v2 = path.join(out, 'no-chat-16x9.mp4');
  const railWithout = region(v2, 5, [1600, 790, 240, 70]);
  const bg = region(v2, 5, [8, 300, 40, 500]);
  assert.ok(near(railWith, [255, 255, 255], 6), 'a white panel on the right: ' + railWith);
  assert.ok(!near(railWithout, [255, 255, 255], 10), 'no panel with the setting off, only the backdrop: ' + railWithout + ' (backdrop ' + bg + ')');
  assert.ok(near(gapWith, bgWith, 6), 'the backdrop shows between the page and the panel, so neither covers the other: ' + gapWith + ' vs ' + bgWith);
  assert.ok(near(pageLeftWith, [255, 255, 255], 12) && near(region(v2, 5, [260, 400, 44, 300]), bg, 6), 'the page moved left to make room: ' + pageLeftWith);
  for (const s of [1, 5, 12]) execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(s), '-i', v1, '-frames:v', '1', path.join(out, 'with-chat-' + s + 's.png')]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '5', '-i', v2, '-frames:v', '1', path.join(out, 'no-chat-5s.png')]);
  ok('the setting turns the panel off (right edge ' + railWithout + ' vs ' + railWith + ', background ' + bg + ')');

  // video, 9:16: a band under the page
  await p.evaluate(() => { window.__abx.settings.chatInVideo = true; });
  let band = false;
  const peekBand = async () => { const w = await p.__abxPopup; for (let i = 0; i < 200 && w && !w.isClosed() && !band; i++) { band = await w.evaluate(() => !!document.querySelector('.chat-rail.is-band')).catch(() => false); await new Promise((res) => setTimeout(res, 150)); } };
  t0 = await startExport(p, { kind: 'video', format: '9x16', speed: 4, skip: false });
  const pb = peekBand();
  r = await finishExport(p, out, t0, { timeoutMs: 600000 });
  await pb;
  assert.equal(r.info?.status, 'done', JSON.stringify(r.info));
  fs.renameSync(r.file, path.join(out, 'with-chat-9x16.mp4'));
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '12', '-i', path.join(out, 'with-chat-9x16.mp4'), '-frames:v', '1', path.join(out, 'with-chat-9x16-12s.png')]);
  assert.ok(band, 'the 9:16 export draws the conversation as a band');
  ok('9:16 video: the conversation as a band under the page');

  assert.deepEqual(remote, [], 'no request left the machine');
  ok('zero network from the conversation: ' + requests + ' requests, none remote apart from ' + replayImages + ' replay-frame page images (see above)');
  assert.deepEqual(errors, []);
  console.log('conversation-studio: ok (' + passed + ' checks) -> ' + out);
} finally {
  await ctx.close();
  server.close();
}
