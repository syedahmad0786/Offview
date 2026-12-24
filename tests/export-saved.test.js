// From "saved" to the file with one click: a downloaded file can be shown in its folder, any saved file's path can be
// copied, and neither depends on the other. Showing is a best effort: the browser answers from memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canShow, copyPath, placeButtons, savedPath, savedTitle, showInFolder } from '../extension/ui/export-saved.js';

const browser = (items) => {
  const shown = [];
  return { shown, downloads: { show: id => shown.push(id), search: async ({ id }) => { if (!items) throw new Error('no answer'); return items.filter(i => i.id === id); } } };
};
const clip = () => { const got = []; return { got, writeText: async t => { got.push(t); } }; };
const download = { status: 'done', where: '/home/u/Downloads/offview-a.mp4', downloadId: 7, bytes: 9.9 * 1024 * 1024 };
const written = { status: 'done', where: 'C:\\Users\\u\\Offview exports\\videos\\s1\\a.mp4', bytes: 1000 };

test('a downloaded file can be shown in its folder; any file with a path can have it copied', () => {
  assert.equal(canShow(download, browser([])), true);
  assert.equal(canShow(written, browser([])), false, 'a file Offview\'s own program wrote is not a download');
  assert.equal(canShow(download, {}), false);
  assert.equal(canShow({ ...download, status: 'running' }, browser([])), false);
  assert.equal(savedPath(download), download.where);
  assert.equal(savedPath(written), written.where);
  assert.equal(savedPath({ status: 'done', where: 'a.mp4' }), '', 'a bare file name is no place to go to');
  assert.equal(savedPath({ status: 'failed', where: '/x/a.mp4' }), '');
});

test('Show in folder asks the browser and says nothing; it never reports a file as deleted', async () => {
  // the browser says the file exists, or that it does not: both are from its memory, so both are shown
  for (const exists of [true, false]) {
    const api = browser([{ id: 7, exists }]);
    assert.equal(await showInFolder(download, api), '');
    assert.deepEqual(api.shown, [7]);
  }
  // no answer at all: still a best effort
  const silent = browser(null);
  assert.equal(await showInFolder(download, silent), '');
  assert.deepEqual(silent.shown, [7]);
});

test('a download the browser no longer lists is not shown, and the line points to the path', async () => {
  const api = browser([]);
  assert.equal(await showInFolder(download, api), 'The browser no longer lists this download. Its path can still be copied.');
  assert.deepEqual(api.shown, []);
  assert.equal(await showInFolder({ status: 'done', where: 'a.mp4', downloadId: 7 }, browser([])), 'The browser no longer lists this download.');
  assert.equal(await showInFolder(written, api), '', 'nothing to show for a file that is not a download');
});

test('Copy path works by itself, whatever the browser knows about the download', async () => {
  for (const j of [download, written]) {
    const board = clip();
    assert.equal(await copyPath(j, board), true);
    assert.deepEqual(board.got, [j.where]);
  }
  assert.equal(await copyPath(written, { writeText: async () => { throw new Error('denied'); } }), false);
  assert.equal(await copyPath({ status: 'done', where: 'a.mp4' }, clip()), false);
});

test('a row offers both for a download and only the path for a file Offview wrote', () => {
  globalThis.chrome = browser([]);
  try {
    assert.match(placeButtons(download), /data-export-show>Show in folder<.*data-export-copy aria-label="Copy the file's path"/s);
    assert.ok(!placeButtons(written).includes('data-export-show') && placeButtons(written).includes('data-export-copy'));
    assert.equal(placeButtons({ status: 'done', where: 'a.mp4' }), '');
    assert.equal(placeButtons({ status: 'failed' }), '');
  } finally { delete globalThis.chrome; }
});

test('the card\'s first line says what was saved and how large it is', () => {
  assert.equal(savedTitle(download, false), 'Video saved · 9.9 MB');
  assert.equal(savedTitle({ ...download, partial: true }, false), 'Video partly saved: stopped before the end · 9.9 MB');
  assert.equal(savedTitle({ status: 'done' }, true), 'Clean lanes saved');
});
