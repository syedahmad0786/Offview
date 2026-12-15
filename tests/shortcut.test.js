// F6: the start/stop key comes from chrome.commands; when Chrome left it unassigned, nothing advertises a dead key.
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('unassigned command: recordShortcut is empty and the sentence form drops the key', async () => {
  globalThis.chrome = { commands: { getAll: async () => [{ name: 'toggle-recording', shortcut: '' }] } };
  const m = await import('../extension/ui/shortcut.js?unassigned');
  assert.equal(await m.recordShortcut(), '');
  assert.equal(m.shortcutText('', 'Alt+Shift+R'), '');
});

test('assigned command: keys are read from Chrome, not hard-coded', async () => {
  globalThis.chrome = { commands: { getAll: async () => [{ name: 'toggle-recording', shortcut: 'Ctrl+Shift+Y' }] } };
  const m = await import('../extension/ui/shortcut.js?assigned');
  assert.equal(await m.recordShortcut(), 'Ctrl+Shift+Y');
  assert.deepEqual(m.shortcutKeys('Ctrl+Shift+Y'), ['Ctrl', 'Shift', 'Y']);
  assert.equal(m.shortcutText('Ctrl+Shift+Y'), 'Ctrl+Shift+Y');
});

test('outside the extension (mock pages) the default text stays', async () => {
  delete globalThis.chrome;
  const m = await import('../extension/ui/shortcut.js?none');
  assert.equal(await m.recordShortcut(), null);
  assert.equal(m.shortcutText(null, 'Alt+Shift+R'), 'Alt+Shift+R');
});
