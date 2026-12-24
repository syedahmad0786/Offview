// Ordinary typed words are stored as the page shows them (synthetic fixture): a word typed into a search box, a name
// field or a review stays readable in the tab name, the address and the steps. A name is tagged for blur alone,
// which still finds it. What may be a code, what was typed into a field that asks for a secret, and all
// that was typed on a Strict site stay out.
// Usage: node tests/e2e/search-words.mjs   (ABX_EXT=dir runs another copy of the extension)
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-search-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WORD = 'Zorvendale Ridge', PERSON = 'Quillon Verbatimova', CODE = 'QX7F3K-92QDVW', PHRASE = 'pebble orchard violin canyon ribbon saddle walnut ember falcon tundra mosaic quartz';
const esc = (s) => s.replace(/[&<>"]/g, (c) => '&#' + c.charCodeAt(0) + ';');
const server = http.createServer((req, res) => {
  const asked = new URL(req.url, 'http://x').searchParams, q = (asked.get('q') || asked.get('text')) || '';
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><meta charset="utf-8"><title>' + (q ? esc(q) + ' - Atlas' : 'Atlas') + '</title>' +
    '<form action="/find"><label for="q">Search Atlas</label><input id="q" type="search" name="q"></form>' +
    '<form action="/find"><input id="shop" type="text" name="q" placeholder="Search Product"></form>' +
    '<form action="/find"><textarea id="review" name="text" placeholder="Add Review Here!" onkeydown="if (event.key === \'Enter\') { event.preventDefault(); this.form.submit(); }"></textarea></form>' +
    '<form action="/find"><label for="who">Full name</label><input id="who" name="text"></form>' +
    '<form action="/find" role="search"><textarea id="area" name="q" aria-label="Search" rows="1" onkeydown="if (event.key === \'Enter\') { event.preventDefault(); this.form.submit(); }"></textarea></form>' +
    '<form action="/find" role="search"><label for="cust">Customer</label><input id="cust" name="text"><label for="town">Town</label><input id="town"><button>Find</button></form>' +
    '<form action="/find" role="search"><label for="rkey">Recovery key</label><input id="rkey" name="q"></form>' +
    '<form action="/find"><label for="rcode">Recovery code</label><input id="rcode" name="q"></form>' +
    '<form action="/find"><label for="source">Code</label><textarea id="source" name="text" onkeydown="if (event.key === \'Enter\') { event.preventDefault(); this.form.submit(); }"></textarea></form>' +
    '<form action="/find"><p>Enter your recovery words</p><input id="beside" type="search" name="q"></form>' +
    '<form action="/find"><input id="about" type="search" name="q" aria-describedby="hint"><p id="hint">The backup words we gave you</p></form>' +
    '<h1>' + esc(q || 'Start') + '</h1><button id="more">More about ' + esc(q || 'nothing') + '</button>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const home = 'http://localhost:' + server.address().port + '/';
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok ? '  ' + JSON.stringify(detail).slice(0, 900) : '')); if (!ok) failed++; };
const ctx = await chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,900', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const control = await ctx.newPage();
  await control.goto(new URL('/settings.html', worker.url()).href);
  await sleep(2000);
  async function record(typed, { strict = false } = {}) {
    await control.evaluate((strictSites) => chrome.storage.local.set({ abxSettings: { quality: 'balanced', openViewerOnStop: false, cleanup: {}, strictSites } }), strict ? ['localhost'] : []);
    const page = await ctx.newPage();
    await page.goto(home);
    const tabId = await control.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, page.url());
    const started = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] }, via: 'popup' }), tabId);
    if (!started?.recording) throw new Error('not recording: ' + JSON.stringify(started));
    await sleep(1500);
    for (const [id, value] of typed) {
      await page.click('#' + id);
      await page.keyboard.type(value, { delay: 40 });
      await Promise.all([page.waitForURL('**/find?**'), page.keyboard.press('Enter')]);
      await sleep(1500);
      await page.click('#more');
      await sleep(700);
    }
    await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
    await sleep(2500);
    const out = await control.evaluate(async (sid) => {
      const { openDB, loadSession, get } = await import('/db.js');
      const db = await openDB(), { steps, tabs } = await loadSession(db, sid), session = await get(db, 'sessions', sid);
      db.close();
      return { tabs: tabs.map((t) => [t.title, t.url]), steps: steps.map((s) => [s.label, s.url, s.title]), tags: session.typed.h, key: await get(await openDB(), 'abxEchoKeys', sid) };
    }, started.sessionId);
    await page.close();
    return { ...out, text: decodeURIComponent(JSON.stringify([out.tabs, out.steps]).replace(/\+/g, ' ')) };
  }
  const read = async (what, typed, word, blur) => {
    const out = await record(typed);
    check(what + ': the tab name, the address and the step have the words', out.tabs[0][0] === word + ' - Atlas' && /\/find\?(?:q|text)=/.test(out.text) && out.text.split(word).length > 3 && out.steps.some(([label]) => label?.includes('More about ' + word)), out.text);
    check(what + ': nothing is replaced', !out.text.includes('[typed]'), out.text);
    const seen = await control.evaluate(async ({ key, tags, word }) => { await import('/shared/words.js'); await import('/shared/detect.js'); return ABX.detect.placeholderText('Hello ' + word, { typed: { key, h: tags } }); }, { ...out, word });
    const agent = await control.evaluate(async ({ key, tags, word }) => { await import('/shared/detect.js'); return ABX.detect.placeholderText('Hello ' + word, { typed: { key, h: tags, agents: true } }); }, { ...out, word });
    // (a year at the end is not part of the whole value, and common words alone are not taken for it)
    if (!/\d$/.test(word)) check(what + ': an agent that reads the recording gets it covered', !agent.includes(word), agent);
    check(what + (blur ? ': blur finds it elsewhere' : ': blur does not look for it'), seen === 'Hello ' + (blur ? '[typed]' : word), seen);
  };
  await read('a search box', [['q', WORD]], WORD, false);
  await read('the one field of a search area', [['area', WORD]], WORD, false);
  await read('a box that only calls itself search', [['shop', 'dress']], 'dress', false);
  await read('a name field', [['who', PERSON]], PERSON, true);
  await read('a form with several fields', [['cust', PERSON]], PERSON, true);
  await read('a review', [['review', 'Lovely dress, bought 2026']], 'Lovely dress, bought 2026', false);
  await read('a review without a number', [['review', 'Lovely dress, bought today']], 'Lovely dress, bought today', false);
  await read('a word also typed into a name field', [['q', 'dress'], ['who', 'Wendy Dress']], 'Wendy Dress', true);
  const source = await record([['source', 'open the menu page']]);
  check('source text in a field called "Code" is no code: the steps keep their words', source.steps.some(([label]) => label?.includes('More about open the menu page')) && !source.text.includes('[typed]'), source.text);
  for (const [what, typed, value, options] of [
    ['an ordinary word in a field that asks for a code', [['rcode', 'mangolantern']], 'mangolantern'],
    ['a recovery phrase in the search box', [['q', PHRASE]], 'pebble orchard'], ['a code of letters only', [['q', 'KZQVMWTR-PLDSHFGN']], 'KZQVMWTR'], ['a code of pairs', [['q', '73 92 84']], '73 92'],
    ['a code in the search box', [['q', CODE]], CODE], ['a code in a name field', [['who', '904817']], '904817'], ['a code in a review', [['review', 'use ' + CODE + ' please']], CODE],
    ['a key asked for in the text beside the box', [['beside', 'apple river stone']], 'apple river stone'], ['a key asked for in its description', [['about', 'apple river stone']], 'apple river stone'],
    ['a key in a search box that asks for it', [['rkey', 'apple river stone']], 'apple river stone'], ['words on a Strict site', [['q', WORD]], WORD, { strict: true }], ['a name on a Strict site', [['who', PERSON]], PERSON, { strict: true }]]) {
    const out = await record(typed, options);
    check(what + ': not stored in names, addresses or steps', !out.text.includes(value), out.text);
    if (typed[0][0] === 'rcode') check(what + ': no tag of it is stored', out.tags.length === 0, out.tags);
  }
} catch (e) { failed++; console.log('FAIL ' + (e && e.stack || e)); }
finally { await ctx.close(); server.close(); await fs.rm(profile, { recursive: true, force: true }).catch(() => {}); }
console.log(failed ? failed + ' check(s) failed' : 'typed words: all checks passed');
process.exit(failed ? 1 : 0);
