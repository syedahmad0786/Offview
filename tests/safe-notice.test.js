import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeNotice, noticeText, shortName, recordingMarks, keptUntilText, HEADLINES, NAME_MAX } from '../extension/core/safe-notice.js';

// Fixed clock and zone so the sentences are exact: 11 Dec 2026, 15:00 in Karachi (UTC+5).
const NOW = Date.UTC(2026, 11, 11, 10, 0, 0);
const opts = { now: NOW, locale: 'en-GB', timeZone: 'Asia/Karachi' };
const at = (d, h, m, s = 0) => Date.UTC(2026, 11, d, h - 5, m, s);
const rec = (id, name, extra = {}) => ({ id, name, startedAt: at(11, 9, 0), endedAt: at(11, 9, 30), interrupted: false, keptUntil: null, damaged: false, wasLive: false, ...extra });
const report = (reason, { recovered = [], lost = [], damaged = [] } = {}) => ({ at: NOW, reason, recovered, lost, damaged });
const text = (r, o = {}) => noticeText(safeNotice(r, { ...opts, ...o }));

test('nothing to tell: no report, or a first run with nothing recovered or lost', () => {
  assert.equal(safeNotice(null, opts), null);
  assert.equal(safeNotice(report('first_run'), opts), null);
  assert.equal(safeNotice(report('store_recreated'), opts), null);
  assert.equal(noticeText(null), '');
});

test('one finished and one interrupted recording, after the store was rebuilt', () => {
  const r = report('store_recreated', { recovered: [rec('a', 'Checkout flow'), rec('b', 'Research run', { interrupted: true, wasLive: true, keptUntil: at(11, 10, 41, 7) })] });
  assert.equal(text(r),
    'The browser closed without warning and its recording store had to be rebuilt. ' +
    "2 recordings were restored: 'Checkout flow' and 'Research run'. " +
    "'Research run' was still recording: it was kept up to 10:41:07, the last moments may be missing.");
  const n = safeNotice(r, opts);
  assert.deepEqual(n.ids.sort(), ['a', 'b']);
  assert.deepEqual(n.sentences[1].filter((p) => typeof p === 'object'), [{ name: 'Checkout flow', id: 'a' }, { name: 'Research run', id: 'b' }]);
  assert.equal(JSON.stringify(n.sentences.map((s) => s.filter((p) => typeof p === 'string'))).includes('"a"'), false, 'ids appear only as link targets');
});

test('singular and plural', () => {
  assert.equal(text(report('store_recreated', { recovered: [rec('a', 'One')] })),
    HEADLINES.store_recreated + " 1 recording was restored: 'One'.");
  const many = Array.from({ length: 7 }, (_, i) => rec('r' + i, 'Run ' + (i + 1)));
  assert.equal(text(report('store_recreated', { recovered: many })),
    HEADLINES.store_recreated + " 7 recordings were restored: 'Run 1', 'Run 2', 'Run 3' and 4 others.");
  assert.equal(text(report('store_recreated', { recovered: many.slice(0, 4) })),
    HEADLINES.store_recreated + " 4 recordings were restored: 'Run 1', 'Run 2', 'Run 3' and 1 other.");
  assert.equal(text(report('store_recreated', { lost: [{ name: 'Old test', startedAt: at(3, 12, 0), endedAt: at(3, 12, 5), live: false }] })),
    HEADLINES.store_recreated + " 1 recording could not be restored: 'Old test', 3 Dec.");
  assert.equal(text(report('store_recreated', { lost: [
    { name: 'Old test', startedAt: at(3, 12, 0), live: false }, { name: '', startedAt: at(4, 12, 0), live: false },
    { name: 'Draft', startedAt: Date.UTC(2025, 5, 1), live: false }, { name: 'Fourth', startedAt: at(5, 1, 0), live: false }] })),
    HEADLINES.store_recreated + " 4 recordings could not be restored: 'Old test', 3 Dec; an untitled recording from 4 Dec; 'Draft', 1 Jun 2025; and 1 other.");
});

test('every reason has its own first sentence, and an unknown reason reads as a rebuilt store', () => {
  const r = (reason) => report(reason, { recovered: [rec('a', 'A')] });
  assert.ok(text(r('settings_lost')).startsWith('Offview\u2019s saved state in this browser was cleared, so it checked every recording again. 1 recording was restored'));
  assert.ok(text(r('first_run')).startsWith('Offview started with empty storage and found copies of earlier recordings. 1 recording was restored'));
  assert.ok(text(r('backup')).startsWith('Recordings were brought back from the backup folder. 1 recording was restored'));
  assert.ok(text(r('store_recreated')).startsWith(HEADLINES.store_recreated));
  assert.ok(text(r('something_new')).startsWith(HEADLINES.store_recreated));
  // damage found while reading a recording: no "what happened" sentence, just the damage
  assert.equal(text(report('damaged', { damaged: [{ id: 'x', name: 'X', startedAt: at(10, 9, 0), chunks: 2, all: false }] })),
    "Part of 'X' can no longer be read from disk. The rest still plays.");
  assert.equal(text(report('damaged', { damaged: [{ id: 'x', name: 'X', startedAt: at(10, 9, 0), chunks: 9, all: true }] })),
    "Nothing in 'X' can be read from disk any more. You can still open it to see its details, or delete it.");
});

