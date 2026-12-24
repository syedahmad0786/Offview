// The first page after install: the bundled sample is on the page before anything is asked, it opens in Studio's
// Task view with one press (the conversation, the main agent and two subagents, their tabs, and one name that blur hides),
// it is imported once, and it does not count as the person's own recording.
//   node tests/e2e/welcome-sample.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { AGENT_LINE } from '../../extension/ui/agent-line.js';

const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension');
const dir = await mkdtemp(path.join(os.tmpdir(), 'welcome-sample-'));
const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
  channel: 'chromium', headless: true, viewport: null,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1440,900'],
});
const outside = [];
ctx.on('request', (r) => { if (!/^(chrome-extension|chrome|data|blob|about):/.test(r.url())) outside.push(r.url()); });
const check = (ok, message, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + message + (ok ? '' : ' :: ' + JSON.stringify(detail))); assert.ok(ok, message); };

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const url = origin + 'library.html?welcome=1';
  const page = ctx.pages().find((p) => p.url() === url) || await ctx.waitForEvent('page', { predicate: (p) => p.url() === url, timeout: 15000 });
  await page.waitForSelector('.lb-first');
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));

  const first = await page.evaluate(() => ({
    poster: (() => { const i = document.querySelector('.lb-sample-play img'); return i.complete && i.naturalWidth > 0; })(),
    play: document.querySelector('[data-act="sample-open"]').innerText.trim(),
    line: document.getElementById('agent-line').innerText,
    text: document.querySelector('.lb-first').innerText,
  }));
  check(first.poster && /Play the sample in Studio/.test(first.play), 'a new install opens on the sample, with its picture and one button to play it', first);
  check(first.line === AGENT_LINE.replace(/`/g, ''), 'the line for an agent is the one from ui/agent-line.js, word for word', first.line);
  check(/Sample with made-up content/.test(first.text) && /uploads one only when you approve/.test(first.text) && /Password fields and recognized card fields stay masked/.test(first.text),
    'the page says the sample is made up, and states what is stored and what is masked', first.text);
  const sessions = () => page.evaluate(async () => { const db = await import('./db.js'); const d = await db.openDB(); try { return (await db.getAll(d, 'sessions')).map((s) => [s.id, s.name]); } finally { d.close(); } });
  check((await sessions()).length === 0, 'showing the welcome stores nothing', await sessions());

  await page.keyboard.press('Tab'); // the page is usable by keyboard: the play button takes focus and Enter opens it
  await page.locator('[data-act="sample-open"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForURL(/viewer\.html\?session=offview-sample-task&mode=task$/, { timeout: 30000 });
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'), null, { timeout: 60000 });
  const studio = await page.evaluate(() => ({ title: document.title, steps: document.querySelectorAll('#log li[data-i]').length, duration: window.__abx.model.end - window.__abx.model.start }));
  check(studio.steps >= 10 && studio.duration > 60000, 'one press opens the sample in Studio, with its steps and its length', studio);

  // Studio opens with blur off, so the sample's one name is readable until the person turns blur on. The checks below
  // look at what blur does, so they turn it on first, as a person would with the Blur button.
  const pressed = () => page.evaluate(() => document.querySelector('#blur').getAttribute('aria-pressed'));
  check(await pressed() === 'false', 'Studio opens the sample with blur off', await pressed());
  await page.locator('#blur').click();
  await page.waitForFunction(() => document.querySelector('#blur').getAttribute('aria-pressed') === 'true', null, { timeout: 10000 });

  // The Task view at 0:30: the conversation, three agents at work, and a tab for each of them.
  const at = (seconds) => page.evaluate((s) => { const a = window.__abx; a.T = a.model.start + s * 1000; a.stage.seek(a.T); }, seconds);
  const seen = () => page.evaluate(() => {
    const frames = [...document.querySelectorAll('.stage iframe')].map((f) => f.contentDocument).filter(Boolean);
    const marked = frames.flatMap((d) => [...d.querySelectorAll('[data-abx-blur]')].map((el) => ({ page: d.title, text: el.textContent.trim(), hidden: getComputedStyle(el).webkitTextFillColor === 'rgba(0, 0, 0, 0)' && getComputedStyle(el).textShadow !== 'none' })));
    const ranges = frames.reduce((n, d) => n + (d.defaultView.CSS.highlights?.get('abx-blur')?.size || 0), 0);
    // everything blur hides, as text: whole elements, parts of a line (ranges of the highlight), and words in the conversation
    const hiddenText = [...marked.map((m) => m.text), ...frames.flatMap((d) => [...(d.defaultView.CSS.highlights?.get('abx-blur') || [])].map((r) => r.toString().trim())),
      ...[...document.querySelector('.stage').querySelectorAll('.abx-redact')].map((e) => e.dataset.kind || e.getAttribute('aria-label') || '')];
    window.__hiddenText = hiddenText;
    const stage = document.querySelector('.stage');
    return { mode: window.__abx.stage.mode, pressed: document.querySelector('#mTask').getAttribute('aria-pressed'), text: stage.innerText, pages: frames.map((d) => d.title), marked, ranges,
      redacted: stage.querySelectorAll('.abx-redact').length, blurOn: document.querySelector('#blur').getAttribute('aria-pressed') === 'true' };
  });
  await at(30);
  await page.waitForFunction(() => ['Shop settings', 'Products', 'Connect a site'].every((t) => [...document.querySelectorAll('.stage iframe')].some((f) => f.contentDocument?.title === t && f.getBoundingClientRect().width > 300)), null, { timeout: 20000 });
  const mid = await seen();
  check(mid.mode === 'task' && mid.pressed === 'true', 'it opens in the Task view', [mid.mode, mid.pressed]);
  check(/Open our tea shop online/.test(mid.text) && /Add the teas\s+started/.test(mid.text) && /Connect statistics\s+started/.test(mid.text) && /Save the settings/.test(mid.text),
    'the conversation shows the request, the main agent\'s steps and both subagents starting', mid.text.slice(0, 900));
  check(/Main agent/.test(mid.text) && /Agents\s*3/.test(mid.text) && ['Shop settings', 'Products', 'Connect a site'].every((t) => mid.pages.includes(t)),
    'the main agent and the two subagents each have a tab on view', mid.pages);
  // Blur also covers amounts, and a tea shop has prices: those are hidden, in the pages and in the conversation.
  const price = (t) => /^£\d+\.\d\d$/.test(t) || t === 'amount' || t === 'hidden amount';
  const hiddenAt30 = await page.evaluate(() => window.__hiddenText);
  check(mid.blurOn && hiddenAt30.length > 0 && hiddenAt30.every(price), 'with blur on, prices are hidden and nothing else: there is no name yet', hiddenAt30);

  await at(58);
  await page.waitForFunction(() => [...document.querySelectorAll('.stage iframe')].some((f) => f.contentDocument?.title === 'Orders' && f.contentDocument.querySelector('[data-abx-blur]')) &&
    [...document.querySelectorAll('.stage iframe')].some((f) => f.contentDocument?.title === 'Thimble Lane Tea'), null, { timeout: 20000 }); // each page comes in its own time
  const late = await seen();
  const hiddenAt58 = await page.evaluate(() => window.__hiddenText), names = late.marked.filter((m) => !price(m.text));
  check(names.length === 1 && names[0].page === 'Orders' && names[0].text === 'Marta Lindqvist' && names[0].hidden && hiddenAt58.filter((t) => !price(t)).join() === 'Marta Lindqvist',
    'one name is hidden, the made-up customer\'s in Orders; everything else that is hidden is a price', hiddenAt58);
  // and off again: the name is readable, nothing is marked
  await page.locator('#blur').click();
  await page.waitForFunction(() => ![...document.querySelectorAll('.stage iframe')].some((f) => f.contentDocument?.querySelector('[data-abx-blur]')), null, { timeout: 10000 });
  const clear = await seen();
  check(!clear.blurOn && clear.marked.length === 0 && clear.ranges === 0 && clear.redacted === 0, 'with blur off again nothing is hidden', clear.marked);
  check(/Add the teas\s+came back/.test(late.text) && /Connect statistics\s+came back/.test(late.text) && late.pages.includes('Thimble Lane Tea'), 'both subagents came back, and the shop is the fourth tab', late.pages);

  await page.goto(url);
  await page.waitForSelector('.lb-first');
  const again = await sessions();
  check(again.length === 1 && again[0][0] === 'offview-sample-task' && /^Sample:/.test(again[0][1]), 'the sample is one recording, named as a sample', again);
  check(await page.locator('.lb-first').isVisible(), 'the full welcome stays: the sample is not the person\'s own recording');
  await page.locator('[data-act="sample-open"]').click();
  await page.waitForURL(/viewer\.html\?session=offview-sample-task/, { timeout: 30000 });
  await page.goto(url);
  await page.waitForSelector('.lb-first');
  check((await sessions()).length === 1, 'playing it again opens the same recording, not a copy', await sessions());

  // Two Library tabs, a new install, Play pressed in both at the same moment: still one recording.
  await page.evaluate(async () => { const db = await import('./db.js'); const d = await db.openDB(); try { await db.deleteSession(d, 'offview-sample-task'); } finally { d.close(); } });
  const other = await ctx.newPage();
  await other.goto(url);
  await other.waitForSelector('.lb-first');
  const twice = await Promise.all([page, other].map((p) => p.evaluate(async () => (await import('./ui/welcome.js')).ensureSample())));
  check(twice.every((id) => id === 'offview-sample-task') && (await sessions()).length === 1, 'two Library tabs that play it at once import it once', [twice, await sessions()]);
  await other.close();

  await page.locator('[data-act="welcome-skip"]').click();
  check(await page.locator('.lb-first').count() === 0, 'Skip puts the welcome away');
  check(outside.length === 0, 'nothing was requested outside the extension', outside.slice(0, 5));
  check(errors.length === 0, 'no page errors', errors);
  console.log('welcome sample: all checks passed');
} finally {
  await ctx.close();
  await rm(dir, { recursive: true, force: true });
}
