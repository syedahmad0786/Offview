// Page styles the capture library could not inline (shared/styles.js): the pure parts, the place the stored text
// takes in the replay model, and the facts the rest of the product reads ("styles missing").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/privacy.js';
import '../extension/shared/recorder.js';
import '../extension/shared/detect.js';
import '../extension/shared/sanitize.js';
import '../extension/shared/styles.js';
import { buildSession, buildReplayOverview } from '../extension/core/session.js';
import { sessionHealth, summarizeProblems } from '../extension/core/health.js';
import { CONTENT_FILES } from '../extension/core/inject.js';

const ST = globalThis.ABX.styles;
const P = globalThis.ABX.privacy;
const link = (id, href, extra = {}) => ({ type: 2, tagName: 'link', id, attributes: { rel: 'stylesheet', href, ...extra }, childNodes: [] });
const doc = (...head) => ({ type: 0, id: 1, childNodes: [{ type: 2, tagName: 'html', id: 2, attributes: {}, childNodes: [{ type: 2, tagName: 'head', id: 3, attributes: {}, childNodes: head }] }] });
// stored text for a <link> names the link's node; for an @import, the imported address
const style = (at, text) => ({ type: 5, timestamp: 50, data: { tag: 'abx-style', payload: typeof at === 'number' ? { id: at, href: 'https://scrubbed.test/', _cssText: text } : { href: at, _cssText: text } } });
const headOf = (e) => e.data.node.childNodes[0].childNodes[0].childNodes;

test('the caps are the ones that were decided', () => {
  // far above real pages (a commerce admin adds 50 to 160 stylesheets to one document); reaching one is counted
  assert.equal(ST.SHEET_MAX, 16 * 1024 * 1024);
  assert.equal(ST.DOCUMENT_SHEETS_MAX, 4096);
  assert.equal(ST.RECORDING_MAX, 512 * 1024 * 1024);
  assert.equal(ST.TEXT_CACHE_MAX, 64 * 1024 * 1024);
  assert.equal(ST.ASSET_MAX, 12 * 1024 * 1024);
  assert.equal(ST.DOCUMENT_ASSETS_MAX, 4096);
  assert.equal(ST.ASSETS_RECORDING_MAX, 1024 * 1024 * 1024);
  assert.equal(ST.ASSET_CACHE_MAX, 96 * 1024 * 1024);
  assert.equal(ST.ASSET_TAG, 'abx-asset');
  assert.equal(ST.IMPORT_DEPTH, 2);
  assert.equal(ST.STYLE_TAG, 'abx-style');
});

test('only http and https addresses are ever asked for', () => {
  for (const u of ['http://a.test/x.css', 'https://a.test/x.css?v=1']) assert.equal(ST.isHttp(u), true, u);
  for (const u of ['x.css', '/x.css', '//a.test/x.css', 'data:text/css,a{}', 'blob:https://a.test/1', 'file:///x.css', 'chrome-extension://abc/x.css', 'javascript:1', '', null]) assert.equal(ST.isHttp(u), false, String(u));
});

test('addresses inside fetched text are made absolute against the sheet, data: left alone', () => {
  const out = ST.absolutize('a{background:url(img/a.png)} b{background:url( "../b.png" )} c{background:url(\'/c.png\')} d{background:url(data:image/png;base64,AA==)} @import "x.css"; @import url(y.css) screen;', 'https://cdn.test/css/site.css');
  assert.ok(out.includes('url("https://cdn.test/css/img/a.png")'), out);
  assert.ok(out.includes('url("https://cdn.test/b.png")'), out);
  assert.ok(out.includes('url("https://cdn.test/c.png")'), out);
  assert.ok(out.includes('url("data:image/png;base64,AA==")'), out);
  assert.ok(out.includes('@import url("https://cdn.test/css/x.css")'), out);
  assert.ok(out.includes('@import url("https://cdn.test/css/y.css") screen'), out);
});

