// The redacted agent export is a closed projection (no planted string survives anywhere
// in the serialised file, the typed-echo key and tags never leave), and agents cannot loosen privacy settings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter, loosened } from '../extension/agent/router.js';
import { projectDump, projectCss } from '../extension/agent/export.js';
import { fakeDeps } from './agent-fakes.mjs';

const req = (cmd, args) => ({ v: 1, id: 'r1', cmd, args });

// Every string a page, the person or the recorder could put in a recording gets a unique token; the export must
// contain none of them. Each entry names where the token was planted.
function plantedDump() {
  const P = {};
  let n = 0;
  const t = (where) => { const k = 'ZQ' + String(++n).padStart(3, '0') + 'X'; P[k] = where; return k; };
  // numeric data: unique decimals (a hash never contains a dot) planted where pages keep business numbers
  const num = (where) => { const k = String(7000 + (++n)) + '.' + String(4000 + n * 7); P[k] = where; return k; };
  const css = `.${t('class in stylesheet')} .msg::before{content:"${t('CSS content caption')}";color:red}` +
    `#${t('id in stylesheet')}{background:url(https://cdn.example/${t('url() path')}.png);font-family:${t('font name')},sans-serif;width:10px}` +
    `@font-face{font-family:x;src:url(data:font/woff2;base64,${t('font data URL')})}` +
    `@media (${t('media feature')}){p{color:blue}}` +
    `[data-user="${t('attribute selector')}"]{color:red}` +
    `${t('custom element')}-card{display:block;--${t('custom property name')}:4px;animation-name:${t('animation name')}}` +
    `p:${t('unknown pseudo')}{color:red}` +
    `.a{quotes:"${t('quotes')}" "x";grid-template-areas:"${t('grid areas')}"}` +
    `/* ${t('CSS comment')} */ .b{margin:3${t('unit-like word')}}`;
  const dump = {
    format: 'afr-session', version: 2,
    session: {
      id: 's1', name: t('session name'), startedAt: 1000, endedAt: 9000, quality: 'balanced', windowId: 1, tabCount: 1,
      hosts: [{ host: 'mail.example.com', name: t('host display name'), interactions: 1, tabs: 1, favicon: 'data:image/png;base64,' + t('favicon') }],
      settings: { blur: { terms: [t('blur term')] }, exclusions: [t('exclusion') + '.com'], privateSites: [t('private site') + '.com'] },
      blurNodes: [{ tabId: 11, nodeId: 4, text: t('click-to-blur text') }],
      typed: { v: 1, key: t('typed-echo HMAC key'), h: [t('typed tag 1'), t('typed tag 2')] },
      unknownField: t('unknown session field'),
      startedBy: { agent: 'claude', via: 'native' },
    },
    tabs: [{ sessionId: 's1', tabId: 11, windowId: 1, url: 'https://mail.example.com/' + t('tab URL path') + '?q=' + t('tab URL query') + '#' + t('tab URL hash'), title: t('tab title'), favicon: t('tab favicon'), status: 'live', extra: t('unknown tab field') }],
    steps: [
      { sessionId: 's1', tabId: 11, ts: 2000, kind: 'click', label: t('click label'), verb: 'Clicked', target: t('click target'), context: t('click context'), url: 'https://mail.example.com/' + t('step URL path'), title: t('step title') },
      { sessionId: 's1', tabId: 11, ts: 2100, kind: 'nav', label: t('nav label'), url: 'https://mail.example.com/' + t('nav URL path'), title: t('nav title') },
      { sessionId: 's1', tabId: 11, ts: 2200, kind: t('unknown step kind'), label: t('unknown step label') },
    ],
    chunks: [{ tabId: 11, pageId: 'p1', seq: 0, t0: 1000, t1: 3000, events: [
      { type: 4, timestamp: 1000, data: { href: 'https://mail.example.com/' + t('meta href path'), width: 1200, height: 800 } },
      { type: 2, timestamp: 1001, data: { node: { type: 0, id: 1, childNodes: [
        { type: 1, id: 20, name: t('doctype name'), publicId: t('doctype public id'), systemId: t('doctype system id') },
        { type: 2, id: 2, tagName: 'html', attributes: { lang: 'en' }, childNodes: [
          { type: 2, id: 3, tagName: 'style', attributes: { _cssText: css }, childNodes: [{ type: 3, id: 9, textContent: css, isStyle: true }] },
          { type: 2, id: 4, tagName: 'div', attributes: {
            class: t('class attribute') + ' msg', id: t('id attribute'), style: `color:red;background-image:url(${t('inline url')});font-family:${t('inline font')};--${t('inline custom prop')}:1px`,
            title: t('title attribute'), 'aria-label': t('aria-label'), 'data-x': t('data attribute'), href: 'https://x.example/' + t('href'),
            placeholder: t('placeholder'), value: t('value attribute'), name: t('name attribute'), alt: t('alt attribute'), fill: t('fill keyword'),
          }, childNodes: [{ type: 3, id: 5, textContent: 'Dear ' + t('text node') }, { type: 5, id: 6, textContent: t('comment node') }, { type: 4, id: 7, textContent: t('CDATA node') }] },
          { type: 2, id: 8, tagName: 'img', attributes: { src: 'data:image/png;base64,' + t('short data URL'), srcset: t('srcset'), width: '20' }, childNodes: [] },
          { type: 2, id: 10, tagName: 'canvas', attributes: { rr_dataURL: 'data:image/png;base64,' + t('canvas snapshot') }, childNodes: [] },
          { type: 2, id: 11, tagName: t('unknown element') + 'x', attributes: {}, childNodes: [] },
          { type: 2, id: 12, tagName: 'script', attributes: {}, childNodes: [{ type: 3, id: 13, textContent: t('script text') }] },
          { type: 2, id: 14, tagName: 'textarea', attributes: { value: t('textarea value') }, childNodes: [{ type: 3, id: 15, textContent: t('textarea text') }] },
          { type: 9, id: 16, textContent: t('unknown node type') },
          { type: 2, id: 30, tagName: 'meter', attributes: { value: num('meter value'), min: num('meter min'), max: num('meter max (credit limit)'), low: num('meter low'), high: num('meter high'), optimum: num('meter optimum') }, childNodes: [] },
          { type: 2, id: 31, tagName: 'progress', attributes: { value: num('progress value'), max: num('progress max') }, childNodes: [] },
          { type: 2, id: 32, tagName: 'div', attributes: { role: 'progressbar', 'aria-valuenow': num('aria-valuenow'), 'aria-valuemax': num('aria-valuemax'), 'aria-valuetext': t('aria-valuetext'), 'data-amount': num('data-amount') }, childNodes: [] },
          { type: 2, id: 33, tagName: 'input', attributes: { type: 'range', value: num('range value'), min: num('range min'), max: num('range max'), step: num('range step') }, childNodes: [] },
          { type: 2, id: 34, tagName: 'ol', attributes: { start: num('ol start') }, childNodes: [] },
          { type: 2, id: 40, tagName: 'svg', isSVG: true, attributes: { width: '320', height: '120', viewBox: '0 0 ' + num('viewBox width') + ' 120', class: 'chart' }, childNodes: [
            { type: 2, id: 41, tagName: 'path', isSVG: true, attributes: { d: 'M0 0 L' + num('path point 1') + ' ' + num('path point 2') + ' Z', fill: 'red' }, childNodes: [] },
            { type: 2, id: 42, tagName: 'polyline', isSVG: true, attributes: { points: num('polyline x') + ',' + num('polyline y') }, childNodes: [] },
            { type: 2, id: 43, tagName: 'rect', isSVG: true, attributes: { x: num('rect x'), y: '1', width: num('rect width (bar value)'), height: '9' }, childNodes: [] },
            { type: 2, id: 44, tagName: 'g', isSVG: true, attributes: { transform: 'translate(' + num('transform value') + ',0)' }, childNodes: [
              { type: 2, id: 45, tagName: 'circle', isSVG: true, attributes: { cx: num('circle cx'), cy: '3', r: num('circle r') }, childNodes: [] },
              { type: 2, id: 46, tagName: 'text', isSVG: true, attributes: { x: '1' }, childNodes: [{ type: 3, id: 47, textContent: num('svg text value') }] },
            ] },
          ] },
        ] }] }, initialOffset: { left: 0, top: 0 } } },
      { type: 3, timestamp: 1500, data: { source: 0, texts: [{ id: 5, value: t('mutation text') }],
        attributes: [{ id: 41, attributes: { d: 'M' + num('mutated path') + ' 1' } }, { id: 30, attributes: { value: num('mutated meter value') } }, { id: 4, attributes: { title: t('mutation title'), class: t('mutation class'), style: { color: 'red', 'font-family': t('mutation style value'), ['--' + t('mutation custom prop')]: '1px', [t('mutation prop name')]: '1px' }, ['data-' + t('removed attribute name')]: null } }],
        adds: [{ parentId: 40, nextId: null, node: { type: 2, id: 48, tagName: 'path', isSVG: true, attributes: { d: 'M' + num('added path') + ' 0' }, childNodes: [] } },
          { parentId: 2, nextId: null, node: { type: 3, id: 17, textContent: t('added text') } }, { parentId: 2, nextId: null, node: { type: 2, id: 18, tagName: 'a', attributes: { href: t('added href') }, childNodes: [] } }],
        removes: [] } },
      { type: 3, timestamp: 1600, data: { source: 5, id: 14, text: t('input text'), isChecked: false } },
      { type: 3, timestamp: 1610, data: { source: 8, id: 3, adds: [{ rule: `.x{content:"${t('stylesheet rule event')}"}`, index: 0 }] } },
      { type: 3, timestamp: 1620, data: { source: 9, id: 10, type: 0, commands: [{ property: 'fillText', args: [t('canvas fillText')] }] } },
      { type: 3, timestamp: 1630, data: { source: 10, family: t('font event family'), fontSource: t('font event source') } },
      { type: 3, timestamp: 1640, data: { source: 11, level: 'log', payload: [t('console log')] } },
      { type: 3, timestamp: 1650, data: { source: 13, id: 3, set: { property: 'content', value: t('style declaration event') } } },
      { type: 3, timestamp: 1660, data: { source: 99, secret: t('unknown incremental source') } },
      { type: 3, timestamp: 1670, data: { source: 2, type: 2, id: 4, x: 5, y: 6, extra: t('extra field on click') } },
      { type: 5, timestamp: 1700, data: { tag: t('custom event tag'), payload: { text: t('custom event payload') } } },
      { type: 5, timestamp: 1710, data: { tag: 'abx-roi', payload: { x: 1, y: 2, w: 3, h: 4, note: t('roi extra') } } },
      { type: 6, timestamp: 1800, data: { plugin: 'console', payload: t('plugin payload') } },
      { type: 77, timestamp: 1900, data: { anything: t('unknown event type') } },
    ] }],
  };
  return { dump, P };
}

