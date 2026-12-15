import assert from 'node:assert/strict';
import { createRig, waitFor } from './crash-safe-lib.mjs';

const rig = await createRig();
const url = route => new URL('/' + route, rig.worker.url()).href;
const page = async route => {
  const p = await rig.browser.newPage();
  await p.goto(url(route));
  return p;
};
const errors = [];
rig.browser.on('page', p => p.on('pageerror', e => errors.push(e.message)));

async function record(key) {
  const target = rig.base + '/still-' + key;
  const query = new URLSearchParams({ cmd: 'open', start: 'true', key, url: target });
  const task = await page('agent.html?' + query);
  await task.waitForURL(target);
  const { sessionId } = (await rig.send({ cmd: 'agents.live' })).recordings[0];
  await waitFor(async () => (await rig.data(sessionId)).events, 'first snapshot');
  const stop = await page('agent.html?cmd=stop&key=' + key);
  await stop.waitForFunction(() => window.offviewResult);
  assert.equal(await stop.evaluate(() => window.offviewResult.ok), true);
  await stop.close();
  await task.close();
  return sessionId;
}

try {
  await rig.send({ cmd: 'agent.consent', set: { enabled: true, asideChat: false } });
  const library = await page('library.html');
  await library.getByText('No recordings yet').waitFor();
  const a = await record('west');
  await library.bringToFront();
  const card = id => library.locator(`.sc[data-id="${id}"] .sc-link`);
  await card(a).waitFor({ timeout: 4000 });
  assert.ok(await library.locator('#q').isEnabled());
  await card(a).press('F2');
  await library.fill('#rename-input', 'My unfinished name');
  const b = await record('east');
  await library.bringToFront();
  assert.equal(await library.inputValue('#rename-input'), 'My unfinished name');
  await library.locator('#rename-input').press('Escape');
  await card(b).waitFor({ timeout: 4000 });
  assert.equal(await card(a).innerText(), await card(b).innerText());
  const compare = await page('compare.html');
  await library.fill('#q', 'still-west');
  await library.waitForSelector('#content[aria-busy=false] .lb-status');
  await library.locator('.lb-moment').first().waitFor({ timeout: 60000 });
  assert.equal(await library.locator('.lb-result').getAttribute('data-id'), a);
  await compare.waitForFunction(() => document.querySelectorAll('.cmp-choice').length === 2, null, { timeout: 60000 });
  await library.locator('#q').press('Escape');
  await library.locator('.lb-compare').focus();
  const viewer = await page('viewer.html?session=' + a);
  await viewer.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  await viewer.fill('#name', 'West departure audit');
  await viewer.locator('#name').press('Enter');
  await library.bringToFront();
  await card(a).filter({ hasText: 'West departure audit' }).waitFor({ timeout: 4000 });
  assert.notEqual(await card(b).innerText(), 'West departure audit');
  assert.ok(await library.evaluate(() => document.activeElement.matches('.lb-compare')));
  await library.fill('#q', 'West departure audit');
  await library.waitForSelector('.lb-meta-hit');
  await library.locator('#q').press('Escape');
  assert.equal(await card(a).innerText(), 'West departure audit');
  assert.deepEqual(errors, []);
  console.log('Two keyed recordings, in-progress rename, search and picker through final save, cross-tab rename and Escape passed.');
} finally {
  await rig.close();
}
