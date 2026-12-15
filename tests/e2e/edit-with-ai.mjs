import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mediaBrowser, pageUrl, storyFixture } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';

if (process.platform === 'win32') {
  console.log('Skipped: this suite registers a native host only in a disposable Chromium profile.');
  process.exit(0);
}

const id = 'private-story', agent = 'Fixture editor';
const native = !process.env.NO_BRIDGE;
const b = await mediaBrowser({ name: 'edit-with-ai', agent, bridge: native, dumps: [storyFixture({ id, startedBy: { callerKey: 'owner-only', agent: 'Recorder', via: 'native' } })] });
try {
  const { ctx, settings } = b;
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: false, allowFrames: false, allowEdit: false } }));
  const bridge = () => settings.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state);
  await poll(async () => await bridge() === 'off', 'Agent control off');
  const studio = await ctx.page(pageUrl('viewer.html?session=' + id + '&edit='));
  const wait = (fn, name) => poll(() => studio.evaluate(fn), name, 20000);
  const click = async (sel) => {
    const point = await studio.evaluate((q) => {
      const el = document.querySelector(q);
      el.scrollIntoView({ block: 'nearest' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, sel);
    for (const type of ['mousePressed', 'mouseReleased']) await studio.cdp.send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 });
  };
  const shot = async (name) => {
    if (!process.env.SHOTS) return;
    await mkdir(process.env.SHOTS, { recursive: true });
    const { data } = await studio.cdp.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(process.env.SHOTS, name + '.png'), Buffer.from(data, 'base64'));
  };
  await wait(() => document.querySelector('#editsDialog')?.open && document.querySelector('#editsStatus').textContent, 'Edits');
  await studio.evaluate(() => document.fonts.ready.then(() => true));
  await shot('edits');
  assert.equal(await studio.evaluate(() => document.querySelector('#editAI')?.textContent.trim()), 'Edit with AI');
  await studio.cdp.send('Browser.grantPermissions', { origin: pageUrl('').replace(/\/$/, ''), permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  await click('#editAI');
  assert.equal(await studio.evaluate(() => document.querySelector('#aiSetup').open), false);
  await click('#aiSetup summary');
  const disconnected = async () => {
    await wait(() => document.querySelector('#aiSetupStatus')?.textContent.includes('isn’t connected'), 'setup without a bridge');
    assert.equal(await studio.evaluate(() => document.querySelector('#aiCommands').hidden && ![...document.querySelectorAll('#aiCommands code')].some(c => c.textContent)), true);
  };
  await disconnected();
  await shot('setup-disconnected');
  await click('#aiSetup summary');
  await click('#aiCancel');
  const copy = async () => {
    await click('#editAI');
    assert.equal(await studio.evaluate(() => document.activeElement.id), 'aiRequest');
    await click('#aiRequest');
    await studio.cdp.send('Input.insertText', { text: 'Shorter. Skip the supplier tab.' });
    assert.equal(await studio.evaluate(() => document.querySelector('#aiCopy').disabled), true);
    await click('#aiPermission');
    assert.equal(await studio.evaluate(() => document.querySelector('#aiCopy').disabled), false);
    await shot('consent');
    await click('#aiCopy');
    const outcome = await wait(() => document.querySelector('#aiStatus').textContent, 'copy result');
    assert.match(outcome, /Copied/);
    const prompt = await studio.evaluate(() => navigator.clipboard.readText());
    assert.ok(prompt.includes('Shorter. Skip the supplier tab.') && prompt.includes('offview_direct'));
    assert.ok(!/owner-only|private-story|shop\.example|Order the parts/.test(prompt));
    const editHandle = prompt.match(/edit~[a-f0-9]{64}/)?.[0];
    assert.ok(editHandle);
    if (native) await poll(async () => await bridge() === 'connected', 'bridge for just this edit');
    else await wait(() => document.querySelector('#aiBridge').innerText.includes('install.mjs'), 'setup guidance for the missing bridge');
    return editHandle;
  };
  const first = await copy();
  await click('#editAI');
  await click('#aiSetup summary');
  if (native) {
    await wait(() => !document.querySelector('#aiCommands').hidden, 'setup after connecting for one draft');
    await studio.evaluate(() => document.querySelector('#aiSetup').scrollIntoView({ block: 'center' }));
    await shot('setup-connected');
    for (const [name, key] of [['Codex', 'codex'], ['Claude Code', 'claude']]) {
      const expected = b.installer.split(/\r?\n/).find(l => l.startsWith(name + ':')).slice(name.length + 1).trim();
      const row = `[data-setup="${key}"]`;
      assert.equal(await studio.evaluate(sel => document.querySelector(sel + ' code').textContent, row), expected);
      await click(row + ' button');
      await poll(async () => await studio.evaluate(() => document.querySelector('#aiSetupStatus').textContent) === name + ' command copied. Copy a new prompt after setup.', name + ' setup copied');
      assert.equal(await studio.evaluate(() => navigator.clipboard.readText()), expected);
    }
    console.log('PASS both shown and copied MCP setup commands match the installer');
  } else await disconnected();
  await click('#aiCancel');
  await click('#editsDialog .dlg-head button');
  await studio.cdp.send('Page.reload');
  await wait(() => document.querySelector('#aiRevoke')?.getClientRects().length, 'revoke survives closing Edits');
  await click('#aiRevoke');
  await poll(async () => await bridge() === 'off', 'revoke closed the bridge');
  const editHandle = await copy();
  assert.ok(first !== editHandle);
  if (native) {
    assert.equal((await b.cli('storyboard', '--edit-handle', first)).error.code, 'forbidden');
    assert.equal((await b.cli('status')).error.code, 'disabled');
    assert.ok((await b.cli('direction-schema', '--edit-handle', editHandle)).schema);
  }
  assert.equal(await settings.evaluate(async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' })).enabled), false);
  console.log('PASS consent per copy, persistent revoke, general control off and ' + (native ? 'scoped CLI' : 'bridge setup guidance'));

  await click('#editsDirect');
  await wait(() => document.querySelector('[data-version="1"] #editsDetail .ve-clip'), 'existing selection');
  const page = native ? null : await ctx.page(pageUrl('agent.html'));
  if (page) {
    await poll(() => page.evaluate(() => !!window.offview), 'agent page');
    const rejected = await page.evaluate((editHandle) => window.offview.call('media.storyboard', { editHandle }), first);
    assert.equal(rejected.error.code, 'forbidden');
    await shot('disconnected');
  }
  const call = async (name, args) => {
    if (page) {
      const cmd = name === 'offview_storyboard' ? 'media.storyboard' : 'media.direct';
      const r = await page.evaluate(([cmd, args, agent]) => window.offview.call(cmd, args, agent), [cmd, { editHandle, ...args }, agent]);
      assert.ok(r.ok, r.error?.message);
      return { result: r.result, image: r.result.sheets?.[0]?.data && 'image' };
    }
    const [r] = await b.mcp([{ name, arguments: { editHandle, ...args } }], { env: { OFFVIEW_SESSION_KEY: 'unrelated' } });
    assert.ok(!r.isError, r.content[0].text.slice(0, 180));
    return { result: JSON.parse(r.content[0].text), image: r.content[1]?.type };
  };
  const { result: board, image } = await call('offview_storyboard', { sheets: 1 });
  assert.equal(board.redacted, true);
  assert.equal(image, 'image');
  const sequence = board.beats.filter((beat) => beat.lane === 1 && beat.inCut !== false).map((beat) => beat.id);
  assert.deepEqual(sequence, ['b1', 'b3']);
  const label = 'Keep only the order steps to make the walkthrough shorter';
  const { result } = await call('offview_direct', { render: false, label, direction: { offviewDirection: 1, sequence } });
  assert.equal(result.saved, true);
  assert.equal(result.jobId, undefined);
  await wait(() => document.querySelector('#editsList .ve-row')?.textContent.includes('Draft'), 'draft appears in open Edits');
  assert.ok((await studio.evaluate(() => document.querySelector('#editsList').textContent)).includes('saved by ' + agent));
  assert.ok((await studio.evaluate(() => document.querySelector('#editsList').textContent)).includes(label));
  if (page) await studio.activate();
  assert.equal(await studio.evaluate(() => document.querySelector('#editsDetail').closest('.ve-row').dataset.version), '1');
  assert.equal(await studio.evaluate(() => document.querySelectorAll('#editsList .ve-row').length), 2);
  await click('[data-version="2"] [data-act=show]');
  await wait(() => document.querySelectorAll('#editsDetail .ve-why').length === 2, 'two reasons');
  assert.equal(await studio.evaluate(() => document.querySelectorAll('#editsDetail .ve-clip').length), 2);
  await shot('draft');
  await poll(async () => await bridge() === 'off', 'save closed the edit-only bridge');
  assert.equal(ctx.downloadStarts.length, 0);
  console.log(`PASS ${native ? 'MCP' : 'agent page'} storyboard and protected picture, one saved draft with reasons, no automatic export`);
  await click('#editsDetail [data-act=export]');
  await poll(() => ctx.downloads.length === 1, 'person’s video download', 120000);
  assert.match(ctx.downloads[0].suggestedFilename, /edit-2\.mp4$/);
  console.log('PASS only the person’s click exported the draft');
} finally {
  await b.close();
}
