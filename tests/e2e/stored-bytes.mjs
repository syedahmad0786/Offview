// Page values in original and Strict recordings.
// A form page types distinctive strings into: a text input whose value the page copies into its value attribute,
// a textarea the page mirrors into its text, a contenteditable, a one-time-code field and a card field named only
// by their labels, and a password. A button carries an email in its accessibility label and its text. The form
// posts to another site that greets the person by the typed name, and the greeting is clicked.
// Then every IndexedDB store is read raw (gzip records decoded, every field walked) together with
// chrome.storage.local, and searched for each typed string.
// - Strict off: ordinary values and previews survive. Passwords and card autocomplete fields do not.
// - Strict on: no typed string and no email anywhere, the echo included.
// Usage: node tests/e2e/stored-bytes.mjs [outDir]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { autocompletePage, projectRoutes, suggestions } from '../fixtures/autocomplete.mjs';
import { safeFilesInPage } from './safe-files-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'abx-stored-bytes'));
fs.mkdirSync(out, { recursive: true });

const NAME = 'Quillon Verbatimova', NOTE = 'Tapir Saffron Ledger', DRAFT = 'Prefilled Marmoset Draft', MSG = 'Kestrel Obsidian Memo';
const OTP = '483920', CARD = '4242424242424242', PASS = 'Hunter2Secret!', MAIL = 'secret.person@example.org';
const LIVE = 'Zorvath Plumquist';
// a search submitted by GET (Wikipedia's suggestion footer link and the results address held the query)
const QUERY = 'Zebulon Quarterfield zq.offview.test@example.net';
const QUERY_FORMS = [QUERY, encodeURIComponent(QUERY), encodeURIComponent(QUERY).replace(/%20/g, '+'), 'Zebulon', 'Quarterfield', 'zq.offview.test',
  'zq.offview.test%40example.net', 'zq.offview.test@example.net', 'Zebulon+Quarterfield', 'Zebulon%20Quarterfield', 'Zebulon_Quarterfield'];
const TYPED = { NAME, NOTE, DRAFT, MSG, OTP, CARD, PASS, LIVE };
const DEPLOY4_NOTE = fs.readFileSync(path.join(root, 'tests/fixtures/deploy-4-note.txt'), 'utf8').trimEnd();
const SEARCHES = { submitted: 'Vexolune Cindergrove + ö', uncommitted: 'Draxovia Mosswinder + é' };
const encoded = (s) => [...new Set([s, encodeURIComponent(s), new URLSearchParams([['v', s]]).toString().slice(2)])];
const prefixes = (s) => [...s].slice(3).map((_, i) => [...s].slice(0, i + 4).join(''));
// every prefix of the live-preview value from four characters up (the page shows each one while it is typed)
// long notes pasted into a field the page previews (700 and 5,000 characters): made of distinctive invented words so
// any fragment that survives is found
const SYL = ['zor', 'vath', 'plu', 'mquis', 'tre', 'gal', 'nox', 'bri', 'dell', 'umo', 'kast', 'rine', 'phel', 'oda', 'quen', 'sar'];
function longNote(n, seed) {
  let x = seed, out = '';
  while (out.length < n) {
    let w = '';
    for (let k = 0; k < 3; k++) { x = (x * 1103515245 + 12345) % 2147483648; w += SYL[(x >>> 16) % SYL.length]; }
    out += (out ? ' ' : '') + w;
  }
  return out.slice(0, n).replace(/\s+\S*$/, '');
}
const NOTE700 = longNote(700, 7), NOTE5K = longNote(5000, 11);
const fragments = (note) => [note.slice(0, 32), note.slice(Math.floor(note.length / 2), Math.floor(note.length / 2) + 32), note.slice(-32)];
const LIVE_PREFIXES = Array.from({ length: LIVE.length - 3 }, (_, i) => LIVE.slice(0, i + 4)).filter((p) => !p.endsWith(' '));
const tokens = (s) => s.split(/\s+/).filter((t) => t.length >= 4);

// The code fixture is six digits, and six digits also occur inside the millisecond timestamps (and the recording
// ids made from them) that the recorder itself writes: a recording started at ...4839205 contains "483920" 158 times
// with nothing typed stored. A run of exactly 13 digits whose value lies
// in this run's own time window is such a timestamp, not typed text, and is blanked before an all-digit fixture is
// looked for. The same digits anywhere else still count; the self-check below proves that on every run.
const RUN_FROM = Date.now() - 60000;
const epochFree = (hay, from = RUN_FROM, to = Date.now() + 60000) =>
  hay.replace(/\d+/g, (run) => (run.length === 13 && +run >= from && +run <= to ? '<epoch>' : run));
function found(hay, list, window = []) {
  let digitsHay = null;
  return list.filter(([, v]) => [v, ...tokens(v)].some((t) => (/^\d+$/.test(t) ? (digitsHay ??= epochFree(hay, ...window)) : hay).includes(t))).map(([k]) => k);
}