// Seen live in Aside: a NASA page's own sheet had "@import url('//fonts.googleapis.com/css?family=...')". The
// address has no scheme, so it was not an http(s) address to the recorder: counted as missing, and never asked for.
test('an @import without a scheme takes the scheme of its sheet, else of the page', () => {
  const written = '//fonts.example.test/css?family=Montserrat:100';
  assert.equal(ST.isHttp(written), false, 'as written it is not an address the recorder asks for');
  assert.equal(ST.importAddress(written, 'https://www.example.test/wp/site.css', 'http://www.example.test/'), 'https:' + written, 'the sheet\'s own scheme');
  assert.equal(ST.importAddress(written, null, 'https://www.example.test/moon/'), 'https:' + written, 'a <style>, or a sheet with no address here: the page\'s');
  assert.equal(ST.importAddress(written, '//cdn.example.test/a.css', 'http://www.example.test/'), 'http:' + written, 'a sheet address without a scheme says nothing');
  assert.ok(ST.isHttp(ST.importAddress(written, null, 'https://www.example.test/')));
  assert.deepEqual(ST.imports(`@import url('${written}');`).map((i) => i.url), [written], 'the key stays the address as written');
  // nothing else changes: other addresses come back as they are, and no scheme is invented
  for (const same of ['https://a.test/1.css', 'http://a.test/1.css', '/local.css', 'local.css', '../up.css', '///odd.css', 'data:text/css,a{}', '']) assert.equal(ST.importAddress(same, 'https://b.test/x.css', 'https://b.test/'), same, same);
  assert.equal(ST.importAddress(written, 'chrome-extension://abc/x.css', 'file:///C:/page.html'), written, 'no http(s) sheet or page: left as it is');
  assert.equal(ST.importAddress(written, undefined, undefined), written);
});

test('@import rules are found in each of their spellings', () => {
  const found = ST.imports('@import url("https://a.test/1.css");@import url(https://a.test/2.css) screen and (min-width: 5px);\n@import \'https://a.test/3.css\';a{color:red}');
  assert.deepEqual(found.map((i) => [i.url, i.media]), [['https://a.test/1.css', ''], ['https://a.test/2.css', 'screen and (min-width: 5px)'], ['https://a.test/3.css', '']]);
  assert.deepEqual(ST.imports('a{color:red}'), []);
});

test('an @import in a comment or after other rules is not one the browser loads', () => {
  const css = '@charset "utf-8";\n@layer base, theme;\n/* @import url("https://a.test/commented.css"); */@import url("https://a.test/live.css") screen;' +
    '@import "https://a.test/last.css";.a{color:red}@import url("https://a.test/late.css");/* unclosed @import "https://a.test/tail.css";';
  assert.deepEqual(ST.imports(css, true).map((i) => [i.url, i.media]), [['https://a.test/live.css', 'screen'], ['https://a.test/last.css', '']]);
  assert.deepEqual(ST.imports(css).map((i) => i.url), ['https://a.test/live.css', 'https://a.test/last.css', 'https://a.test/late.css'], 'text this code wrote keeps leftovers after rules, never commented ones');
  assert.deepEqual(ST.imports('.a{}@import "https://a.test/x.css";', true), []);
  assert.deepEqual(ST.imports('@layer a { .x{} } @import "https://a.test/x.css";', true), [], 'a @layer block is a rule');
  assert.deepEqual(ST.imports('@import "https://a.test/eof.css"', true).map((i) => i.url), ['https://a.test/eof.css'], 'the last rule may end the text without a semicolon');
  const style = { type: 0, childNodes: [{ type: 2, tagName: 'style', id: 2, attributes: {}, childNodes: [{ type: 3, id: 3, isStyle: true, textContent: '/* @import "https://a.test/c.css"; */.y{}@import "https://a.test/after.css";' }] }] };
  assert.deepEqual(ST.pending(style).imports, [], 'a <style> as the page wrote it');
});

test('a known @import is replaced by its text under its conditions; an unknown one is left', () => {
  const texts = { 'https://a.test/1.css': '.one{color:red}', 'https://a.test/2.css': '@import url("https://a.test/1.css");.two{color:blue}' };
  const get = (u) => texts[u] ?? null;
  assert.equal(ST.inlineImports('@import url("https://a.test/1.css");.x{}', get), '.one{color:red}.x{}');
  assert.equal(ST.inlineImports('@import url("https://a.test/1.css") print;', get), '@media print {.one{color:red}}');
  assert.equal(ST.inlineImports('@import url("https://a.test/2.css");', get), '.one{color:red}.two{color:blue}', 'an import inside an import');
  assert.equal(ST.inlineImports('@import url("https://a.test/none.css");.x{}', get), '@import url("https://a.test/none.css");.x{}');
  assert.equal(ST.inlineImports('@import url("https://a.test/1.css") layer(base) supports(display: grid) screen;', get), '@layer base {@supports (display: grid) {@media screen {.one{color:red}}}}');
  assert.equal(ST.inlineImports('@import url("https://a.test/1.css") layer;', get), '@layer {.one{color:red}}');
  assert.equal(ST.inlineImports('@import url("https://a.test/1.css") supports((display: grid) and (gap: 1px));', get), '@supports (display: grid) and (gap: 1px) {.one{color:red}}');
  // a sheet that imports itself ends
  const loop = { 'https://a.test/l.css': '@import url("https://a.test/l.css");.l{}' };
  assert.ok(ST.inlineImports('@import url("https://a.test/l.css");', (u) => loop[u] ?? null).length < 400);
});