test('a first run that recovered something shows; one that only lost a live recording shows too', () => {
  assert.notEqual(safeNotice(report('first_run', { recovered: [rec('a', 'A')] }), opts), null);
  assert.equal(text(report('store_recreated', { lost: [{ name: '', startedAt: 0, endedAt: null, live: true }] })),
    HEADLINES.store_recreated + ' 1 recording could not be restored: the recording that was in progress.');
  assert.equal(text(report('store_recreated', { lost: [{ name: 'Live one', startedAt: at(11, 8, 0), live: true }] })),
    HEADLINES.store_recreated + " 1 recording could not be restored: 'Live one', 11 Dec (it was still recording).");
});

test('restore failures without a name are counted, never shown by their folder', () => {
  const r = report('store_recreated', { recovered: [rec('a', 'A')], damaged: [{ dir: 'r-0a1b2c3d' }, { dir: 'r-ffeeddcc' }] });
  const t = text(r);
  assert.ok(t.endsWith('2 more recordings were found but could not be read from disk, so they were not restored.'), t);
  assert.equal(t.includes('r-0a1b'), false);
});

test('a recovered recording that came back damaged is told once', () => {
  const r = report('store_recreated', { recovered: [rec('a', 'Half', { damaged: true })], damaged: [{ id: 'a', name: 'Half', startedAt: 1, chunks: 1, all: false }] });
  assert.equal(text(r).match(/can no longer be read/g).length, 1);
});

test('long names are shortened, untitled ones still link', () => {
  const long = 'A very long recording name that keeps going well past the limit';
  assert.equal(shortName(long).length, NAME_MAX);
  assert.ok(shortName(long).endsWith('\u2026'));
  assert.equal(shortName('  spaced \n  out  '), 'spaced out');
  const n = safeNotice(report('store_recreated', { recovered: [rec('a', long), rec('b', '', { interrupted: true, keptUntil: at(11, 9, 5) })] }), opts);
  assert.ok(noticeText(n).includes("'" + shortName(long) + "'"));
  assert.ok(noticeText(n).includes('An untitled recording was still recording: it was kept up to 09:05:00'));
  assert.deepEqual(n.sentences[2][0], { name: 'An untitled recording', id: 'b' });
  // the display name and redaction come from the caller
  const named = safeNotice(report('store_recreated', { recovered: [rec('a', 'me@example.com run')] }), { ...opts, clean: (s) => s.replace(/\S+@\S+/, '[email]'), nameOf: (it) => it.name + ' (shown)' });
  assert.ok(noticeText(named).includes("'[email] run (shown)'"));
});

test('dates and times are local, with a date when the moment was not today', () => {
  const r = (t) => text(report('store_recreated', { recovered: [rec('b', 'R', { interrupted: true, keptUntil: t })] }));
  assert.ok(r(at(11, 10, 41, 7)).includes('kept up to 10:41:07,'));
  assert.ok(r(at(9, 23, 59, 1)).includes('kept up to 9 Dec, 23:59:01,'));
  assert.ok(text(report('store_recreated', { recovered: [rec('b', 'R', { interrupted: true, keptUntil: at(11, 10, 41, 7) })] }), { timeZone: 'UTC' }).includes('kept up to 05:41:07'));
  assert.ok(text(report('store_recreated', { recovered: [rec('b', 'R', { interrupted: true, keptUntil: at(11, 22, 41, 7) })] }), { locale: 'en-US' }).includes('kept up to 10:41:07 PM'));
  assert.equal(keptUntilText(at(11, 10, 41, 7), opts), 'Kept up to 10:41:07');
});

test('more than three interrupted or damaged recordings are summed up', () => {
  const live = Array.from({ length: 5 }, (_, i) => rec('l' + i, 'Live ' + i, { interrupted: true, keptUntil: at(11, 9, i) }));
  assert.ok(text(report('store_recreated', { recovered: live })).endsWith('2 other recordings were still recording and end at the last moment that was saved.'));
  const dmg = Array.from({ length: 4 }, (_, i) => ({ id: 'd' + i, name: 'D' + i, startedAt: 1, chunks: 1, all: false }));
  assert.ok(text(report('damaged', { damaged: dmg })).endsWith('1 other recording can no longer be read from disk in full.'));
});

test('the Studio replay tells only what concerns the open recording', () => {
  const r = report('store_recreated', {
    recovered: [rec('a', 'A'), rec('b', 'B', { interrupted: true, keptUntil: at(11, 10, 41, 7) })],
    lost: [{ name: 'Old', startedAt: 1, live: false }], damaged: [{ id: 'c', name: 'C', startedAt: 1, chunks: 1, all: true }],
  });
  assert.equal(text(r, { only: 'b' }), 'This recording was still running when the browser or the computer stopped without warning. It was kept up to 10:41:07; the last moments may be missing.');
  assert.equal(text(r, { only: 'a' }), 'This recording was restored after the browser closed without warning.');
  assert.equal(text(r, { only: 'c' }), 'Nothing in this recording can be read from disk any more. Its details are still here, and you can delete it.');
  assert.equal(safeNotice(r, { ...opts, only: 'zzz' }), null);
});

test('marks for a recording row', () => {
  assert.deepEqual(recordingMarks({ id: 'x' }), []);
  assert.deepEqual(recordingMarks({ stopReason: 'interrupted', interrupted: { at: NOW, keptUntil: at(11, 10, 41, 7) } }, opts),
    [{ kind: 'interrupted', label: 'Interrupted', detail: 'Kept up to 10:41:07' }]);
  assert.deepEqual(recordingMarks({ damaged: { at: 1, chunks: 3, all: true } }, opts).map((m) => [m.label, m.detail]), [['Damaged', 'Nothing can be played']]);
  assert.equal(recordingMarks({ damaged: { at: 1, chunks: 3, all: false } }, opts)[0].detail, 'Part of this recording can no longer be read from disk. The rest still plays.');
});