const leaks = (out, P) => Object.entries(P).filter(([k]) => out.includes(k)).map(([k, w]) => w);

test('export projection: no planted string survives anywhere in the serialised file', () => {
  const { dump, P } = plantedDump();
  const out = JSON.stringify(projectDump(dump, { R: null, salt: 'fixed' }));
  assert.deepEqual(leaks(out, P), []);
  assert.ok(Object.keys(P).length >= 80, 'planted ' + Object.keys(P).length + ' strings');
});

test('export projection: the file stays replayable (structure, safe CSS, pointer, input timing)', () => {
  const { dump } = plantedDump();
  const x = projectDump(dump, { salt: 'fixed' });
  assert.equal(x.format, 'afr-session');
  assert.equal(x.session.redacted.projection, 1);
  const ev = x.chunks[0].events;
  assert.deepEqual(ev.map((e) => e.type), [4, 2, 3, 3, 3, 5]);
  assert.equal(ev[0].data.href, 'https://mail.example.com/');
  const html = ev[1].data.node.childNodes.find((c) => c.type === 2);
  const style = html.childNodes[0].childNodes[0].textContent;
  assert.match(style, /\{color:red\}/);
  assert.match(style, /width:10px/);
  assert.doesNotMatch(style, /content|url\(|font-face|\[/);
  const div = html.childNodes[1];
  assert.match(div.attributes.class, /^h[0-9a-z]+ h[0-9a-z]+$/);
  assert.equal(div.attributes.style.startsWith('color:red'), true);
  assert.equal(div.childNodes[0].textContent, '•••• ••••••', 'masked, length and spaces kept');
  assert.equal(html.childNodes.find((c) => c.tagName === 'img').attributes.width, '20');
  assert.deepEqual(html.childNodes.find((c) => c.tagName === 'script').childNodes, []);
  assert.equal(ev[3].data.text, '••••••');
  assert.deepEqual(ev[4].data, { source: 2, type: 2, id: 4, x: 5, y: 6 });
  const mut = ev[2].data;
  const m4 = mut.attributes.find((x) => x.id === 4).attributes;
  assert.deepEqual(mut.attributes, [{ id: 41, attributes: {} }, { id: 30, attributes: {} }, { id: 4, attributes: { class: m4.class, style: { color: 'red', 'font-family': m4.style['font-family'], [Object.keys(m4.style)[2]]: '1px' } } }]);
  assert.deepEqual(mut.texts, [{ id: 5, value: '••••••' }]);
  assert.deepEqual(mut.adds.map((x) => x.node.id), [17, 18], 'nodes added inside an svg are dropped');
  // value-bearing controls keep their element but no numbers; an svg is an empty box of its own size
  assert.deepEqual(html.childNodes.find((c) => c.tagName === 'meter').attributes, {});
  assert.deepEqual(html.childNodes.find((c) => c.tagName === 'input').attributes, { type: 'range' });
  const svg = html.childNodes.find((c) => c.tagName === 'svg');
  assert.deepEqual([svg.attributes.width, svg.attributes.height, svg.childNodes.length, svg.attributes.viewBox], ['320', '120', 0, undefined]);
  assert.match(svg.attributes.style, /background-color:#e5e7eb/);
  assert.deepEqual(x.steps.map((s) => s.label), ['Clicked an item', 'Went to mail.example.com']);
  assert.equal(x.tabs[0].url, 'https://mail.example.com/');
  assert.equal(x.tabs[0].title, 'mail.example.com');
});

test('export projection: class names hash consistently within a file and differently across files', () => {
  const H1 = projectCss('.msg{color:red}', (n) => 'h' + n.length);
  assert.equal(H1, '.h3{color:red}');
  const a = projectDump(plantedDump().dump, { salt: 'one' });
  const b = projectDump(plantedDump().dump, { salt: 'two' });
  const cls = (x) => x.chunks[0].events[1].data.node.childNodes[1].childNodes[1].attributes.class.split(' ')[1];
  assert.notEqual(cls(a), cls(b));
  assert.ok(JSON.stringify(a.chunks[0].events[1]).includes('.' + cls(a) + '::before{color:red}'), 'stylesheet and element share the hash');
});

test('router export: the typed-echo key and tags, blur terms and site lists never leave', async () => {
  const { deps, db } = fakeDeps();
  const { dump, P } = plantedDump();
  deps.loadSession = async () => dump;
  const r = createRouter(deps);
  const res = await r.handle(req('recording.export', { id: 's1000' }));
  assert.equal(res.ok, true);
  const out = JSON.stringify(res.result);
  assert.deepEqual(leaks(out, P), []);
  assert.equal(res.result.dump.session.typed, undefined);
  assert.equal(res.result.dump.session.settings, undefined);
  // raw (both keys given) is the Library's portable file: still no typed-echo tags, key or settings
  db.agent.allowRaw = true;
  const raw = await r.handle(req('recording.export', { id: 's1000', raw: true }));
  assert.equal(raw.ok, true);
  assert.equal(raw.result.redacted, false);
  assert.equal(raw.result.dump.session.typed, undefined);
  assert.equal(raw.result.dump.session.settings, undefined);
  for (const k of Object.keys(P).filter((k) => /typed|blur term|exclusion|private site/.test(P[k]))) assert.ok(!JSON.stringify(raw.result).includes(k), 'raw export leaked ' + P[k]);
});

test('router text output: typed-echo tags and private sites hide text as Studio does', async () => {
  const { deps, db } = fakeDeps();
  const D = globalThis.ABX.detect;
  const key = D.newTypedKey();
  const tags = D.typedHashes(key, 'Quillfeather');
  db.settings.privateSuggested = false;
  // v1 keeps the key in its own store (abxEchoKeys) and only { v, h } on the session record
  db.sessions.get('s1000').typed = { v: 1, h: tags };
  deps.echoKey = async (id) => (id === 's1000' ? key : null);
  db.steps.get('s1000')[0].target = 'Open Quillfeather report';
  const r = createRouter(deps);
  let res = await r.handle(req('recording.get', { id: 's1000' }));
  assert.ok(tags.length);
  assert.doesNotMatch(JSON.stringify(res.result), /Quillfeather/, 'a typed value shown on the page is hidden');
  assert.doesNotMatch(JSON.stringify(res.result), new RegExp(key), 'the key is never output');
  db.settings.privateSites = ['mail.google.com'];
  res = await r.handle(req('recording.get', { id: 's1000' }));
  assert.equal(res.result.steps[0].text, 'Clicked an item');
  res = await r.handle(req('tabs.list', {}));
  assert.equal(res.result.tabs[0].url, 'https://mail.google.com/', 'tab URLs reduced to their origin');
  assert.equal(res.result.tabs[0].title, '');
});

test('settings.set: an agent cannot choose blur off for the person, which would uncover recordings from 1.0.0', async () => {
  const { deps, db } = fakeDeps(), off = { enabled: false, names: true, amounts: false, terms: [] };
  const set = () => createRouter(deps).handle(req('settings.set', { blur: { enabled: false } }));
  db.settings = { ...db.settings, blur: { ...off } }; // a profile where nobody chose blur: off is only the start
  const refused = await set();
  assert.deepEqual([refused.ok, refused.error?.code, db.settings.blur.chosen], [false, 'forbidden', undefined]);
  db.agent.allowLoosen = true;
  assert.equal((await set()).ok, true);
  assert.deepEqual([db.settings.blur.enabled, db.settings.blur.chosen], [false, true]);
  db.agent.allowLoosen = false;
  assert.equal((await set()).ok, true, 'the person had chosen off: nothing changes');
});

test('settings.set: agents can tighten but not loosen without the person\'s switch', async () => {
  const { deps, db } = fakeDeps();
  db.settings.exclusions = ['bank.com'];
  db.settings.strictPrivacy = true;
  db.settings.cleanup = { maxAgeDays: 30, maxTotalMB: 0 };
  const r = createRouter(deps);
  const tries = [
    { exclusions: [] }, { strictPrivacy: false }, { blur: { enabled: false } }, { blur: { names: false } },
    { recordCanvas: true }, { cleanup: { maxAgeDays: 0 } }, { cleanup: { maxAgeDays: 90 } }, { strictSites: [] },
  ];
  db.settings.strictSites = ['mail.google.com'];
  for (const args of tries) {
    const res = await r.handle(req('settings.set', args));
    assert.equal(res.ok, false, JSON.stringify(args));
    assert.equal(res.error.code, 'forbidden');
    assert.match(res.error.hint, /loosen/);
  }
  assert.deepEqual(db.settings.exclusions, ['bank.com']);
  assert.equal(db.settings.strictPrivacy, true);
  let res = await r.handle(req('settings.set', { exclusions: ['bank.com', 'chase.com'], privateSites: ['hubspot.com'], cleanup: { maxAgeDays: 7 }, blur: { amounts: true }, quality: 'lite' }));
  assert.equal(res.ok, true, JSON.stringify(res.error));
  assert.deepEqual(db.settings.exclusions, ['bank.com', 'chase.com']);
  db.agent.allowLoosen = true;
  res = await r.handle(req('settings.set', { exclusions: [] }));
  assert.equal(res.ok, true);
  assert.deepEqual(db.settings.exclusions, []);
  assert.deepEqual(loosened({ blur: { terms: ['Acme'] } }, { blur: { terms: ['acme '] } }), []);
  assert.deepEqual(loosened({ blur: { terms: ['Acme'] } }, { blur: { terms: [] } }), ['blur.terms']);
  assert.deepEqual(loosened({ studioAmounts: true, blur: { amounts: false } }, { studioAmounts: false, blur: { amounts: false } }), ['blur.amounts'], 'Prices and amounts on by default is the switch agents must not turn off');
  assert.deepEqual(loosened({ studioAmounts: false, blur: { amounts: false } }, { studioAmounts: true, blur: { amounts: true } }), []);
});