test('only a stylesheet is kept: a page, a script or another type served at the address is refused', () => {
  assert.equal(ST.looksLikeCss('.a{color:red}', 'text/css; charset=utf-8'), true);
  assert.equal(ST.looksLikeCss('.a{color:red}', ''), true, 'no type, a stylesheet body');
  assert.equal(ST.looksLikeCss('/* x */\n@import url(a.css);', 'text/plain'), true);
  assert.equal(ST.looksLikeCss('<!doctype html><html><body>Sign in</body></html>', 'text/css'), false, 'a page served as text/css');
  assert.equal(ST.looksLikeCss('<html><head></head></html>', 'text/html'), false);
  assert.equal(ST.looksLikeCss('.a{color:red}', 'text/html'), false, 'a type that is not a stylesheet');
  assert.equal(ST.looksLikeCss('.a{color:red}', 'application/javascript'), false);
  assert.equal(ST.looksLikeCss('{"a":{"b":1}}', 'application/json'), false);
  assert.equal(ST.looksLikeCss('.a{color:red}', 'image/png'), false);
  assert.equal(ST.looksLikeCss('hello there', 'text/plain'), false, 'plain words are not a stylesheet');
  assert.equal(ST.looksLikeCss('', 'text/css'), true, 'an empty stylesheet is a stylesheet');
});

test('pending: the links the library left as an address and the @imports left in inlined text', () => {
  const tree = doc(
    link(10, 'https://cdn.test/a.css'),
    link(11, 'https://cdn.test/p.css', { media: 'PRINT' }),
    { type: 2, tagName: 'link', id: 12, attributes: { _cssText: '.x{}@import url("https://cdn.test/i.css");' }, childNodes: [] },
    { type: 2, tagName: 'link', id: 13, attributes: { rel: 'icon', href: 'https://cdn.test/i.png' }, childNodes: [] },
    { type: 2, tagName: 'link', id: 14, attributes: { rel: 'preload stylesheet', href: 'https://cdn.test/b.css' }, childNodes: [] },
    { type: 2, tagName: 'style', id: 15, attributes: {}, childNodes: [{ type: 3, id: 16, isStyle: true, textContent: '@import url("https://cdn.test/s.css");.y{}' }] },
    { type: 2, tagName: 'p', id: 17, attributes: {}, childNodes: [{ type: 3, id: 18, textContent: '@import url("https://cdn.test/words.css");' }] },
  );
  const found = ST.pending(tree);
  assert.deepEqual(found.links, [{ id: 10, href: 'https://cdn.test/a.css', media: '' }, { id: 11, href: 'https://cdn.test/p.css', media: 'print' }, { id: 14, href: 'https://cdn.test/b.css', media: '' }]);
  assert.deepEqual(found.imports, ['https://cdn.test/i.css', 'https://cdn.test/s.css'], 'page text that only looks like an import is not one');
});

test('replay: stored text takes the place of the address; events are not changed in place', () => {
  const snap = { type: 2, timestamp: 10, data: { node: doc(link(10, 'https://cdn.test/a.css', { media: 'screen' }), link(11, 'https://cdn.test/none.css')) } };
  const add = { type: 3, timestamp: 60, data: { source: 0, adds: [{ parentId: 3, nextId: null, node: link(20, 'https://cdn.test/late.css') }, { parentId: 3, nextId: null, node: { type: 2, tagName: 'p', id: 21, attributes: {}, childNodes: [] } }], removes: [], texts: [], attributes: [] } };
  const other = { type: 3, timestamp: 70, data: { source: 1, positions: [] } };
  const events = [snap, style(10, '.a{color:red}'), add, other, style(20, '.late{color:blue}')];
  const before = JSON.stringify(events);
  const out = ST.applyPageStyles(events);
  assert.equal(JSON.stringify(events), before, 'the stored events are untouched');
  const head = headOf(out[0]);
  assert.deepEqual(head[0].attributes, { media: 'screen', _cssText: '.a{color:red}' }, 'no address is left on a link that has its text');
  assert.deepEqual(head[1].attributes, { rel: 'stylesheet', href: 'https://cdn.test/none.css' }, 'a link without stored text stays as it was');
  assert.equal(head[1], headOf(snap)[1], 'and is the same object');
  assert.equal(out.length, 3, 'the events that carried the text are not handed on');
  assert.deepEqual(out[1].data.adds[0].node.attributes, { _cssText: '.late{color:blue}' }, 'a link added later, its text stored after it');
  assert.equal(out[1].data.adds[1], add.data.adds[1]);
  assert.equal(out[2], other);
  const plain = [snap, add];
  assert.equal(ST.applyPageStyles(plain), plain, 'no stored text: nothing is touched');
});

