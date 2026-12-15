import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { skillTaskFixture } from '../skill-task-fixture.mjs';

const profile = await mkdtemp(path.join(os.tmpdir(), 'skill-route-'));
const out = process.argv[2];
const extension = path.resolve('extension');
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: { width: 1440, height: 980 },
  args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension, '--host-resolver-rules=MAP * ~NOTFOUND'],
});
try {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const origin = `chrome-extension://${EXTENSION_ID}/`;
  await page.goto(origin + 'settings.html');
  const id = await page.evaluate(async dump => {
    const { importDump, openDB } = await import('/db.js');
    return importDump(await openDB(), dump);
  }, skillTaskFixture());
  await page.goto(origin + 'viewer.html?session=' + id);
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  await page.click('#export');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export skill' }).click();
  const dialog = page.getByRole('dialog', { name: 'Skill ZIP requested' });
  await dialog.locator('summary').click();
  const markdown = await dialog.locator('pre').textContent();
  const zip = await readFile(await (await download).path());
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const begin = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28);
  assert.equal(zip.subarray(begin, begin + zip.readUInt32LE(18)).toString(), markdown);
  const draft = await page.evaluate(async id => {
    const dbm = await import('/db.js');
    const { recordingSkill } = await import('/core/studio-sop.js');
    return recordingSkill(id, { dbm, D: globalThis.ABX.detect, settings: {} });
  }, id);
  assert.equal(draft.markdown, markdown);
  if (out) {
    await mkdir(out, { recursive: true });
    await writeFile(path.join(out, 'SKILL.md'), markdown);
    await page.mouse.move(80, 90);
    await page.screenshot({ path: path.join(out, 'studio.png'), animations: 'disabled' });
  }
  console.log(await dialog.locator('summary').innerText(), Buffer.byteLength(markdown), 'bytes; Studio, downloaded ZIP and recordingSkill match');
  assert.match(markdown, /compare the moons[\s\S]*atlas\.example\/venus[\s\S]*atlas\.example\/mars/);
  assert.match(markdown, /## Recorded context[\s\S]*Inspect the first source[\s\S]*Look up the second planet[\s\S]*Check the second source/);
  assert.doesNotMatch(markdown, /offview-record-this|recorded-walkthrough|walkthrough folders|stop to export|playback tools|demo-player|video\.md|player connection|preview clip|bash_interact/i);
  assert.equal(draft.checks, 0);
  assert.match(markdown, /No result was recorded/);
  assert.deepEqual(errors, []);
  console.log('PASS task route retained without recorder controls, post-Stop verification or invented checks');
} finally {
  await ctx.close();
  await rm(profile, { recursive: true, force: true });
}
