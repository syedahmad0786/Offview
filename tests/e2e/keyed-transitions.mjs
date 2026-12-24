import assert from 'node:assert/strict';
import { createRig, waitFor } from './crash-safe-lib.mjs';
import { holdTabs } from './held-tabs.mjs';

const rig = await createRig();
const { browser, base, worker, control } = rig;
const extension = new URL('/', worker.url()).href;
const callerKey = 'local-board';
const url = (cmd, args) => extension + 'agent.html?' + new URLSearchParams({ cmd, agent: 'aside', key: callerKey, ...args });
const tabOf = page => control.evaluate(async href => (await chrome.tabs.query({})).find(t => t.url === href).id, page.url());
const ledger = id => control.evaluate(async sid => {
  const { openDB, getAllBySession } = await import('/db.js');
  const db = await openDB();
  try {
    return {
      steps: (await getAllBySession(db, 'steps', sid)).filter(s => ['scope', 'open', 'click'].includes(s.kind))
        .map(({ tabId, kind, verb, ts, label }) => ({ tabId, kind, verb, ts, label })),
      attached: (await getAllBySession(db, 'chunks2', sid)).filter(row => row.full).map(row => row.tabId),
    };
  } finally { db.close(); }
}, id);

try {
  await browser.route(base + '/board/*', route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1);
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Board ${name}</title>
      <a href="/board/child-${name}" target="_blank">Open board ${name}</a><button>Approve ${name}</button>` });
  });
  await control.reload();
  await control.click('label[for="agent-on"]');
  const seed = await browser.newPage();
  await seed.goto(base + '/board/seed');
  const command = await browser.newPage();
  await command.goto(url('start', {}));
  await command.waitForFunction(() => document.body.dataset.state === 'ok');
  await holdTabs(browser.serviceWorkers()[0], callerKey, await tabOf(seed));
  const id = await command.evaluate(() => JSON.parse(document.querySelector('#result').textContent).result.sessionId);
  const boards = [];
  for (let i = 0; i < 3; i++) {
    const page = await browser.newPage();
    const target = base + '/board/' + i;
    await page.goto(url('open', { url: target }));
    await page.waitForURL(target);
    const parent = await tabOf(page);
    await waitFor(async () => (await ledger(id)).attached.includes(parent), 'claimed parent');
    const opened = browser.waitForEvent('page');
    await page.locator('a').click();
    const child = await opened;
    await child.waitForURL(base + '/board/child-' + i);
    const tab = await tabOf(child);
    await waitFor(async () => (await ledger(id)).attached.includes(tab), 'claimed child');
    await child.locator('button').click();
    boards.push({ parent, tab });
  }
  const again = boards[0].parent;
  const original = browser.pages().find(p => p.url() === base + '/board/0');
  const change = method => worker.evaluate(([method, key, tab]) =>
    globalThis.ABX.sessions[method]({ callerKey: key, tabIds: [tab] }).then(r => r.tabs[0].outcome), [method, callerKey, again]);
  assert.equal(await change('removeTabs'), 'removed');
  await original.locator('button').click();
  assert.equal(await change('addTabs'), 'added');
  assert.equal(await change('addTabs'), 'already');
  await original.locator('button').evaluate(el => { el.textContent = 'After rejoin'; });
  await original.locator('button').click();
  await worker.evaluate(key => globalThis.ABX.sessions.stop({ callerKey: key }), callerKey);
  const { steps } = await ledger(id);
  const sequence = tab => steps.filter(s => s.tabId === tab && s.kind !== 'click').sort((a, b) => a.ts - b.ts).map(s => s.verb);
  console.log(JSON.stringify({ boards, steps }));
  for (const { parent, tab } of boards) {
    assert.deepEqual(sequence(parent), parent === again ? ['Added', 'Removed', 'Added'] : ['Added']);
    assert.equal(sequence(tab).length, 1);
    assert.ok(['Added', 'Opened'].includes(sequence(tab)[0]));
    const clicks = steps.filter(s => s.tabId === parent && s.kind === 'click').map(s => s.label);
    assert.equal(clicks.length, parent === again ? 2 : 1);
    if (parent === again) assert.equal(clicks.at(-1), 'Clicked After rejoin');
    assert.equal(steps.filter(s => s.tabId === tab && s.kind === 'click').length, 1);
  }
  console.log('PASS one membership transition per claimed or opened tab; a genuine rejoin remains distinct');
} finally {
  await rig.close();
}