test('replay: a link is matched by its node, never by its stored address (two sheets can share a scrubbed address)', () => {
  const masked = 'https://cdn.test/css/\u2022\u2022\u2022\u2022/site.css';
  const snap = { type: 2, timestamp: 10, data: { node: doc(link(10, masked), link(11, masked), link(12, masked)) } };
  const out = ST.applyPageStyles([snap, style(10, '.first{}'), style(12, '.third{}'), { type: 5, timestamp: 60, data: { tag: 'abx-style', payload: { href: masked, _cssText: '.by-address{}' } } }]);
  assert.deepEqual(headOf(out[0]).map((n) => n.attributes._cssText ?? n.attributes.href), ['.first{}', masked, '.third{}']);
});

test('replay: an @import left in an inlined sheet or a <style> gets the stored text of that address', () => {
  const tree = doc(
    { type: 2, tagName: 'link', id: 12, attributes: { _cssText: '.x{color:red}@import url("https://cdn.test/i.css");' }, childNodes: [] },
    { type: 2, tagName: 'style', id: 15, attributes: {}, childNodes: [{ type: 3, id: 16, isStyle: true, textContent: '@import url("https://cdn.test/s.css") screen;.y{}' }] },
    link(17, 'https://cdn.test/outer.css'),
  );
  const out = ST.applyPageStyles([{ type: 2, timestamp: 1, data: { node: tree } },
    style('https://cdn.test/i.css', '.i{color:green}'), style('https://cdn.test/s.css', '.s{color:blue}'),
    style(17, '@import url("https://cdn.test/i.css");.o{}')]);
  const head = headOf(out[0]);
  assert.equal(head[0].attributes._cssText, '.x{color:red}.i{color:green}');
  assert.equal(head[1].childNodes[0].textContent, '@media screen {.s{color:blue}}.y{}');
  assert.equal(head[2].attributes._cssText, '.i{color:green}.o{}', 'an import inside stored text');
});

test('the model: text stored for one document is never applied to another load of the page', () => {
  const page = (pageId, t, text) => ({ tabId: 1, pageId, t0: t, t1: t + 100, events: [
    { type: 4, timestamp: t, data: { href: 'https://site.test/', width: 800, height: 600 } },
    { type: 2, timestamp: t + 1, data: { node: doc(link(10, 'https://cdn.test/a.css')) } },
    ...(text ? [style(10, text)].map((e) => ({ ...e, timestamp: t + 20 })) : []),
    { type: 3, timestamp: t + 100, data: { source: 1, positions: [] } },
  ] });
  const m = buildSession({ session: { startedAt: 1000, endedAt: 5000 }, tabs: [{ tabId: 1, status: 'live', stylesMissing: 2, stylesMissingAt: 1500 }],
    chunks: [page('first', 1000, '.a{color:red}'), page('second', 2000, null), page('third', 3000, '.a{color:blue}')], steps: [] });
  const snaps = m.tabs[0].events.filter((e) => e.type === 2).map((e) => headOf(e)[0].attributes);
  assert.deepEqual(snaps, [{ _cssText: '.a{color:red}' }, { rel: 'stylesheet', href: 'https://cdn.test/a.css' }, { _cssText: '.a{color:blue}' }]);
  assert.equal(m.tabs[0].stylesMissing, 2);
  assert.equal(m.tabs[0].stylesMissingAt, 1500);
  const none = buildSession({ session: { startedAt: 1000, endedAt: 5000 }, tabs: [{ tabId: 1, status: 'live' }], chunks: [page('first', 1000, '.a{}')], steps: [] });
  assert.equal('stylesMissing' in none.tabs[0], false);
  const overview = buildReplayOverview({ session: { startedAt: 1000, endedAt: 5000 }, start: 1000, end: 5000, pages: [{ tabId: 1, pageId: 'first', t0: 1000, t1: 1100 }] }, [{ tabId: 1, status: 'live', stylesMissing: 3, stylesMissingAt: 1200 }], []);
  assert.equal(overview.tabs[0].stylesMissing, 3, 'the indexed model says it too');
});

test('stored stylesheet text is a content-addressed blob, like an inlined sheet', () => {
  const { encodeEvents, resolveJson, BLOB_PREFIX } = globalThis.ABX.rec;
  const css = '.a{color:red}'.repeat(20);
  const sent = new Set();
  const first = encodeEvents([style('https://cdn.test/a.css', css)], sent);
  assert.equal(first.blobs.length, 1);
  assert.equal(first.blobs[0].text, css);
  assert.ok(first.json.includes(BLOB_PREFIX.replace('\u0000', '\\u0000')) && !first.json.includes('color:red'));
  const again = encodeEvents([style('https://cdn.test/a.css', css)], sent);
  assert.equal(again.blobs.length, 0, 'sent once per page');
  assert.deepEqual(JSON.parse(resolveJson(first.json, (h) => (h === first.blobs[0].hash ? css : undefined))), [style('https://cdn.test/a.css', css)]);
});

