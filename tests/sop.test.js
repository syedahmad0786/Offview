import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildSession } from '../extension/core/session.js';
import { buildSopMarkdown, sopSteps } from '../extension/core/sop.js';
import { makeZip, crc32 } from '../extension/core/zip.js';

const sample = JSON.parse(fs.readFileSync(new URL('../samples/sample-session.json', import.meta.url)));

test('SOP lists interaction steps grouped by site with continuous numbering', () => {
  const m = buildSession(sample);
  const md = buildSopMarkdown(m);
  assert.match(md, /^# Demo 3-tab agent run/m);
  assert.match(md, /^## trails\.test$/m);
  assert.match(md, /^## plan\.test$/m);
  assert.match(md, /Clicked field \*\*Route\*\*/);
  const nums = md.split('\n').filter((l) => /^\d+\. /.test(l)).map((l) => parseInt(l, 10));
  assert.deepEqual(nums, nums.map((_, i) => i + 1));
  assert.ok(!/Switched to this tab|Opened new tab/.test(md), 'minor steps are left out');
});

test('SOP never contains typed values from the sample', () => {
  const m = buildSession(sample);
  const md = buildSopMarkdown(m);
  assert.ok(!md.includes('Pine loop'));
  assert.ok(!md.includes('Stone gate'));
});

test('SOP applies placeholder redaction when blur is on', () => {
  const m = buildSession({ ...sample, steps: sample.steps.concat([{ tabId: 103, ts: sample.session.startedAt + 74000, kind: 'click', label: 'Clicked "jane@example.com"' }]) });
  const detect = { placeholderText: (t) => t.replace(/[\w.]+@[\w.]+/g, '[email]') };
  const md = buildSopMarkdown(m, { blur: true, detect });
  assert.ok(md.includes('Clicked **\\[email\\]**') || md.includes('Clicked **[email]**'));
  assert.ok(!md.includes('jane@example.com'));
});

test('SOP respects a range and embeds images', () => {
  const m = buildSession(sample);
  const range = { from: m.start + 30000, to: m.start + 40000 };
  const steps = sopSteps(m, range);
  assert.ok(steps.length > 0 && steps.every((x) => x.s.ts >= range.from && x.s.ts <= range.to));
  const images = new Map(steps.map((x, k) => [x.i, `images/step-${String(k + 1).padStart(2, '0')}.png`]));
  const md = buildSopMarkdown(m, { range, images });
  assert.match(md, /!\[Step 1: .+\]\(images\/step-01\.png\)/);
});

test('zip writer produces an archive unzip can read', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
  const zip = makeZip([{ name: 'sop.md', data: '# Hello\n' }, { name: 'images/step-01.png', data: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) }]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abxzip-'));
  const f = path.join(dir, 'a.zip');
  fs.writeFileSync(f, zip);
  let listing = '';
  try { listing = execFileSync('unzip', ['-l', f], { encoding: 'utf8' }); } catch (e) {
    listing = execFileSync('python3', ['-c', 'import zipfile,sys;print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))', f], { encoding: 'utf8' });
  }
  assert.match(listing, /sop\.md/);
  assert.match(listing, /images\/step-01\.png/);
});

test('SOP: an agent note is a section of its own, redacted, never a numbered step', () => {
  const start = sample.session.startedAt;
  const withNotes = { ...sample, steps: sample.steps.concat([
    // a note for the recording as a whole (tab 0) and one naming a tab that has nothing to replay
    { tabId: 0, ts: start + 10, kind: 'note', verb: 'Note', target: 'Task', label: 'Task', text: 'Fill the form for sara.ahmed@northwind.io.\n# stays text\n- stays text\n1. stays text\n<b>stays text</b>', url: '', title: '' },
    { tabId: 987654, ts: sample.session.endedAt - 10, kind: 'note', verb: 'Note', target: 'Result', label: 'Result', text: 'Submitted. Nothing left to do.', url: '', title: '' },
  ]) };
  const m = buildSession(withNotes);
  assert.equal(m.steps.filter((s) => s.kind === 'note').length, 2, 'notes survive into the model on a real tab');
  assert.ok(m.steps.filter((s) => s.kind === 'note').every((s) => m.tabs.some((t) => t.tabId === s.tabId)));
  const plain = buildSopMarkdown(buildSession(sample));
  const md = buildSopMarkdown(m, { blur: true, detect: { placeholderText: (t) => t.replace(/\S+@\S+\.\w+/g, '[email]') }, opts: {} });
  assert.match(md, /^### Task\n\nFill the form for \\\[email\\\]\.?\n\\# stays text\n\\- stays text\n\\1\. stays text\n\\<b\\>stays text\\<\/b\\>\n$/m);
  assert.match(md, /^### Result\n\nSubmitted\. Nothing left to do\.$/m);
  assert.ok(!md.includes('northwind'));
  assert.ok(!/^\d+\. Note/m.test(md));
  const count = (text) => text.split('\n').filter((l) => /^\d+\. /.test(l)).length;
  assert.equal(count(md), count(plain), 'the numbered steps are the same with and without notes');
  assert.match(md, new RegExp('· ' + count(plain) + ' steps ·'));
});

test('SOP: a mark for the recording as a whole is not filed under a site of its own', () => {
  const base = buildSession(sample);
  // a moment in the middle of another site's steps, while the first tab is still open
  const later = base.steps.filter((s) => s.tabId !== base.tabs[0].tabId && ['click', 'type', 'nav'].includes(s.kind));
  assert.ok(later.length > 1, 'the sample has steps on a second tab');
  const ts = later[0].ts + 1;
  const withMark = { ...sample, steps: sample.steps.concat([{ tabId: 0, ts, kind: 'marker', verb: 'Marker', target: 'agent: starting', label: 'agent: starting', url: '', title: '' }]) };
  const m = buildSession(withMark);
  const mark = m.steps.find((s) => s.kind === 'marker');
  assert.equal(mark.whole, true);
  const headings = (md) => md.split('\n').filter((l) => l.startsWith('## '));
  const md = buildSopMarkdown(m);
  assert.match(md, /^\d+\. Marker \*\*agent: starting\*\*$/m);
  assert.deepEqual(headings(md), headings(buildSopMarkdown(base)), 'the mark opened no site heading of its own');
  // the same mark stored on a tab does open that tab's section
  const onTab = buildSession({ ...sample, steps: sample.steps.concat([{ tabId: base.tabs[0].tabId, ts, kind: 'marker', verb: 'Marker', target: 'agent: starting', label: 'agent: starting', url: '', title: '' }]) });
  assert.ok(headings(buildSopMarkdown(onTab)).length > headings(md).length);
});

test('SOP: a run of scroll steps on one tab is one line; other steps and other tabs break the run', () => {
  const base = buildSession(sample);
  const [a, b] = base.tabs.map((t) => t.tabId);
  const at = base.steps.filter((s) => s.tabId === a && ['click', 'type', 'nav'].includes(s.kind))[0].ts;
  const scroll = (tabId, ts) => ({ tabId, ts, kind: 'scroll', verb: 'Scrolled', target: 'the page', context: '', label: 'Scrolled the page', url: '', title: '' });
  const click = (tabId, ts) => ({ tabId, ts, kind: 'click', verb: 'Clicked', target: 'Next', context: '', label: 'Clicked Next', url: '', title: '' });
  const extra = [scroll(a, at + 1), scroll(a, at + 2), scroll(a, at + 3), click(a, at + 4), scroll(a, at + 5), scroll(a, at + 6), scroll(b, at + 7), scroll(b, at + 8)];
  // only these steps, so nothing else from the sample falls between them
  const m = buildSession({ ...sample, steps: sample.steps.filter((s) => s.ts <= at).concat(extra) });
  const listed = sopSteps(m).filter((x) => x.s.ts > at).map((x) => [x.s.kind, x.s.tabId]);
  assert.deepEqual(listed, [['scroll', a], ['click', a], ['scroll', a], ['scroll', b]]);
  const md = buildSopMarkdown(m);
  assert.equal(md.split('\n').filter((l) => /^\d+\. Scrolled \*\*the page\*\*$/.test(l)).length, 3);
  const nums = md.split('\n').filter((l) => /^\d+\. /.test(l)).map((l) => parseInt(l, 10));
  assert.deepEqual(nums, nums.map((_, i) => i + 1), 'numbering stays continuous');
  assert.equal(m.steps.filter((s) => s.kind === 'scroll').length, 7, 'every scroll step stays in the recording');
});

test('SOP: a folder of the person is in no step, note or title', () => {
  const where = '/home/jordan-examplesson/project/report.md', at = sample.steps.find((s) => s.kind === 'click');
  const m = buildSession({ ...sample, session: { ...sample.session, name: 'Work in ' + where }, steps: sample.steps.concat([
    { ...at, ts: at.ts + 1, verb: 'Clicked', target: where, label: 'Clicked "' + where + '"' },
    { tabId: 0, ts: at.ts + 2, kind: 'note', verb: 'Note', target: 'Saved to ' + where, label: 'Saved to ' + where, text: 'A copy is in ' + where, url: '', title: '' },
  ]) });
  const md = buildSopMarkdown(m);
  assert.ok(!md.includes('jordan-examplesson'), md);
  assert.match(md, /Clicked \*\*\\\[local file\\\]\*\*/);
  assert.match(md, /^### Saved to \\\[local file\\\]\n\nA copy is in \\\[local file\\\]$/m);
});
