// Studio's keyboard model, undo stack and command-menu filter (regression, plan slice A).
import test from 'node:test';
import assert from 'node:assert/strict';
import { keyAction, modKeys, isMacPlatform } from '../extension/core/viewer-keys.js';
import { createUndoStack } from '../extension/ui/undo.js';
import { filterCommands, scoreCommand } from '../extension/ui/command-menu.js';

const ev = (key, o = {}) => ({ key, code: o.code || '', shiftKey: !!o.shift, ctrlKey: !!o.ctrl, metaKey: !!o.meta, altKey: !!o.alt });

test('J, K and L work in both cases; K plays and pauses as in every editor', () => {
  for (const [k, a] of [['j', 'slower'], ['J', 'slower'], ['k', 'play'], ['K', 'play'], ['l', 'faster'], ['L', 'faster']]) {
    assert.equal(keyAction(ev(k, { shift: k === k.toUpperCase() })), a, k);
  }
  assert.equal(keyAction(ev(' ', { code: 'Space' })), 'play');
});

test('every letter shortcut is case-insensitive', () => {
  for (const [k, a] of Object.entries({ d: 'director', g: 'grid', i: 'in', o: 'out', f: 'fit', t: 'lanes', b: 'blur', x: 'blurPick', e: 'export', c: 'copySop' })) {
    assert.equal(keyAction(ev(k)), a);
    assert.equal(keyAction(ev(k.toUpperCase(), { shift: true })), a);
  }
});

test('step keys, pins, arrows and the pane key are kept', () => {
  assert.equal(keyAction(ev(',')), 'prevStep');
  assert.equal(keyAction(ev('.')), 'nextStep');
  assert.equal(keyAction(ev('3')), 'pin:3');
  assert.equal(keyAction(ev('0')), 'unpin');
  assert.equal(keyAction(ev('ArrowLeft')), 'back5');
  assert.equal(keyAction(ev('ArrowRight', { shift: true })), 'forward1');
  assert.equal(keyAction(ev('\\')), 'chat');
  assert.equal(keyAction(ev(']')), 'panes');
  assert.equal(keyAction(ev('?', { shift: true })), 'help');
  assert.equal(keyAction(ev('/')), 'search');
  assert.equal(keyAction(ev('q')), null);
});

test('Cmd+K / Ctrl+K open the menu; Cmd/Ctrl+Z undo; Shift adds redo; Ctrl+Y redoes off the Mac', () => {
  assert.equal(keyAction(ev('k', { meta: true }), { mac: true }), 'commands');
  assert.equal(keyAction(ev('k', { ctrl: true }), { mac: false }), 'commands');
  assert.equal(keyAction(ev('k', { ctrl: true }), { mac: true }), null, 'Ctrl+K on a Mac is the text-field kill line');
  assert.equal(keyAction(ev('z', { meta: true }), { mac: true }), 'undo');
  assert.equal(keyAction(ev('Z', { meta: true, shift: true }), { mac: true }), 'redo');
  assert.equal(keyAction(ev('z', { ctrl: true })), 'undo');
  assert.equal(keyAction(ev('y', { ctrl: true })), 'redo');
  assert.equal(keyAction(ev('y', { meta: true }), { mac: true }), null);
});

test('a letter with Ctrl, Cmd or Alt is left to the browser', () => {
  for (const k of ['c', 'f', 'd', 'e', 'b', 'l']) {
    assert.equal(keyAction(ev(k, { ctrl: true })), null, 'Ctrl+' + k);
    assert.equal(keyAction(ev(k, { meta: true }), { mac: true }), null, 'Cmd+' + k);
    assert.equal(keyAction(ev(k, { alt: true })), null, 'Alt+' + k);
  }
});

test('modKeys and platform detection', () => {
  assert.deepEqual(modKeys('K', { mac: true }), ['\u2318', 'K']);
  assert.deepEqual(modKeys('Z', { mac: false, shift: true }), ['Ctrl', 'Shift', 'Z']);
  assert.equal(isMacPlatform({ platform: 'MacIntel' }), true);
  assert.equal(isMacPlatform({ userAgentData: { platform: 'Windows' }, platform: 'Win32' }), false);
});

test('undo stack: undo, redo, a new edit clears redo, dead entries are skipped, drop removes', async () => {
  const s = createUndoStack({ limit: 3 });
  const log = [];
  const entry = (n) => ({ label: n, undo: () => log.push('-' + n), redo: () => log.push('+' + n) });
  const a = s.push(entry('a')), b = s.push(entry('b'));
  assert.equal(s.peekUndo(), b);
  assert.equal((await s.undo()).label, 'b');
  assert.equal(s.peekRedo(), b);
  assert.equal((await s.redo()).label, 'b');
  await s.undo();
  s.push(entry('c'));
  assert.equal(s.peekRedo(), null, 'a new edit clears redo');
  let alive = true;
  const d = s.push({ label: 'd', alive: () => alive, undo: () => log.push('-d') });
  alive = false;
  assert.equal(s.peekUndo().label, 'c', 'an entry that is no longer alive is skipped');
  assert.equal(s.has(d), false, 'and pruned');
  s.drop(a);
  assert.equal(s.has(a), false);
  await s.undo(); await s.undo();
  assert.equal(await s.undo(), null);
  assert.deepEqual(log, ['-b', '+b', '-b', '-c']);
  for (const n of ['1', '2', '3', '4']) s.push(entry(n));
  assert.equal(s.size, 3, 'the stack keeps its limit');
});

test('command filter: label prefix, word prefixes, initials, extra words; no match is empty', () => {
  const cmds = [
    { label: 'Keyboard shortcuts', group: 'Go to', words: ['help', 'keys'] },
    { label: 'Blur options', group: 'Privacy' },
    { label: 'Blur an element', group: 'Privacy', words: ['mask'] },
    { label: 'Recording sources', group: 'Recording', words: ['gaps'] },
  ];
  assert.deepEqual(filterCommands(cmds, '').map((c) => c.label), cmds.map((c) => c.label));
  assert.equal(filterCommands(cmds, 'blur')[0].label, 'Blur options');
  assert.equal(filterCommands(cmds, 'bo')[0].label, 'Blur options');
  assert.equal(filterCommands(cmds, 'mask')[0].label, 'Blur an element');
  assert.equal(filterCommands(cmds, 'help')[0].label, 'Keyboard shortcuts');
  assert.equal(filterCommands(cmds, 'rec sou')[0].label, 'Recording sources');
  assert.deepEqual(filterCommands(cmds, 'zzz'), []);
  assert.equal(scoreCommand({ label: 'Café' }, 'cafe') > 0, true, 'accents are ignored');
});