let PORT = 0;
const at = (h, p) => 'http://' + h + '.localhost:' + PORT + p;
const form = () => '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Account form</title>' +
  '<style>body{font:15px/1.5 system-ui,sans-serif;padding:24px 40px}label{display:block;margin:10px 0}input,textarea,[contenteditable]{font:inherit;padding:5px 8px;width:320px;border:1px solid #999;min-height:1.5em}</style></head><body>' +
  '<form method="post" action="' + at('echo', '/post') + '">' +
  '<label>Your name <input name="custname" id="sync"></label>' +
  '<label>Notes <textarea name="notes" id="ta">' + DRAFT + '</textarea></label>' +
  '<div id="ed-label">Message</div><div id="ed" contenteditable="true" aria-labelledby="ed-label"></div>' +
  '<label for="field7">Verification code</label><input name="f7" id="field7">' +
  '<label for="field8">Card number</label><input name="f8" id="field8" autocomplete="cc-number">' +
  '<label>Password <input type="password" name="pw" id="pw"></label>' +
  '<label>Nickname <input name="nick" id="live"></label><p>Preview: <output id="preview"></output></p>' +
  '<label>Customer note <textarea name="cnote" id="cnote"></textarea></label><div id="notePreview"></div>' +
  '<label>Delivery instructions <textarea name="comments" id="comments"></textarea></label>' +
  '<button type="button" id="mailbtn" aria-label="Send to ' + MAIL + '">Send to ' + MAIL + '</button> ' +
  '<button id="submit">Continue</button></form>' +
  '<script>const s=document.getElementById("sync");s.addEventListener("input",()=>s.setAttribute("value",s.value));' +
  'const t=document.getElementById("ta");t.addEventListener("input",()=>{t.textContent=t.value;});' +
  'const l=document.getElementById("live"),o=document.getElementById("preview");l.addEventListener("input",()=>{o.textContent="Hi "+l.value;o.title="Signed as "+l.value;});' +
  'const c=document.getElementById("cnote"),cp=document.getElementById("notePreview");c.addEventListener("input",()=>{cp.textContent="Note: "+c.value;});</script></body></html>';
const echo = (f) => '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Welcome</title></head><body style="font:15px system-ui;padding:24px 40px">' +
  '<p>Signed in.</p><button id="hello">Hello ' + f.custname + '</button>' +
  '<pre id="post-echo">' + JSON.stringify({ form: { comments: f.comments } }, null, 2) + '</pre>' +
  '<label>Search Wikipedia <input id="note-q" type="search" autocomplete="off"></label><div id="note-sugg"></div>' +
  '<button id="finish-note" type="button">Finish search</button><a id="note-help" href="/help#getting-started">Open documentation</a>' +
  '<form id="sform" action="/search" method="get"><input name="search" id="q" aria-label="Search the wiki" autocomplete="off"><div id="sugg"></div></form>' +
  '<script>const q=document.getElementById("q"),g=document.getElementById("sugg");q.addEventListener("input",()=>{const e=encodeURIComponent(q.value).replace(/%20/g,"+");' +
  'g.innerHTML="<a id=\\"more\\" href=\\"/w/index.php?title=Special:Search&fulltext=1&search="+e+"\\" data-q=\\""+e+"\\">Search for pages containing</a>";});' +
  `const noteField = document.querySelector('#note-q');
  const renderNoteFooter = (value, delayed) => {
    const a = document.createElement('a');
    a.id = delayed ? 'note-footer-delayed' : 'note-footer';
    a.className = 'cdx-typeahead-search__search-footer';
    a.href = '/w/index.php?title=Special%3ASearch&fulltext=1&search=' + encodeURIComponent(value);
    const query = document.createElement('strong');
    query.className = 'cdx-typeahead-search__search-footer__query';
    query.textContent = value;
    a.append('Search for pages containing ', query);
    document.querySelector('#note-sugg').replaceChildren(a);
  };
  noteField.addEventListener('input', ({ target }) => renderNoteFooter(target.value, false));
  noteField.addEventListener('blur', ({ target }) => {
    const value = target.value;
    if (value) setTimeout(() => renderNoteFooter(value, true), 500);
  });
  </script></body></html>`;
