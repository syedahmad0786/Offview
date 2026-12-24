// Studio header, command menu, keyboard model and Undo, in real Chromium with the unpacked
// extension and the sample recording imported into its database (so rename, blur and trim reach the service worker).
// Checks: the header holds six controls (Recordings and title, Director|Grid|Task, 16:9|9:16, Blur, Cmd/Ctrl+K, Export) and nothing it used to hold is lost (each moved entry is a command);
// Cmd/Ctrl+K opens a searchable command menu that runs by keyboard and gives focus back; J K L work in both cases;
// ] hides and shows the steps pane (remembered); blur an element, rename and trim apply at once with a toast and
// Undo (button or Ctrl+Z) and no confirm dialog, and a trim undone inside its window removes nothing.
//   node tests/e2e/studio-commands.mjs [outDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { blockedReplayAsset } from './export-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const out = process.argv[2] ? path.resolve(process.argv[2]) : '';
if (out) fs.mkdirSync(out, { recursive: true });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); };
const errors = [];

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-cmdk-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: null,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--window-size=1280,800'],
});
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, sw.url()).href;
  const lib = ctx.pages()[0] || await ctx.newPage();
  await lib.goto(E('library.html'));
  const dump = JSON.parse(fs.readFileSync(path.join(root, 'samples/sample-session.json'), 'utf8'));
  const id = await lib.evaluate(async (dump) => { const db = await import('./db.js'); return db.importDump(await db.openDB(), dump); }, dump);
  const session = () => lib.evaluate(async (id) => { const db = await import('./db.js'); const s = await db.get(await db.openDB(), 'sessions', id); return { name: s.name, blurNodes: s.blurNodes || [], trim: s.trim || null }; }, id);

  const v = await ctx.newPage();
  await v.setViewportSize({ width: 1280, height: 800 });
  v.on('pageerror', (e) => errors.push(e.message));
  v.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_|net::/.test(m.text()) && !blockedReplayAsset(m.text())) errors.push(m.text()); });
  const ready = () => v.waitForFunction(() => window.__abx?.model && window.__abx.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 30000 });
  await v.goto(E('viewer.html?session=' + encodeURIComponent(id)));
  await ready();
  await v.waitForSelector('#edits', { state: 'attached', timeout: 10000 });

  // ---------- header ----------
  const header = await v.evaluate(() => [...document.querySelectorAll('header.appbar :is(button, a[href], input)')]
    .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
    .map((e) => e.id || e.getAttribute('aria-label') || e.textContent.trim()));
  const expected = ['Offview Studio: recordings', 'Recordings', 'name', 'mDirector', 'mGrid', 'mTask', '16:9', '9:16', 'blur', 'blurMenu', 'cmdkOpen', 'export'];
  check('header: logo, Recordings, title, Director|Grid|Task, 16:9|9:16, Blur (with its options), Cmd/Ctrl+K and Export, nothing else', JSON.stringify(header) === JSON.stringify(expected), header);
  check('header: the recording sources, shortcut, blur-an-element and Edits buttons are gone from it', await v.evaluate(() => !document.querySelector('#help, #blurTool') && document.querySelector('#accounting').classList.contains('hidden') && getComputedStyle(document.querySelector('#edits')).display === 'none'));
  const meta = await v.locator('#meta').innerText();
  check('header meta reads length · tabs · steps', /^1:1\d · 3 tabs · \d+ steps$/.test(meta), meta);
  if (out) await v.screenshot({ path: path.join(out, 'studio-header-1280.png') });

  // ---------- command menu ----------
  await v.locator('#log').focus();
  await v.keyboard.press('Control+k');
  await v.waitForSelector('#cmdk[open]');
  const menu = await v.evaluate(() => ({
    focus: document.activeElement?.getAttribute('role'),
    labels: [...document.querySelectorAll('#cmdk .cmdk-opt .cmdk-label')].map((e) => e.firstChild.textContent),
    active: document.activeElement?.getAttribute('aria-activedescendant'),
    selected: document.querySelector('#cmdk [aria-selected="true"]')?.id,
  }));
  const moved = ['Recording sources', 'Blur an element', 'Blur options', 'Keyboard shortcuts', 'Settings', 'Agent edits and sharing'];
  check('Ctrl+K opens the menu with focus in its combobox and the first option active', menu.focus === 'combobox' && menu.active && menu.active === menu.selected, menu);
  check('every entry the header lost is a command', moved.every((l) => menu.labels.includes(l)), moved.filter((l) => !menu.labels.includes(l)));
  if (out) await v.screenshot({ path: path.join(out, 'studio-cmdk-1280.png') });
  await v.keyboard.type('grid');
  const filtered = await v.evaluate(() => [...document.querySelectorAll('#cmdk .cmdk-opt .cmdk-label')].map((e) => e.firstChild.textContent));
  check('typing filters the list, best match first', filtered[0] === 'Grid', filtered);
  await v.keyboard.press('Enter');
  await v.waitForFunction(() => !document.querySelector('#cmdk[open]'));
  check('Enter runs the command and closes the menu', await v.evaluate(() => window.__abx.mode === 'grid' && document.querySelector('#mGrid').getAttribute('aria-pressed') === 'true'));
  check('focus returns to where it was', await v.evaluate(() => document.activeElement?.id === 'log'));
  await v.keyboard.press('Control+k');
  await v.keyboard.type('zzzz');
  check('a query with no match says so', /No command matches/.test(await v.locator('#cmdk .cmdk-empty').innerText()));
  await v.keyboard.press('Escape');
  check('Esc closes the menu', await v.evaluate(() => !document.querySelector('#cmdk[open]')));
  await v.click('#cmdkOpen');
  await v.keyboard.type('sources');
  await v.keyboard.press('Enter');
  await v.waitForSelector('#accPop[open]');
  check('the menu opens Recording sources', await v.locator('#accPop').isVisible());
  await v.keyboard.press('Escape');
  await v.click('#cmdkOpen');
  await v.keyboard.type('agent edits');
  await v.keyboard.press('Enter');
  await v.waitForSelector('#editsDialog[open]');
  check('the menu opens the agents\' Edits dialog through its existing button', await v.locator('#editsDialog').isVisible());
  await v.keyboard.press('Escape');
  await v.click('#cmdkOpen');
  await v.keyboard.press('ArrowDown');
  await v.keyboard.press('ArrowDown');
  const second = await v.evaluate(() => document.querySelector('#cmdk [aria-selected="true"]')?.textContent);
  check('arrow keys move the active option', /Next step|Previous step/.test(second || ''), second);
  await v.keyboard.press('Escape');
  await v.evaluate(() => document.activeElement?.blur());
  await v.keyboard.press('g'); await v.keyboard.press('D');
  check('D (shift) switches back to Director', await v.evaluate(() => window.__abx.mode === 'director'));

  // ---------- J K L, both cases ----------
  await v.locator('#log').focus();
  await v.keyboard.press('Escape');
  await v.evaluate(() => { document.activeElement.blur(); });
  const speeds = [];
  for (const k of ['l', 'L', 'Shift+L', 'j', 'J']) { await v.keyboard.press(k); speeds.push(await v.evaluate(() => window.__abx.speed)); }
  check('L and l go faster, J and j slower (both cases)', JSON.stringify(speeds) === '[2,4,8,4,2]', speeds);
  await v.keyboard.press('k');
  const playing = await v.evaluate(() => window.__abx.playing);
  await v.keyboard.press('K');
  check('K and k play and pause', playing === true && await v.evaluate(() => window.__abx.playing === false));
  await v.keyboard.press('Control+c');
  check('Ctrl+C is left to the browser (it no longer copies the SOP)', await v.evaluate(() => ![...document.querySelectorAll('.toast')].some((t) => /SOP copied|Clipboard/.test(t.textContent))));

  // ---------- ] steps pane ----------
  await v.keyboard.press(']');
  const hidden = await v.evaluate(() => ({ cls: document.body.classList.contains('panes-hidden'), steps: getComputedStyle(document.querySelector('.steps')).display, stage: document.querySelector('#stage').getBoundingClientRect().width }));
  if (out) await v.screenshot({ path: path.join(out, 'studio-panes-hidden-1280.png') });
  await v.reload(); await ready();
  const kept = await v.evaluate(() => document.body.classList.contains('panes-hidden'));
  await v.keyboard.press(']');
  const shown = await v.evaluate(() => ({ cls: document.body.classList.contains('panes-hidden'), stage: document.querySelector('#stage').getBoundingClientRect().width }));
  check('] hides the steps pane, the stage takes its room, and it is remembered; ] again shows it', hidden.cls && hidden.steps === 'none' && hidden.stage >= shown.stage + 290 && kept && !shown.cls, { hidden, kept, shown });

  // ---------- cheat sheet ----------
  await v.keyboard.press('Shift+?');
  await v.waitForSelector('#cheat[open]');
  const sheet = await v.locator('#cheat').innerText();
  check('the shortcut sheet lists K, the command menu, undo and \\', /Space\s*K\s*$/m.test(sheet.split('Play / pause')[1]?.split('\n').slice(0, 2).join('\n') || '') || /Play \/ pause\s*Space\s*K/.test(sheet), sheet.slice(0, 200));
  check('the shortcut sheet has Edit: command menu, undo, redo', /Command menu/.test(sheet) && /Undo/.test(sheet) && /Redo/.test(sheet) && /steps pane/.test(sheet));
  await v.keyboard.press('Escape');

  // ---------- undo: blur an element ----------
  await v.keyboard.press('x');
  const pick = await v.evaluate(() => ({ on: window.__abx.blurPick, toast: [...document.querySelectorAll('.toast--action')].map((t) => t.textContent).join('|') }));
  check('X starts blur-an-element with a toast that has Done', pick.on && /Done/.test(pick.toast), pick);
  const box = await v.locator('.tile.is-main .tile-frame').boundingBox();
  await v.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.3);
  await v.waitForFunction(() => (window.__abx.model.session.blurNodes || []).length === 1);
  await v.waitForTimeout(300);
  const stored1 = await session();
  const toast1 = await v.evaluate(() => [...document.querySelectorAll('.toast--action')].map((t) => t.textContent).join('|'));
  check('a blurred element is saved at once, with a toast offering Undo (no dialog)', stored1.blurNodes.length === 1 && /Blurred for this session/.test(toast1) && /Undo/.test(toast1) && !(await v.evaluate(() => document.querySelector('dialog[open]'))), { stored: stored1.blurNodes.length, toast1 });
  await v.keyboard.press('Escape');
  check('Esc ends blur-an-element', await v.evaluate(() => !window.__abx.blurPick));
  if (out) await v.screenshot({ path: path.join(out, 'studio-undo-toast-1280.png') });
  await v.evaluate(() => document.activeElement?.blur());
  await v.keyboard.press('Control+z');
  await v.waitForTimeout(400);
  const stored2 = await session();
  check('Ctrl+Z takes the blur back out, in the page and on disk', stored2.blurNodes.length === 0 && await v.evaluate(() => (window.__abx.model.session.blurNodes || []).length === 0), stored2.blurNodes);
  await v.keyboard.press('Control+Shift+z');
  await v.waitForTimeout(400);
  check('Ctrl+Shift+Z puts it back', (await session()).blurNodes.length === 1);
  await v.keyboard.press('Control+z');
  await v.waitForTimeout(400);

  // ---------- undo: rename ----------
  const before = (await session()).name;
  await v.locator('#name').fill('Renamed by test');
  await v.locator('#name').press('Enter');
  await v.waitForFunction(() => document.title.startsWith('Renamed by test'));
  check('rename applies at once', (await session()).name === 'Renamed by test');
  await v.locator('.toast--action .toast-act').last().click();
  await v.waitForTimeout(400);
  check('the toast\'s Undo restores the old name', (await session()).name === before && await v.locator('#name').inputValue() === before, before);

  // ---------- undo: trim ----------
  const range = await v.evaluate(() => { const m = window.__abx.model; return { from: m.start + 10000, to: m.start + 40000 }; });
  await v.evaluate((r) => { window.__abx.trimUndoMs = 2500; window.__abx.tl.setSelection(r); }, range);
  await v.click('#trimSel');
  const t1 = await v.evaluate(() => ({ dialog: !!document.querySelector('dialog[open]'), toast: [...document.querySelectorAll('.toast--action')].map((t) => t.textContent).join('|'), btn: document.querySelector('#trimSel')?.textContent }));
  check('Trim to selection asks nothing: a toast with Undo, no dialog', !t1.dialog && /Trimming to 0:10/.test(t1.toast) && /Undo/.test(t1.toast) && /Trimming/.test(t1.btn), t1);
  if (out) await v.screenshot({ path: path.join(out, 'studio-trim-undo-1280.png') });
  await v.evaluate(() => document.activeElement?.blur());
  await v.keyboard.press('Control+z');
  await v.waitForTimeout(3500);
  const untrimmed = await session();
  check('Undo inside the window removes nothing', !untrimmed.trim && await v.evaluate(() => !document.querySelector('#trimDialog[open]') && /Trim to selection/.test(document.querySelector('#trimSel')?.textContent || '')), untrimmed.trim);
  // a busy machine can take over two seconds until the pointer is there: a longer window, and a wait longer than that
  await v.evaluate(() => { window.__abx.trimUndoMs = 7000; });
  await v.click('#trimSel');
  await v.locator('.toast--action', { hasText: 'Trimming' }).hover();
  await v.waitForTimeout(8500);
  const held = await session();
  check('the trim waits while the pointer rests on its Undo toast', !held.trim && await v.evaluate(() => !document.querySelector('#trimDialog[open]')), held.trim);
  const trimToast = v.locator('.toast--action', { hasText: 'Trimming' }), resting = await trimToast.boundingBox();
  let pushed = null;
  for (let k = 0; k < 9; k++) {
    await v.evaluate(() => { window.__abx.toast('Something else was saved'); });
    await v.waitForTimeout(950);
    pushed ??= await trimToast.boundingBox();
  }
  const waiting = async () => !(await session()).trim && await v.evaluate(() => !document.querySelector('#trimDialog[open]'));
  check('and when other toasts push it away from under the pointer', pushed.y < resting.y - 20 && await waiting(), { from: resting.y, to: pushed.y });
  await v.mouse.move(5, 400);
  await v.evaluate(() => document.activeElement?.blur());
  await v.keyboard.press('e');
  await v.waitForSelector('#insExport[data-open]', { timeout: 10000 });
  const said = await v.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Trim cancelled/.test(t.textContent)));
  await v.waitForTimeout(8500);
  const cancelled = await session();
  check('opening Export cancels a trim still in its window; nothing is removed', said && !cancelled.trim && await v.evaluate(() => !document.querySelector('#trimDialog[open]')), { said, trim: cancelled.trim });
  await v.keyboard.press('Escape');
  await v.waitForFunction(() => !document.querySelector('#insExport[data-open]'));
  await v.evaluate(() => { window.__abx.trimUndoMs = 2500; });
  await v.click('#trimSel');
  await v.evaluate(() => { const until = performance.now() + 4000; while (performance.now() < until); });
  await v.waitForTimeout(600);
  const frozen = await waiting();
  await v.evaluate(() => document.activeElement?.blur());
  await v.keyboard.press('Control+z');
  await v.waitForTimeout(3000);
  check('time in which the page could not answer is not taken from the Undo window', frozen && await waiting());
  // out of order: an older rename's Undo does not undo a newer one
  await v.locator('#name').fill('First name'); await v.locator('#name').press('Enter');
  await v.waitForFunction(() => document.title.startsWith('First name'));
  await v.locator('#name').fill('Second name'); await v.locator('#name').press('Enter');
  await v.waitForFunction(() => document.title.startsWith('Second name'));
  await v.locator('.toast--action', { hasText: 'Renamed' }).first().locator('.toast-act').click();
  await v.waitForTimeout(400);
  check('an older Undo that would also undo a newer edit refuses and says so', (await session()).name === 'Second name' && await v.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Undo the later edits first/.test(t.textContent))));
  const reloaded = v.waitForEvent('load', { timeout: 30000 });
  await v.evaluate((r) => window.__abx.tl.setSelection(r), range);
  await v.click('#trimSel');
  await v.mouse.move(5, 400); // the toast holds while the pointer rests on it
  await reloaded;
  await ready();
  const trimmed = await session();
  const after = await v.evaluate(() => ({ start: window.__abx.model.start, end: window.__abx.model.end }));
  check('left alone, the trim is made when the window closes', trimmed.trim && trimmed.trim.from === range.from && trimmed.trim.to === range.to && after.start >= range.from && after.end <= range.to, { trim: trimmed.trim, range, after });
  check('no page errors', errors.length === 0, errors);
} finally {
  await ctx.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