test('scrub: stored text gets what an inlined sheet gets today, which is none, Strict or not', () => {
  const { createSanitizer } = globalThis.ABX.sanitize;
  const css = 'input[value="hunter2 secret"]{color:red} a[href*="token=abc"]{}';
  for (const strict of [false, true]) {
    const s = createSanitizer({ strict, redactText: () => '[redacted]', scrubText: () => '[scrubbed]', scrubLinkText: () => '[scrubbed]', scrubUrl: () => 'https://scrubbed.test/' });
    const inlined = { type: 2, timestamp: 1, data: { node: doc({ type: 2, tagName: 'link', id: 10, attributes: { _cssText: css }, childNodes: [] },
      { type: 2, tagName: 'style', id: 11, attributes: {}, childNodes: [{ type: 3, id: 12, isStyle: true, textContent: css }] },
      { type: 2, tagName: 'p', id: 13, attributes: { title: 'hunter2 secret' }, childNodes: [{ type: 3, id: 14, textContent: 'hunter2 secret' }] }) } };
    s.event(inlined, false);
    assert.equal(headOf(inlined)[2].childNodes[0].textContent, '[scrubbed]', 'page text is scrubbed by the same sanitizer');
    assert.equal(headOf(inlined)[2].attributes.title, strict ? '[redacted]' : '[scrubbed]');
    assert.equal(headOf(inlined)[0].attributes._cssText, css, 'an inlined sheet, strict ' + strict);
    assert.equal(headOf(inlined)[1].childNodes[0].textContent, css, 'a <style>, strict ' + strict);
    const stored = style('https://cdn.test/a.css', css);
    s.event(stored, false);
    assert.equal(stored.data.payload._cssText, css, 'stored text, strict ' + strict);
  }
});

test('the worker\'s memory of fetched text is bounded: the oldest is dropped first', () => {
  const cache = ST.createTextCache(10);
  assert.deepEqual(cache.put('a', 'aaaa'), []);
  assert.deepEqual(cache.put('b', 'bbbb'), []);
  assert.equal(cache.take('a'), 'aaaa', 'reading makes it the newest');
  assert.deepEqual(cache.put('c', 'cccc'), ['b']);
  assert.equal(cache.take('b'), undefined);
  assert.equal(cache.bytes, 8);
  assert.deepEqual(cache.put('big', 'x'.repeat(11)), [], 'a text larger than the whole memory is not kept');
  assert.equal(cache.take('big'), undefined);
  assert.equal(cache.size, 2);
  cache.put('a', 'a');
  assert.equal(cache.bytes, 5, 'a replaced text is counted once');
});

test('"Capture page styles" is on unless it was turned off', () => {
  assert.equal(P.DEFAULT_SETTINGS.captureStyles, true);
  assert.equal(P.withDefaults({}).captureStyles, true);
  assert.equal(P.withDefaults({ captureStyles: 'no' }).captureStyles, true);
  assert.equal(P.withDefaults({ captureStyles: false }).captureStyles, false);
});

test('the recorder gets the styles module before the content script', () => {
  assert.ok(CONTENT_FILES.indexOf('shared/styles.js') > 0 && CONTENT_FILES.indexOf('shared/styles.js') < CONTENT_FILES.indexOf('content.js'));
});

test('health: a tab with missing styles is degraded, never failing, and says so without any address', () => {
  const NOW = 100000;
  const live = (o) => ({ open: true, attached: true, lastHeartbeatAt: NOW - 1000, blank: 'ok', ...o });
  const h = sessionHealth({ sessionId: 's', recording: true, tabs: [live({ tabId: 1, stylesMissing: 2 }), live({ tabId: 2 })] }, NOW);
  assert.equal(h.state, 'degraded');
  assert.deepEqual(h.problems, [{ code: 'styles_missing', tabId: 1, message: 'Some page styles could not be captured.', action: 'Nothing to do; the page may look plain in the recording.' }]);
  assert.equal(h.tabs.find((t) => t.tabId === 1).stylesMissing, 2);
  assert.equal('stylesMissing' in h.tabs.find((t) => t.tabId === 2), false);
  const only = sessionHealth({ sessionId: 's', recording: true, tabs: [live({ tabId: 1, stylesMissing: 1 })] }, NOW);
  assert.equal(only.state, 'degraded', 'the only tab of a recording: still not failing');
  assert.equal(sessionHealth({ sessionId: 's', recording: true, tabs: [live({ tabId: 1 })] }, NOW).state, 'ok');
  const many = sessionHealth({ sessionId: 's', recording: true, tabs: [live({ tabId: 1, stylesMissing: 1 }), live({ tabId: 2, stylesMissing: 4 })] }, NOW);
  assert.equal(summarizeProblems(many)[0].message, 'Some page styles could not be captured in 2 tabs.');
  assert.ok(!/https?:|\.css/.test(JSON.stringify(many)));
});