const resultsPage = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Search results - Wiki</title></head><body style="font:15px system-ui;padding:24px 40px"><h1 id="res">Search results</h1><p>No pages matched.</p></body></html>';
const htmlText = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
const liveSearchPage = (mode, resultsUrl) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${resultsUrl ? htmlText(resultsUrl) : 'Directory search'}</title>
  <form action="/${mode}/results" method="get">
    <label>Search directory <input name="query" type="search" autocomplete="off"></label>
    <button>Search</button>
  </form>
  <output>${resultsUrl ? 'Search results' : 'Search directory'}</output><div id="suggestions"></div>
  <script>
    window.liveUpdates = [];
    const input = document.querySelector('input');
    input.addEventListener('input', () => {
      const params = new URLSearchParams({ query: input.value });
      const url = new URL('/${mode}/live?' + params, location.origin);
      document.title = ${JSON.stringify(mode)} === 'submitted' ? input.value + ' — Directory search' : url.href;
      history.replaceState(null, '', url);
      const suggestion = document.createElement('a');
      suggestion.href = '/${mode}/results?' + params;
      suggestion.textContent = 'See matching entries';
      document.querySelector('#suggestions').replaceChildren(suggestion);
      window.liveUpdates.push({ query: new URL(location.href).searchParams.get('query'), title: document.title });
    });
  </script></html>`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const host = (req.headers.host || '').split(':')[0];
  const html = (s) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(s); };
  if (host.startsWith('forms.') && u.pathname === '/form') return html(form());
  if (host.startsWith('echo.') && u.pathname === '/search') return html(resultsPage);
  if (host.startsWith('search.')) {
    const route = /^\/(submitted|uncommitted)\/(?:live|results)$/.exec(u.pathname);
    if (route) return html(liveSearchPage(route[1], u.pathname.endsWith('/results') ? at('search', req.url) : null));
  }
  if (host.startsWith('suggest.')) return html(autocompletePage);
  if (host.startsWith('echo.') && u.pathname === '/post' && req.method === 'POST') {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => html(echo(Object.fromEntries(new URLSearchParams(body)))));
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
PORT = server.address().port;

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? ' · ' + String(detail).slice(0, 500) : '')); };
const pause = (ms = 600) => new Promise((r) => setTimeout(r, ms));

// Self-check of the timestamp exemption, with a fixed window around a timestamp that contains the code's digits.
{
  const W = [1796964839000, 1796964840000];
  const code = [['OTP', OTP]];
  const hit = (hay) => found(hay, code, W).length === 1;
  const stamp = '1796964839205';
  check('self-check: the fixture timestamp contains the code digits', stamp.includes(OTP) && stamp.length === 13);
  check('self-check: the code digits inside a timestamp or recording id of this run are not a leak',
    !hit(JSON.stringify({ startedAt: +stamp, id: 's' + stamp, key: 'abxEnd-s' + stamp, t: stamp + '.25' })));
  check('self-check: the code alone is a leak', hit('{"value":"' + OTP + '"}') && hit(OTP) && hit('code ' + OTP + ' sent'));
  check('self-check: the code beside a timestamp of this run is still a leak', hit(JSON.stringify({ ts: +stamp, text: OTP })) && hit(stamp + ' ' + OTP));
  check('self-check: the code inside a 13-digit number from outside this run is a leak', hit('{"ts":1004839200000}') && hit('{"n":2796964839205}'));
  check('self-check: the code inside a 12- or 14-digit number is a leak', hit('{"n":179696483920}') && hit('{"n":17969648392055}') && hit('x' + stamp + '9'));
  check('self-check: other fixtures are untouched by the exemption', found('pw ' + PASS + ' card ' + CARD, [['PASS', PASS], ['CARD', CARD]], W).length === 2 && found(stamp, [['CARD', CARD]], W).length === 0);
}

function* strings(value, key = '') {
  if (typeof value === 'string') yield { key, value };
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) yield* strings(v, k);
  }
}

function* domNodes(node) {
  if (!node) return;
  yield node;
  for (const child of node.childNodes || []) yield* domNodes(child);
}

function* domEntries(chunks) {
  function* subtree(pageId, parentId, node) {
    if (!node) return;
    yield { pageId, parentId, node };
    for (const child of node.childNodes || []) yield* subtree(pageId, node.id, child);
  }
  for (const { pageId, events } of chunks) {
    for (const { type, data } of events) {
      if (type === 2) yield* subtree(pageId, null, data.node);
      if (type === 3 && data.source === 0) {
        for (const { parentId, node } of data.adds) yield* subtree(pageId, parentId, node);
      }
    }
  }
}

function canonicalUrlText(href) {
  let value = href || '';
  for (let i = 0; i < 3; i++) {
    value = value.replaceAll('+', ' ');
    try { value = decodeURIComponent(value); } catch { break; }
  }
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('_', ' ');
}

function checkAutocompleteBytes(tag, chunks, steps) {
  const paths = { snapshot: new Map(), subtree: new Map(), mutation: new Map() };
  const nodeIds = new Map();
  const collect = (map, kind, href) => {
    if (!map.has(kind)) map.set(kind, []);
    map.get(kind).push(href);
  };
  for (const { pageId, events } of chunks) {
    for (const { type, data } of events) {
      const mutation = type === 3 && data.source === 0;
      const roots = type === 2 ? [data.node] : mutation ? data.adds.map(({ node }) => node) : [];
      for (const node of roots.flatMap((root) => [...domNodes(root)])) {
        if (node.tagName !== 'a') continue;
        const attrs = node.attributes || {};
        const kind = attrs.id?.match(/^(?:link|insert)-(.+)$/)?.[1];
        if (!Object.hasOwn(suggestions, kind)) continue;
        nodeIds.set(`${pageId}:${node.id}`, kind);
        if (attrs['data-revision'] !== 'live') continue;
        if (type === 2) collect(paths.snapshot, kind, attrs.href);
        else if (attrs.id.startsWith('insert-')) collect(paths.subtree, kind, attrs.href);
      }
      if (!mutation) continue;
      for (const { id, attributes } of data.attributes) {
        const kind = nodeIds.get(`${pageId}:${id}`);
        if (kind && (Object.hasOwn(attributes, 'href') || attributes['data-revision'] === 'live')) {
          collect(paths.mutation, kind, attributes.href);
        }
      }
    }
  }
  for (const [kind, { query }] of Object.entries(suggestions)) {
    const normalized = canonicalUrlText(query);
    const candidates = [normalized, ...normalized.split(' ')];
    for (const [ingress, map] of Object.entries(paths)) {
      const hrefs = map.get(kind) || [];
      const hits = candidates.filter((word) => hrefs.some((href) => canonicalUrlText(href).includes(word)));
      check(`${tag} setup: ${kind} reached ${ingress}`, hrefs.length > 0);
      check(`${tag}: ${kind} ${ingress} href contains neither the query nor its words`,
        hits.length === 0, hits.join(' | '));
    }
    const hits = candidates.filter((word) => [...strings(chunks)].some(({ key, value }) =>
      key === 'href' && canonicalUrlText(value).includes(word)));
    check(`${tag}: no ${kind} query or words in any recorded href`, hits.length === 0, hits.join(' | '));
  }
  for (const [url, title] of projectRoutes) {
    check(`${tag}: ordinary SPA step preserves ${url} and its title`,
      steps.some((step) => step.kind === 'spa' && step.url === at('suggest', url) && step.title === title));
  }
}

// Outside Strict a finished search is stored as the page showed it. One that is still being typed is not.
function checkSearchBytes(tag, data, strict) {
  const fields = [...strings(data)];
  for (const [mode, query] of Object.entries(SEARCHES)) {
    const candidates = [...prefixes(query), ...tokens(query)].flatMap(encoded).sort((a, b) => b.length - a.length);
    const matches = (value) => typeof value === 'string' && candidates.find((p) => value.includes(p));
    const hits = fields.flatMap(({ key, value }) => {
      const match = matches(value);
      return match ? [key + ': ' + match] : [];
    });
    const routes = [['spa', `/${mode}/live`], ...(mode === 'submitted' ? [['nav', '/submitted/results']] : [])];
    for (const [kind, route] of routes) {
      const steps = (data.steps || []).filter((step) =>
        step.kind === kind && step.label === `Went to search.localhost${route}`);
      for (const key of ['url', 'title']) {
        if (!strict && kind === 'nav') {
          check(`${tag}: ${kind} ${route} has the query in its ${key} as the page showed it`, steps.length > 0 && steps.every((step) => encoded(query).some((form) => step[key].includes(form))), steps.map((step) => step[key]).join(' | '));
          continue;
        }
        const leaks = [...new Set(steps.map((step) => matches(step[key])).filter(Boolean))];
        check(`${tag}: ${kind} ${route} preserves a navigation step without leaking the query in its ${key}`,
          steps.length > 0 && leaks.length === 0, leaks.join(' | ') || `${steps.length} matching step(s)`);
      }
    }
    if (strict || mode === 'uncommitted') check(`${tag}: ${mode} live search leaks no 4+ character prefix, word or encoded query in any field`,
      hits.length === 0, [...new Set(hits)].slice(-12).join(' | '));
  }
}

const noteWindows = [...new Set([
  ...Array.from({ length: Math.floor((DEPLOY4_NOTE.length - 24) / 4) + 1 }, (_, i) => DEPLOY4_NOTE.slice(i * 4, i * 4 + 24)),
  ...fragments(DEPLOY4_NOTE), 'Tessaract', 'Marrowgate', 'Cobblewick', 'purple umbrella',
])].map((s) => [s, encoded(s)]);
const isPostEcho = (s) => s.startsWith('{\n  "form": {\n    "comments": "');
const withoutPostEcho = (data, strict) => JSON.stringify(data, (key, value) =>
  !strict && key === 'textContent' && typeof value === 'string' && isPostEcho(value) ? '' : value);
const outsideInputs = (data, strict) => strict ? data : JSON.parse(JSON.stringify(data, (key, value) =>
  key === 'data' && value?.source === 5 && typeof value.text === 'string' ? { ...value, text: '' } : value));
const decodeChunks = (rows) => rows.map(({ z, ...row }) => ({ ...row, events: JSON.parse(z) }));
function checkDeploy4Bytes(tag, chunks, strict) {
  const fields = [...strings(chunks)];
  function* postText(node) {
    if (!node || typeof node !== 'object') return;
    if (node.tagName === 'pre' && node.attributes?.id === 'post-echo') {
      yield* [...strings(node.childNodes)].filter(({ key }) => key === 'textContent');
    } else for (const child of Object.values(node)) yield* postText(child);
  }
  const post = [...postText(chunks)];
  const entries = [...domEntries(chunks)];
  const children = ({ pageId, node }) => entries.filter((e) => e.pageId === pageId && e.parentId === node.id);
  const footerNodes = (id) => entries.filter(({ node }) => node.tagName === 'a' && node.attributes?.id === id);
  const hrefs = (nodes) => nodes.flatMap(({ node }) => [...strings(node.attributes)].filter(({ key }) => key === 'href'));
  const footer = footerNodes('note-footer');
  const delayedFooter = footerNodes('note-footer-delayed');
  const delayedQuery = delayedFooter.flatMap(children).filter(({ node }) =>
    node.tagName === 'strong' && node.attributes?.class === 'cdx-typeahead-search__search-footer__query');
  const delayedText = delayedQuery.flatMap(children).flatMap(({ node }) => [...strings(node)].filter(({ key }) => key === 'textContent'));
  const noteHits = (fields) => noteWindows.filter(([, forms]) => fields.some(({ value }) => forms.some((s) => value.includes(s)))).map(([s]) => s);
  const summary = (hits) => hits.length ? `${hits.length} matches; ${hits.slice(-7).join(' | ')}` : '';
  check(`${tag} setup: captured both the wiki footer and the httpbin-style POST echo`,
    footer.length > 0 && post.length > 0, `${footer.length} footer node(s), ${post.length} POST echo text node(s)`);
  check(`${tag} setup: captured the reinserted footer and its strong query node after commit`,
    delayedFooter.length > 0 && delayedQuery.length > 0);
  const controls = (id, label, pathname) => entries.filter(({ node }) =>
    node.attributes?.id === id && (!pathname || node.attributes.href?.endsWith(pathname)))
    .some((entry) => children(entry).some(({ node }) => node.textContent === label));
  check(`${tag}: unrelated documentation link and search button label survive`,
    controls('note-help', 'Open documentation', '/help#getting-started') && controls('finish-note', 'Finish search'));
  const links = noteHits(hrefs(footer));
  const delayedLinks = noteHits(hrefs(delayedFooter));
  const delayedWords = noteHits(delayedText);
  const text = noteHits(fields.filter(({ key, value }) => (key === 'textContent' || key === 'value') && !isPostEcho(value)));
  const echoed = noteHits(post);
  check(`${tag}: Deploy 4 wiki footer href has no note tail markers or windows`, links.length === 0, summary(links));
  check(`${tag}: delayed wiki footer href has no note tail markers or windows`, delayedLinks.length === 0, summary(delayedLinks));
  if (!strict) check(`${tag}: the delayed wiki footer has the note as the page showed it`, delayedText.some(({ value }) => value === DEPLOY4_NOTE), summary(delayedWords));
  else check(`${tag}: delayed wiki footer strong query text has no note tail markers or windows`,
    delayedWords.length === 0,
    delayedText.some(({ value }) => value === DEPLOY4_NOTE) ? 'contains the exact 731-character note' : summary(delayedWords));
  if (strict) check(`${tag}: Deploy 4 wiki footer and other DOM text have no note tail markers or windows`, text.length === 0, summary(text));
  check(`${tag}: Deploy 4 POST echo ${strict ? 'has no note tail markers or windows' : 'retains the documented plain-text echo'}`,
    strict ? echoed.length === 0 : post.some(({ value }) => JSON.parse(value).form.comments === DEPLOY4_NOTE), summary(echoed));
}

// every store of the extension's database, raw: gzip fields decoded, records grouped by store
async function dumpAll() {
  const open = () => new Promise((res, rej) => { const r = indexedDB.open('afr'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const db = await open();
  const gunzip = async (u8) => { try { return await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'))).text(); } catch (e) { return new TextDecoder().decode(u8); } };
  const walk = async (v) => {
    if (v instanceof Blob) return walk(new Uint8Array(await v.arrayBuffer()));
    if (v instanceof ArrayBuffer) return walk(new Uint8Array(v));
    if (ArrayBuffer.isView(v)) return gunzip(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    if (Array.isArray(v)) { const a = []; for (const x of v) a.push(await walk(x)); return a; }
    if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = await walk(v[k]); return o; }
    return v;
  };
  const stores = {};
  // a row that points into its recording's file (f) instead of holding its bytes: the bytes are read from there
  const { readSafeBytes } = await import('/safe/files.js');
  for (const name of db.objectStoreNames) {
    const recs = await new Promise((res) => { const r = db.transaction(name).objectStore(name).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => res([]); });
    if (name === 'chunks2' || name === 'blobs') for (const row of recs) if (!row.z && !row.p && Array.isArray(row.f)) row.z = await readSafeBytes(row.sessionId, row.f);
    stores[name] = await walk(recs);
  }
  db.close();
  stores['chrome.storage.local'] = await chrome.storage.local.get(null);
  return JSON.stringify(stores);
}

async function run(strict) {
  const tag = strict ? 'strict' : 'default';
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-bytes-prof-'));
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1920,1080', '--screen-info={0,0 1920x1080}'],
  });
  const errors = [];
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const E = (p) => 'chrome-extension://' + new URL(sw.url()).host + '/' + p;
  await pause(800);
  for (const p of ctx.pages()) if (p.url().includes('library.html')) await p.close();
  const ctl = await ctx.newPage();
  await ctl.goto(E('settings.html'));
  await ctl.evaluate(async (strict) => { const k = 'abxSettings'; const cur = (await chrome.storage.local.get(k))[k] || {}; await chrome.storage.local.set({ [k]: { ...cur, strictPrivacy: strict } }); }, strict);
  await pause(300);
  const F = await ctx.newPage();
  F.on('pageerror', (e) => errors.push(e.message));
  await F.goto(at('forms', '/form'));
  await ctl.evaluate(() => chrome.runtime.sendMessage({ cmd: 'start' }));
  await pause(2200);
  await F.bringToFront(); await pause(400);
  await F.click('#sync'); await F.keyboard.type(NAME, { delay: 20 });
  await F.click('#ta'); await F.keyboard.press('End'); await F.keyboard.type(' ' + NOTE, { delay: 15 });
  await F.click('#ed'); await F.keyboard.type(MSG, { delay: 15 });
  await F.click('#field7'); await F.keyboard.type(OTP, { delay: 20 });
  await F.click('#field8'); await F.keyboard.type(CARD, { delay: 10 });
  await F.click('#pw'); await F.keyboard.type(PASS, { delay: 10 });
  // a live preview: the page shows the field's text as each character is typed (before the field is left)
  await F.click('#live'); await F.keyboard.type(LIVE, { delay: 60 });
  await pause(700);
  const previewShown = await F.evaluate(() => document.getElementById('preview').textContent);
  check(tag + ' setup: the page showed the nickname live while it was typed', previewShown === 'Hi ' + LIVE, previewShown);
  // long notes pasted into a previewed field (a paste fires one input event with the whole text)
  await F.click('#cnote');
  for (const note of [NOTE700, NOTE5K]) {
    await F.evaluate((v) => { const c = document.getElementById('cnote'); c.value = v; c.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' })); }, note);
    await pause(900);
  }
  const notePreview = await F.evaluate(() => document.getElementById('notePreview').textContent.length);
  check(tag + ' setup: the page previewed the 700- and 5,000-character notes', notePreview === NOTE5K.length + 6, notePreview + ' characters');
  await F.click('#mailbtn'); await pause(500);
  const valueAttr = await F.evaluate(() => document.getElementById('sync').getAttribute('value'));
  check(tag + ' setup: the page copies the typed name into the value attribute', valueAttr === NAME, valueAttr);
  await F.locator('#comments').fill(DEPLOY4_NOTE);
  await Promise.all([F.waitForNavigation(), F.click('#submit')]);
  await pause(1500);
  check(tag + ' setup: POST response contains the exact Deploy 4 note',
    DEPLOY4_NOTE.length === 729 && JSON.parse(await F.locator('#post-echo').textContent()).form.comments === DEPLOY4_NOTE);
  await F.click('#hello'); await pause(1200);
  await F.locator('#note-q').fill(DEPLOY4_NOTE);
  const footer = F.locator('#note-footer');
  check(tag + ' setup: Wiki footer mirrors the exact Deploy 4 note in href and text',
    new URL(await footer.getAttribute('href'), F.url()).searchParams.get('search') === DEPLOY4_NOTE &&
    await footer.textContent() === 'Search for pages containing ' + DEPLOY4_NOTE);
  await pause(1000);
  await F.locator('#finish-note').click();
  const delayedFooter = F.locator('#note-footer-delayed');
  await delayedFooter.waitFor();
  check(tag + ' setup: Wiki footer reinserted the exact note after the field lost focus',
    !(await F.locator('#note-q').evaluate((field) => document.activeElement === field)) &&
    new URL(await delayedFooter.getAttribute('href'), F.url()).searchParams.get('search') === DEPLOY4_NOTE &&
    await delayedFooter.locator('strong').textContent() === DEPLOY4_NOTE);
  await pause(750);
  // the search: typed character by character (the suggestion link updates each time), then submitted by GET
  await F.click('#q'); await F.keyboard.type(QUERY, { delay: 30 });
  await pause(500);
  const sugg = await F.evaluate(() => document.getElementById('more') && document.getElementById('more').getAttribute('href'));
  check(tag + ' setup: the suggestion link carries the encoded query on the page', !!sugg && sugg.includes('zq.offview.test%40example.net'), sugg);
  await Promise.all([F.waitForNavigation(), F.keyboard.press('Enter')]);
  await pause(1500);
  check(tag + ' setup: the results address carries the query', F.url().includes('search=Zebulon+Quarterfield'), F.url());
  await F.click('#res'); await pause(1200);
  await F.goto(at('suggest', '/'));
  await pause(1000);
  for (const [url, title] of projectRoutes) {
    await F.evaluate(([url, title]) => { document.title = title; history.pushState(null, '', url); }, [url, title]);
    await pause(1650);
  }
  const projectSearch = F.getByRole('textbox', { name: 'Search projects' });
  for (const [kind, { query, path }] of Object.entries(suggestions)) {
    await projectSearch.evaluate((field, kind) => { field.dataset.kind = kind; }, kind);
    await projectSearch.fill(query);
    await pause(380);
    const destinations = await F.locator(`#link-${kind}, #insert-${kind}`).evaluateAll((links) =>
      links.map(({ href }) => href));
    check(`${tag} setup: ${kind} mutation, insertion and SPA destination carry the pinned variant`,
      destinations.length === 2 && destinations.every((href) => href === at('suggest', path)) &&
      F.url() === at('suggest', path) && await F.title() === 'Search result ' + query);
    await F.evaluate(() => document.dispatchEvent(new Event('resume')));
    await F.getByRole('button', { name: 'Close suggestions' }).click();
    await pause(350);
  }
  for (const [mode, query] of Object.entries(SEARCHES)) {
    await F.goto(at('search', `/${mode}/live`));
    await pause(1000);
    const input = F.getByRole('searchbox', { name: 'Search directory' });
    await input.pressSequentially(query, { delay: 85 });
    const audits = await F.evaluate(() => window.liveUpdates);
    const expected = [...query].map((_, i) => [...query].slice(0, i + 1).join(''));
    const expectedTitle = (q) => mode === 'submitted' ? q.trimEnd() + ' — Directory search'
      : at('search', `/${mode}/live?` + new URLSearchParams({ query: q }));
    check(`${tag} setup: ${mode} search updates address and title on every keystroke`,
      audits.length === expected.length && expected.every((p, i) => audits[i].query === p && audits[i].title === expectedTitle(p)),
      `${audits.length}/${expected.length} input updates`);
    await pause(750);
    if (mode === 'submitted') {
      await Promise.all([F.waitForNavigation(), input.press('Enter')]);
      check(`${tag} setup: submitted live-search query reaches the GET results URL and URL-shaped title`,
        new URL(F.url()).pathname === '/submitted/results' && new URL(F.url()).searchParams.get('query') === query &&
        await F.title() === F.url());
      await pause(1000);
    } else {
      check(`${tag} setup: uncommitted live-search field is still focused at stop`,
        await input.evaluate((el) => document.activeElement === el) && new URL(F.url()).pathname === '/uncommitted/live');
    }
  }
  const viewerP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('viewer.html'), timeout: 20000 }).catch(() => null);
  await ctl.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop' }));
  await viewerP; await pause(2500);
  // every store of the database and every record of every recording file (journal, data segments, sealed files)
  const data = { ...JSON.parse(await ctl.evaluate(dumpAll)), recordingFiles: await ctl.evaluate(safeFilesInPage) };
  const dump = JSON.stringify(data);
  fs.writeFileSync(path.join(out, 'stored-' + tag + '.json'), dump);
  check(tag + ' setup: the recording files were read as well', data.recordingFiles.some((f) => f.records.some((x) => x.header.t === 'chunk' && x.text)) && data.recordingFiles.every((f) => !f.damaged),
    data.recordingFiles.length + ' files, ' + data.recordingFiles.reduce((a, f) => a + f.records.length, 0) + ' records');
  // decoded: chunk bytes as parsed events, in the database rows and in the recording files alike
  const decoded = {
    ...data, chunks2: decodeChunks(data.chunks2 || []),
    recordingFiles: data.recordingFiles.map((f) => ({ ...f, records: f.records.map((x) => (x.header.t === 'chunk' && x.text ? { header: x.header, events: JSON.parse(x.text) } : x)) })),
  };
  const steps = JSON.stringify(data.steps || []);
  check(tag + ' setup: the recording has chunks and steps', ((data.chunks2 || []).length + (data.chunks || []).length) > 0 && (data.steps || []).length > 3, (data.chunks2 || []).length + ' chunks, ' + (data.steps || []).length + ' steps');
  check(tag + ' setup: the greeting was clicked', /Clicked/.test(steps) && /hello|\[typed\]/i.test(steps), (data.steps || []).map((s) => s.label).join(' | '));
  // the stored text with the echo page's own events taken out (strict off: its DOM text is page content)
  const echoPages = new Set();
  for (const c of data.chunks2 || []) if (typeof c.z === 'string' && /"href":"http:\/\/echo\.localhost/.test(c.z)) echoPages.add(c.pageId);
  const withoutEcho = JSON.stringify(Object.assign({}, data, {
    chunks2: (data.chunks2 || []).filter((c) => !echoPages.has(c.pageId)),
    recordingFiles: data.recordingFiles.map((f) => ({ ...f, records: f.records.filter((x) => x.header.t !== 'chunk' || !echoPages.has(x.header.v.pageId)) })),
  }));
  const echoText = withoutPostEcho(outsideInputs(decoded.chunks2.filter((c) => echoPages.has(c.pageId)), strict), strict);
  check(tag + ' setup: the echo page was recorded', echoPages.size > 0 && echoText.length > 200, echoPages.size + ' page(s)');
  const all = Object.entries(TYPED);
  const excluded = all.filter(([key]) => strict || key === 'PASS' || key === 'CARD');
  check(tag + ': protected values are absent from stored bytes (echo page aside)', found(withoutEcho, excluded).length === 0, found(withoutEcho, excluded).join(','));
  if (!strict) for (const [key, value] of all.filter(entry => !excluded.includes(entry))) check(`${tag}: original ${key} stored`, withoutEcho.includes(value));
  const kept = all.filter(([k]) => strict ? k !== 'NAME' : ['OTP', 'CARD', 'PASS'].includes(k));
  check(tag + (strict ? ': on the echo page, nothing typed other than the greeting itself' : ': on the echo page, no code, card or password'), found(echoText, kept).length === 0, found(echoText, kept).join(','));
  check(tag + (strict ? ': step labels never carry the typed name (the greeting step says [typed])' : ': the greeting step has the typed name as the page showed it'), strict ? !steps.includes('Quillon') && !steps.includes('Verbatimova') && steps.includes('[typed]') : steps.includes('Quillon Verbatimova'), (data.steps || []).filter((s) => /hello/i.test(s.label || '')).map((s) => s.label).join(' | '));
  // the code and card fields were never hashed: no tag of theirs is in the session's tag set
  const tagsOf = await ctl.evaluate(async ({ OTP, CARD }) => {
    await import('./shared/detect.js');
    const { openDB, get, getAll } = await import('./db.js');
    const st = await openDB();
    const ss = await getAll(st, 'sessions');
    const s = ss[ss.length - 1]; const t = s && s.typed;
    const key = s && await get(st, 'abxEchoKeys', s.id);
    if (!t || Object.hasOwn(t, 'key') || !key) return { n: -1 };
    const h = new Set(t.h || []);
    // every set of tags carries one marker of the tag format, the same for any value: it says nothing of a value
    const both = (v) => ['', 'n:', 'r:'].flatMap((only) => ABX.detect.typedHashes(key, v, { only })), marker = new Set(both('some other value'));
    const own = (v) => both(v).filter((x) => h.has(x) && !marker.has(x)).length;
    return { n: h.size, otp: own(OTP), card: own(CARD) };
  }, { OTP, CARD });
  check(tag + ': code and card fields were never hashed', tagsOf.n > 0 && tagsOf.otp === 0 && tagsOf.card === 0, JSON.stringify(tagsOf));
  const livePrefixesIn = (hay) => LIVE_PREFIXES.filter((p) => hay.includes(p));
  check(tag + ': live preview follows capture mode', strict ? livePrefixesIn(dump).length === 0 : dump.includes('Hi ' + LIVE));
  const noteFrags = (hay) => [['700', NOTE700], ['5000', NOTE5K]].flatMap(([k, n]) => fragments(n).filter((f) => hay.includes(f)).map((f) => k + ':' + f.slice(0, 12)));
  check(tag + ': long previewed notes (700 and 5,000 characters) follow capture mode', strict ? noteFrags(dump).length === 0 : [NOTE700, NOTE5K].every(note => dump.includes('Note: ' + note)));
  const queryIn = (hay) => QUERY_FORMS.filter((f) => hay.includes(f));
  const other = outsideInputs(decoded, strict);
  const queryDump = withoutPostEcho(other, strict);
  if (!strict) check(tag + ': the GET search is in the results address as the page showed it', queryDump.includes('Zebulon+Quarterfield+zq.offview.test%40example.net'), queryIn(queryDump).join(' | '));
  else check(tag + ': the GET search (suggestion href, results address, tab URL and title, steps): no plain, percent- or plus-encoded form of the query stored', queryIn(queryDump).length === 0, queryIn(queryDump).join(' | '));
  checkSearchBytes(tag + ' decoded DB', other, strict);
  checkDeploy4Bytes(tag + ' decoded DB', [...(decoded.chunks || []), ...decoded.chunks2], strict);
  checkAutocompleteBytes(tag + ' decoded DB', decoded.chunks2, decoded.steps);
  // the Library's JSON download of the same recording
  const library = await ctx.newPage();
  await library.goto(E('library.html'));
  await library.locator('.sc-more').first().click();
  await library.locator('[data-mact="export"]').click();
  const dl = library.waitForEvent('download');
  await library.getByRole('dialog', { name: 'Export recording JSON?' }).getByRole('button', { name: 'Export JSON' }).click();
  const libJson = fs.readFileSync(await (await dl).path(), 'utf8');
  fs.writeFileSync(path.join(out, 'library-' + tag + '.json'), libJson);
  const exported = JSON.parse(libJson);
  const portable = outsideInputs(exported, strict);
  const libScan = withoutPostEcho(portable, strict);
  const libQuery = queryIn(libScan);
  const libFound = found(libScan, excluded);
  check(tag + ': Library JSON download: protected values absent, and in Strict the queries', libJson.length > 1000 && libFound.length === 0 && (!strict || libQuery.length === 0) &&
    (strict ? livePrefixesIn(libJson).length === 0 && noteFrags(libJson).length === 0 : [NAME, NOTE, MSG, DRAFT, LIVE, NOTE700, NOTE5K, QUERY].every(value => libJson.includes(value))),
    libFound.concat(livePrefixesIn(libJson), noteFrags(libJson), libQuery).join(' | ') || (libJson.length + ' bytes'));
  checkSearchBytes(tag + ' Library JSON', portable, strict);
  checkDeploy4Bytes(tag + ' Library JSON', exported.chunks, strict);
  checkAutocompleteBytes(tag + ' Library JSON', exported.chunks, exported.steps);
  if (strict) {
    check('strict: the typed name is not in the stored bytes at all, the page that shows it back included', found(dump, [['NAME', NAME]]).length === 0, found(dump, [['NAME', NAME]]).join(','));
    check('strict: the email in the button text and its accessibility label is not stored', !dump.includes(MAIL) && !dump.includes('secret.person'), dump.includes(MAIL) ? 'present' : '');
  }
  check(tag + ': no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
}

try {
  await run(false);
  await run(true);
} finally { server.close(); }
const failed = results.filter((r) => !r.ok);
console.log('\n' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed');
process.exit(failed.length ? 1 : 0);
