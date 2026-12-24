import assert from 'node:assert/strict';
import test from 'node:test';
import { createRig, waitFor } from './crash-safe-lib.mjs';
import { holdTabs } from './held-tabs.mjs';

// Files hold no key, so a restored keyed record keeps only keyed and the key's tag. The original key proves
// itself against the tag; every other caller (another key, or no key under the same agent name) is refused.
async function keyedRecovery({ stop }) {
  const rig = await createRig();
  try {
    const url = file => new URL('/' + file, rig.worker.url()).href;
    const call = async (cmd, args = {}) => {
      const page = await rig.browser.newPage();
      try {
        const query = new URLSearchParams({ cmd, agent: 'fixture', sessionKey: 'fixture-owner', ...args });
        for (const [k, v] of Object.entries(args)) if (v === null) query.delete(k);
        await page.goto(url('agent.html?' + query));
        await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
        return await page.locator('#result').evaluate(el => JSON.parse(el.textContent));
      } finally { await page.close(); }
    };
    await rig.control.goto(url('settings.html#agent'));
    await rig.control.click('label[for="agent-on"]');
    await waitFor(async () => (await rig.send({ cmd: 'agent.consent' })).enabled, 'agent consent');
    const source = await rig.browser.newPage();
    await source.goto(rig.base + '/owner');
    const tabId = await rig.control.evaluate(async address => (await chrome.tabs.query({ url: address }))[0].id, source.url());
    const start = await call('start');
    assert.equal(start.ok, true);
    await holdTabs(rig.worker, 'fixture-owner', tabId);
    const id = start.result.sessionId;
    await waitFor(async () => (await rig.data(id)).rows.chunks2.length, 'first snapshot');
    if (stop) {
      assert.equal((await call('stop', { id })).ok, true);
      await waitFor(async () => (await rig.catalog(id))?.file, 'sealed recording', 60000);
    } else {
      await new Promise(resolve => setTimeout(resolve, 2500)); // one journal flush
    }
    assert.equal((await call('recording.get', { id })).ok, true, 'original owner before recovery');
    await rig.hardKill();
    await rig.dropIndexedDB();
    await rig.boot();
    await waitFor(async () => (await rig.local('abxSafeReport'))?.recovered.some(row => row.id === id), 'recovery', 30000);
    const nobody = await call('recording.get', { id, sessionKey: null });
    assert.equal(nobody.error?.code, 'not_found', 'no key, same agent name: refused after recovery');
    const other = await call('recording.get', { id, sessionKey: 'someone-else' });
    assert.equal(other.error?.code, 'not_found', 'another key: refused after recovery');
    const listed = await call('recordings.list', { sessionKey: null });
    assert.equal(JSON.stringify(listed.result || {}).includes(id), false, 'not listed to the same agent name without a key');
    const after = await call('recording.get', { id });
    assert.equal(after.ok, true, `original owner after recovery: ${after.error?.code}`);
    const byLatest = await call('recordings.list', {});
    assert.equal(JSON.stringify(byLatest.result || {}).includes(id), true, 'listed to the original key');
  } finally { await rig.close(); }
}

test('the recording owner can still read their finished recording after store recovery', () => keyedRecovery({ stop: true }));
test('the recording owner, and nobody else, reads a recording that was live at the crash after recovery', () => keyedRecovery({ stop: false }));

test('upgrading a shared local store locks it in place and preserves the running owner', async () => {
  const rig = await createRig();
  try {
    const page = async () => {
      const source = await rig.browser.newPage();
      await source.goto(rig.base + '/still');
      return rig.control.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, source.url());
    };
    const readable = tabId => rig.control.evaluate(async tabId => {
      const [probe] = await chrome.scripting.executeScript({ target: { tabId }, func: async () => {
        try { return !!(await chrome.storage.local.get('abxKeySecret')).abxKeySecret; } catch { return false; }
      } });
      return probe.result;
    }, tabId);
    const task = async query => {
      const tab = await rig.browser.newPage();
      try {
        await tab.goto(new URL('/agent.html?agent=fixture&sessionKey=upgrade-owner&' + query, rig.worker.url()).href);
        await tab.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
        return await tab.locator('#result').evaluate(el => JSON.parse(el.textContent));
      } finally { await tab.close(); }
    };
    await rig.send({ cmd: 'agent.consent', set: { enabled: true } });
    const tabId = await page();
    const start = await task('cmd=start');
    assert.equal(start.ok, true);
    await holdTabs(rig.worker, 'upgrade-owner', tabId);
    const id = start.result.sessionId;
    await waitFor(async () => (await rig.data(id)).rows.chunks2.length, 'first snapshot');
    const saved = await rig.control.evaluate(async () => {
      const local = chrome.storage.local;
      await local.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' });
      await local.set({
        abxBackup: { enabled: false }, abxBackupOwed: { removes: { fixture: true } }, abxBackupState: { at: 123 },
        abxTelemetry: { enabled: false, changedAt: 100, changedFrom: 'cli' }, abxTelemetrySent: [{ at: 90, body: '{}' }],
      });
      return local.get(['abxKeySecret', 'abxSettings', 'abxBackup', 'abxBackupOwed', 'abxBackupState', 'abxTelemetry', 'abxTelemetrySent']);
    });
    assert.equal(await readable(tabId), true);
    await rig.restart();
    assert.equal(await readable(await page()), false);
    assert.equal(await rig.control.evaluate(async saved => {
      const current = await chrome.storage.local.get(Object.keys(saved));
      return Object.keys(saved).every(k => JSON.stringify(saved[k]) === JSON.stringify(current[k]));
    }, saved), true, 'existing values are unchanged');
    const status = await task('cmd=status');
    assert.equal(status.result?.recording, true);
    assert.equal(status.result.sessionId, id);
    assert.ok((await rig.data(id)).rows.chunks2.length);
  } finally { await rig.close(); }
});