// ---------- pictures and fonts (the twin of the stylesheet text) ----------
const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const WOFF = 'data:font/woff2;base64,d09GMg==';
const asset = (url, data, ts = 60) => ({ type: 5, timestamp: ts, data: { tag: 'abx-asset', payload: { url, _data: data } } });

test('asset budget: completion charges unique bytes atomically across recordings, including local copies', async () => {
  const a = { assetBytes: ST.ASSETS_RECORDING_MAX - 8 };
  const b = {};
  assert.equal(ST.assetBytes(PNG), 8);
  const charges = await Promise.all(['first-8', 'second-8'].map(async hash => ST.admitAsset([a, b], hash, ST.assetBytes(PNG))));
  assert.deepEqual(charges, [null, 'full']);
  assert.equal(ST.admitAsset([a, b], 'first-8', 8), null);
  assert.equal(ST.admitAsset([b], 'third-9', ST.ASSET_MAX + 1), 'size');
  assert.equal(a.assetBytes, ST.ASSETS_RECORDING_MAX);
  assert.equal(b.assetBytes, 8);
  const response = new Response(new Uint8Array(ST.ASSET_MAX + 1));
  assert.deepEqual(await ST.readAsset(response), { reason: 'size' });
});

test('small pictures are deduplicated blobs and a later checkpoint can resolve the same bytes alone', () => {
  const { encodeEvents, resolveJson, BLOB_PREFIX } = globalThis.ABX.rec;
  const sent = new Set();
  const url = 'https://cdn.test/p.png';
  const first = encodeEvents([asset(url, PNG)], sent);
  assert.equal(first.blobs.length, 1);
  const { hash, text } = first.blobs[0];
  const later = encodeEvents([asset(url, BLOB_PREFIX + hash)], sent);
  assert.equal(later.blobs.length, 0);
  assert.deepEqual(JSON.parse(resolveJson(later.json, key => key === hash ? text : undefined)), [asset(url, PNG)]);
});
const el = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, tagName, id, attributes, childNodes });
const page = (...body) => ({ type: 2, timestamp: 10, data: { node: { type: 0, id: 1, childNodes: [el(2, 'html', {}, [el(3, 'head'), el(4, 'body', {}, body)])] } } });
const bodyOf = (e) => e.data.node.childNodes[0].childNodes[1].childNodes;

test('an address is keyed absolute and without its fragment; only http(s) has a key', () => {
  assert.equal(ST.assetKey('https://cdn.test/a.png#x'), 'https://cdn.test/a.png');
  assert.equal(ST.assetKey('https://cdn.test/a.png?v=2'), 'https://cdn.test/a.png?v=2');
  const base = 'https://fixture.test/watch?token=not-an-asset';
  for (const raw of ['', '   ', '#', '  #poster', null, undefined]) assert.equal(ST.assetKey(raw, base), '', String(raw));
  assert.equal(ST.assetKey('img/poster.png', base), 'https://fixture.test/img/poster.png');
  for (const u of ['data:image/png;base64,AA==', 'blob:https://a.test/1', 'file:///a.png', 'chrome-extension://x/a.png', 'a.png', '', null]) assert.equal(ST.assetKey(u), '', String(u));
});

