import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanIndex, cleanFileName } from '../extension/core/clean-export.js';
import { readCleanFolder, sharedPlayback } from '../extension/core/clean-playback.js';

function folder(recording, count, start = 0, edit = () => {}) {
  const files = Array.from({ length: count }, (_, i) => ({
    kind: 'page', tabId: i, lane: i + 1, file: cleanFileName(i, { kind: 'page' }),
    from: start + i * 10, to: start + i * 10 + 5020, frames: 75,
  }));
  const data = JSON.parse(cleanIndex({ recording, fps: 15, width: 1920, height: 1080, files, startedAt: start, pageBlur: 'on' }));
  const items = files.map(({ file }) => ({ name: file, webkitRelativePath: `root/${file}`, size: 10 }));
  edit(data, items);
  return readCleanFolder([...items, { name: 'index.json', webkitRelativePath: 'root/index.json', text: () => JSON.stringify(data) }]);
}

test('Clean replay aligns different recording clocks and clips the overlap to encoded duration', async () => {
  const a = await folder('a', 6, 100, d => d.lanes.push({ kind: 'window' }));
  for (let n = 15; n <= 20; n++) {
    const { pages, duration } = sharedPlayback(a, await folder('b', n - 6, 1100));
    assert.equal(pages.length, n);
    assert.equal(pages[0].offset, 1000 + (n - 7) * 10);
    assert.equal(pages.at(-1).offset, 0);
    assert.equal(duration, 5000 - pages[0].offset);
    assert.equal(pages[6].label, 'B1');
  }
});

test('Clean replay rejects invalid pairs before opening media', async () => {
  const a = await folder('a', 8);
  assert.throws(() => sharedPlayback(a, a), /different/);
  for (const n of [6, 13]) {
    const b = await folder('b', n);
    assert.throws(() => sharedPlayback(a, b), /15–20/);
  }
  const late = await folder('late', 9, 8000);
  assert.throws(() => sharedPlayback(a, late), /overlap/);
});

test('Clean replay fails closed on missing, duplicate, nested or malformed pages and blur off', async () => {
  for (const edit of [
    d => d.pageBlur = 'off', d => d.version++, d => d.lanes[0].start = 'bad', d => d.lanes[0].frames++,
    d => d.lanes[1].tabId = 0, d => d.lanes[1].file = d.lanes[0].file, d => d.lanes[0].file = '../outside.mp4',
    (_, files) => files.pop(), (_, files) => files.push(files[0]), (_, files) => files[0].webkitRelativePath = 'a/b/c',
  ]) await assert.rejects(folder('a', 8, 0, edit), /Clean/);
});