test('only a picture or a font is kept, told by its first bytes and never by the server\'s word', () => {
  const bytes = (...parts) => Uint8Array.from(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));
  assert.equal(ST.assetType(bytes([0x89], 'PNG\r\n')), 'image/png');
  assert.equal(ST.assetType(bytes([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(ST.assetType(bytes('GIF89a')), 'image/gif');
  assert.equal(ST.assetType(bytes('RIFF', [0, 0, 0, 0], 'WEBP')), 'image/webp');
  assert.equal(ST.assetType(bytes([0, 0, 0, 28], 'ftypavif')), 'image/avif');
  assert.equal(ST.assetType(bytes('wOF2')), 'font/woff2');
  assert.equal(ST.assetType(bytes('wOFF')), 'font/woff');
  assert.equal(ST.assetType(bytes('OTTO')), 'font/otf');
  assert.equal(ST.assetType(bytes([0, 1, 0, 0])), 'font/ttf');
  assert.equal(ST.assetType(bytes('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg">')), 'image/svg+xml');
  for (const other of ['<!doctype html><html>', '<html><svg>', 'body{color:red}', '{"a":1}', 'alert(1)', '%PDF-1.7', '']) assert.equal(ST.assetType(bytes(other)), null, other);
  assert.equal(ST.assetType(null), null);
});

test('replay: a stored picture takes the place of its address in a snapshot, a later node, an attribute change and CSS', () => {
  const full = page(el(5, 'img', { src: 'https://cdn.test/a.png', alt: 'a' }), el(6, 'img', { src: 'https://cdn.test/never-stored.png' }),
    el(7, 'div', { style: 'background: url("https://cdn.test/a.png#top") no-repeat' }), el(8, 'style', { _cssText: '@font-face{font-family:B;src:url(https://cdn.test/b.woff2) format("woff2")}' }));
  const added = { type: 3, timestamp: 70, data: { source: 0, texts: [], removes: [], attributes: [{ id: 6, attributes: { src: 'https://cdn.test/a.png' } }],
    adds: [{ parentId: 4, nextId: null, node: el(9, 'video', { poster: 'https://cdn.test/a.png' }) }] } };
  const rule = { type: 3, timestamp: 80, data: { source: 8, id: 8, adds: [{ rule: '.x{background-image:url(https://cdn.test/a.png)}', index: 1 }] } };
  const events = [full, added, rule, asset('https://cdn.test/a.png', PNG), asset('https://cdn.test/b.woff2', WOFF)];
  const before = JSON.stringify(events);
  const out = ST.applyPageAssets(events);
  assert.equal(JSON.stringify(events), before, 'the stored events are not changed in place');
  assert.equal(out.some((x) => x.type === 5 && x.data.tag === 'abx-asset'), false, 'the events that carried the bytes are not handed on');
  const body = bodyOf(out[0]);
  assert.equal(body[0].attributes.src, PNG);
  assert.equal(body[0].attributes.alt, 'a');
  assert.equal(body[1].attributes.src, 'https://cdn.test/never-stored.png', 'an address the recording has no bytes for stays as it is');
  assert.equal(body[2].attributes.style, 'background: url("' + PNG + '#top") no-repeat');
  assert.equal(body[3].attributes._cssText, '@font-face{font-family:B;src:url("' + WOFF + '") format("woff2")}');
  assert.equal(out[1].data.attributes[0].attributes.src, PNG);
  assert.equal(out[1].data.adds[0].node.attributes.poster, PNG);
  assert.equal(out[2].data.adds[0].rule, '.x{background-image:url("' + PNG + '")}');
});

test('replay: events with no stored picture or font are handed back as they are', () => {
  const events = [page(el(5, 'img', { src: 'https://cdn.test/a.png' }))];
  assert.equal(ST.applyPageAssets(events), events);
  assert.equal(ST.applyPageStyles(events), events);
});

test('replay: a link to a page is never given a picture; only an SVG <image> href is', () => {
  const out = ST.applyPageAssets([page(el(5, 'a', { href: 'https://cdn.test/a.png' }), el(6, 'image', { href: 'https://cdn.test/a.png' })), asset('https://cdn.test/a.png', PNG)]);
  assert.equal(bodyOf(out[0])[0].attributes.href, 'https://cdn.test/a.png');
  assert.equal(bodyOf(out[0])[1].attributes.href, PNG);
});

test('replay: the candidate the browser chose for a srcset or a <picture> is the one shown, at the size the page gave it', () => {
  const full = page(
    el(5, 'img', { src: 'https://cdn.test/small.png', srcset: 'https://cdn.test/small.png 1x, https://cdn.test/big.png 2x', sizes: '100vw' }),
    el(6, 'picture', {}, [el(7, 'source', { srcset: 'https://cdn.test/wide.png', media: '(min-width: 600px)' }), el(8, 'img', { src: 'https://cdn.test/small.png' })]),
    el(9, 'img', { srcset: 'https://cdn.test/big.png 2x', width: '40' }));
  const picks = { type: 5, timestamp: 65, data: { tag: 'abx-asset', payload: { picks: [[5, 'https://cdn.test/big.png', [], 200, 100], [8, 'https://cdn.test/wide.png', [7], 640, 320], [9, 'https://cdn.test/big.png', [], 200, 100], [12, 'https://cdn.test/unknown.png', [], 1, 1]] } } };
  const BIG = 'data:image/png;base64,QklH', WIDE = 'data:image/png;base64,V0lERQ==';
  const out = ST.applyPageAssets([full, picks, asset('https://cdn.test/big.png', BIG, 90), asset('https://cdn.test/wide.png', WIDE, 90)]);
  assert.equal(out.length, 2);
  // in the snapshot: an <img> with a srcset shows the stored candidate, and a <source> that has one keeps it inline
  const body = bodyOf(out[0]);
  assert.equal(body[0].attributes.src, BIG);
  assert.equal('srcset' in body[0].attributes, false);
  assert.equal('sizes' in body[0].attributes, false);
  assert.equal(body[1].childNodes[0].attributes.srcset, WIDE);
  // the pick: an attribute change at the time the browser chose
  assert.equal(out[1].type, 3);
  assert.equal(out[1].timestamp, 65);
  assert.deepEqual(out[1].data.attributes, [
    { id: 5, attributes: { src: BIG, srcset: null, sizes: null, width: '200', height: '100' } },
    { id: 8, attributes: { src: WIDE, srcset: null, sizes: null, width: '640', height: '320' } },
    { id: 7, attributes: { srcset: null } },
    { id: 9, attributes: { src: BIG, srcset: null, sizes: null } },
  ], 'an image the page sized keeps its size; one the recording has no bytes for is left alone');
});

test('"Save pictures and fonts" is on by default, once for settings saved before it, and stays off when switched off', () => {
  assert.equal(P.DEFAULT_SETTINGS.saveImages, true);
  assert.equal(P.withDefaults({}).saveImages, true);
  assert.equal(P.withDefaults(undefined).saveImages, true);
  assert.equal(P.withDefaults({ saveImages: false }).saveImages, false, 'a legacy opt-out stays off');
  assert.equal(P.withDefaults(P.withDefaults({ saveImages: false })).saveImages, false);
  assert.equal(P.withDefaults({ saveImages: false, fidelity: 0 }).saveImages, false);
  assert.equal(P.withDefaults({ saveImages: true }).saveImages, true);
  assert.equal(P.withDefaults({ saveImages: true, fidelity: 1 }).saveImages, true);
  assert.equal(P.withDefaults({ saveImages: false }).fidelity, 1);
  assert.equal(P.withDefaults({ saveImages: false, fidelity: 1 }).saveImages, false, 'switched off since: stays off');
  assert.equal(P.withDefaults(P.withDefaults({ saveImages: false, fidelity: 1 })).saveImages, false);
  assert.equal(P.withDefaults({ fidelity: 1 }).saveImages, true);
});

test('health: a tab with pictures or fonts that could not be saved is degraded, never failing, and says how many without any address', () => {
  const NOW = 100000;
  const live = (o) => ({ open: true, attached: true, lastHeartbeatAt: NOW - 1000, blank: 'ok', ...o });
  const h = sessionHealth({ sessionId: 's', recording: true, tabs: [live({ tabId: 1, assetsMissing: 3 }), live({ tabId: 2 })] }, NOW);
  assert.equal(h.state, 'degraded');
  assert.deepEqual(h.problems, [{ code: 'pictures_missing', tabId: 1, count: 3, message: 'Some pictures or fonts could not be saved.', action: 'Nothing to do; they may need the site’s sign-in, and show as empty boxes in the recording.' }]);
  assert.equal(h.tabs.find((t) => t.tabId === 1).assetsMissing, 3);
  assert.equal('assetsMissing' in h.tabs.find((t) => t.tabId === 2), false);
  assert.doesNotMatch(JSON.stringify(h), /https?:/);
  assert.equal(sessionHealth({ sessionId: 's', recording: true, tabs: [live({ tabId: 1, assetsMissing: 1 })] }, NOW).state, 'degraded', 'the only tab of a recording: still not failing');
  const many = sessionHealth({ sessionId: 's', recording: true, tabs: [live({ tabId: 1, assetsMissing: 1 }), live({ tabId: 2, assetsMissing: 4 })] }, NOW);
  assert.equal(summarizeProblems(many)[0].message, 'Some pictures or fonts could not be saved in 2 tabs.');
  const chunk = (tabId) => ({ tabId, seq: 0, pageId: 'p' + tabId, events: [{ type: 4, timestamp: 1000, data: { href: 'https://site.test/', width: 800, height: 600 } }, { type: 2, timestamp: 1001, data: { node: doc() } }] });
  const m = buildSession({ session: { startedAt: 1000, endedAt: 5000 }, tabs: [{ tabId: 1, status: 'live', assetsMissing: 3 }, { tabId: 2, status: 'live' }], steps: [], chunks: [chunk(1), chunk(2)] });
  assert.equal(m.tabs.find((t) => t.tabId === 1).assetsMissing, 3);
  assert.equal('assetsMissing' in m.tabs.find((t) => t.tabId === 2), false);
});
