import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/detect.js';
import { projectVideoChunks, projectVideoEvents } from '../extension/handoff/model.js';
import { pageOnlyVideo } from '../extension/core/export-privacy.js';
import { BUSY_TAIL_MS, pageOnlyModel } from '../extension/core/media-timeline.js';
import { renderProtectedAgentVideo } from '../extension/core/protected-agent-video.js';
import { projectCss } from '../extension/agent/export.js';

test('the protected video path is only for agent recordings with an incompatible capture', () => {
  const startedBy = { agent: 'aside', via: 'page', callerKey: 'one-task' };
  assert.equal(pageOnlyVideo({ startedBy }), false);
  // saved pictures and fonts are part of a page: alone they do not send a video down the protected path
  assert.equal(pageOnlyVideo({ settings: { saveImages: true }, startedBy }), false);
  for (const settings of [{ recordCanvas: true }, { recordCanvas: true, saveImages: true }]) {
    assert.equal(pageOnlyVideo({ settings }), false);
    assert.equal(pageOnlyVideo({ settings, startedBy, imported: true }), false);
    assert.equal(pageOnlyVideo({ settings, startedBy }), true);
    assert.equal(pageOnlyVideo({ settings, startedBy: { agent: 'tool', via: 'native', keyed: false } }), true);
  }
});

test('the page-only view keeps post-click time up to Stop or trim, not screen lanes', () => {
  const page = { tabId: 1 }, step = { tabId: 1, kind: 'click' };
  const model = { start: 0, end: 900, session: { endedAt: 8900 }, tabs: [page, { kind: 'screen', tabId: -1 }],
    steps: [step, { tabId: -1, kind: 'click' }], act: [], screenSteps: [{ tabId: -1 }] };
  const view = pageOnlyModel(model);
  assert.deepEqual(view.tabs, [page]);
  assert.deepEqual(view.steps, [step]);
  assert.deepEqual(view.screenSteps, []);
  assert.equal(view.end, 900 + BUSY_TAIL_MS);
  assert.equal(model.end, 900);
  assert.equal(pageOnlyModel({ ...model, session: { endedAt: 1100 } }).end, 1100);
  assert.equal(pageOnlyModel({ ...model, session: { endedAt: 1100, trim: { from: 0, to: 920 } } }).end, 920);
});

test('protected text fallback refuses unprojected, personal, imported or screen jobs with captured pictures', async () => {
  const session = { endedAt: 2000, startedBy: { agent: 'aside' }, settings: { recordCanvas: true } };
  const job = { kind: 'video', layout: 'director', pageOnly: true };
  for (const [source, request] of [[session, { ...job, pageOnly: false }], [{ ...session, startedBy: null }, job],
    [{ ...session, imported: true }, job], [session, { ...job, includeScreens: true }], [session, { ...job, unblurred: true }]]) {
    const result = await renderProtectedAgentVideo({ model: { session: source }, job: request, blur: {}, settings: {},
      loadWindow: assert.fail, save: assert.fail });
    assert.equal(result.reason, 'privacy');
  }
});

test('local video keeps a scoped menu rule with anonymous selectors, not the original names or image', () => {
  const css = '@scope (.journal) { header:not(.open) .shade { opacity:0; background:url(SECRET) } } @scope ([data-secret]) { p { color:red } }';
  const events = [{ type: 2, timestamp: 1, data: { node: { type: 2, id: 1, tagName: 'body', attributes: { class: 'journal' },
    childNodes: [{ type: 2, id: 2, tagName: 'style', childNodes: [{ type: 3, id: 3, textContent: css }] }] } } }];
  const node = projectVideoEvents(events, globalThis.ABX.detect)[0].data.node;
  const output = node.childNodes[0].childNodes[0].textContent;
  assert.ok(output.startsWith(`@scope (.${node.attributes.class})`));
  assert.match(output, /header:not\(\.e\w+\) \.e\w+\{opacity:0\}/);
  assert.doesNotMatch(output, /journal|open|shade|secret|url\(|color:red/i);
  assert.equal(projectCss(css, () => 'x'), '', 'portable projection still drops scope rules');
});

test('projected custom elements keep anonymous shadow-capable names across styles and insertions', () => {
  const tagName = 'private-release-card';
  const host = id => ({ id, type: 2, tagName, isShadowHost: true, attributes: {}, childNodes: [] });
  const events = [
    { type: 4, timestamp: 1390, data: { href: 'https://example.org/', width: 1309, height: 818 } },
    { type: 2, timestamp: 1442, data: { node: { id: 1, type: 2, tagName: 'body', childNodes: [
      { id: 2, type: 2, tagName: 'style', childNodes: [{ id: 3, type: 3, textContent: `${tagName}{display:block}` }] },
      host(4),
    ] } } },
    { type: 3, timestamp: 1500, data: { source: 0, adds: [{ parentId: 1, node: host(5) }] } },
  ];
  const projected = projectVideoEvents(events, globalThis.ABX.detect);
  const [style, first] = projected[1].data.node.childNodes;
  assert.match(first.tagName, /^[a-z][a-z0-9]*-[a-z0-9]+$/);
  assert.equal(first.isShadowHost, true);
  assert.equal(style.childNodes[0].textContent, `${first.tagName}{display:block}`);
  assert.equal(projected[2].data.adds[0].node.tagName, first.tagName);
  assert.ok(!JSON.stringify(projected).includes(tagName));
});

test('an unsupported selector list cannot swallow the protected layout that follows it', () => {
  const css = `:is(.link,.link a:not(:hover)):where([data-theme=dark],[data-theme=dark] *){color:red}
    nav{height:64px} :is(h1,h2){display:block}
    @layer private-theme { :root { --private-size:48px } h1{font-size:var(--private-size);background:url(secret)} }
    [role="tabpanel"][data-state="inactive"]{display:none}
    [data-state=secret]{color:red}`;
  const names = new Map();
  const name = key => { if (!names.has(key)) names.set(key, 'e' + names.size); return names.get(key); };
  const local = projectCss(css, name, true);
  assert.ok(local.startsWith('nav{height:64px}\n:is(h1,h2){display:block}'));
  assert.ok(local.includes(`@layer ${name('private-theme')}{:root{--${name('private-size')}:48px}`));
  assert.ok(local.includes(`h1{font-size:var(--${name('private-size')})}`));
  assert.match(local, /display:none/);
  assert.doesNotMatch(local, /secret|private|red|url\(|data-theme/);
  assert.doesNotMatch(projectCss(css, name), /@layer|data-state|secret|private/);
});

test('local projection keeps only inactive panel state and clears it on a later change', () => {
  const events = [{ type: 2, timestamp: 0, data: { node: { type: 2, id: 1, tagName: 'div',
    attributes: { role: 'tabpanel', 'data-state': 'inactive', 'data-other': 'secret' } } } },
  ...['active', 'secret', 'inactive', null].map((state, i) => ({ type: 3, timestamp: i + 1,
    data: { source: 0, attributes: [{ id: 1, attributes: { 'data-state': state } }] } }))];
  const [first, ...changes] = projectVideoEvents(events, globalThis.ABX.detect);
  assert.deepEqual(first.data.node.attributes, { role: 'tabpanel', 'data-state': 'inactive' });
  assert.deepEqual(changes.map(e => e.data.attributes[0].attributes['data-state']), [null, null, 'inactive', null]);
});

test('protected CSS preserves named layer precedence within and across stylesheets', () => {
  const order = '@layer private-base, private-content;';
  const blocks = '@layer private-content{main{display:block}}@layer private-base{main{display:none}}';
  const name = key => ({ 'private-base': 'e0', 'private-content': 'e1' })[key];
  const safe = css => projectCss(css, name, true);
  const declarations = '@layer e1{main{display:block}}\n@layer e0{main{display:none}}';
  assert.equal(safe(order + blocks), `@layer e0,e1;\n${declarations}`);
  assert.equal(safe(order), '@layer e0,e1;');
  assert.equal(safe('@layer private-base{}' + blocks), `@layer e0;\n${declarations}`);
  assert.equal(safe('@layer private-base, url(secret);' + blocks), declarations);
  assert.equal(projectCss(order + blocks, name), '');
});

test('quoted and escaped selector fragments stay rejected without changing which siblings apply', () => {
  for (const scoped of [false, true]) {
    const safe = css => projectCss(css, () => 'e0', scoped);
    assert.equal(safe('main,[title="("],nav{display:none}'), 'main,nav{display:none}');
    assert.equal(safe(String.raw`.private\),nav{display:none}`), 'nav{display:none}');
    assert.equal(safe(String.raw`.private\,nav{display:none}`), '');
    assert.equal(safe('[title="private,nav"]{display:none}'), '');
    assert.equal(safe(':is(nav,[title="private"]),main{display:none}'), 'main{display:none}');
  }
});

test('scoped layers anonymize each path segment and reject unsupported names and declarations', () => {
  const name = key => ({ private: 'e0', alpha: 'e1', beta: 'e2' })[key];
  const css = '@layer private.alpha,private.beta;@layer private.beta{nav{display:block;background:url(secret)}}@layer private.alpha{}';
  assert.equal(projectCss(css, name, true), '@layer e0.e1,e0.e2;\n@layer e0.e2{nav{display:block}}\n@layer e0.e1;');
  assert.equal(projectCss(css, name), '');
  for (const invalid of ['.alpha', 'private.', 'private..alpha', 'private.url(secret)', 'private."secret"']) {
    assert.equal(projectCss(`@layer ${invalid}; @layer ${invalid}{nav{display:none}}`, name, true), '');
  }
});

test('the local video replay has no saved pixels or canvas commands, including late and nested changes', () => {
  const url = 'https://fixture.example/private-path';
  const image = 'data:image/png;base64,SECRET';
  const el = (id, tagName, attributes, ...childNodes) => ({ id, type: 2, tagName, attributes, childNodes });
  const text = (id, textContent) => ({ id, type: 3, textContent });
  const events = [
    { type: 4, timestamp: 1, data: { href: url, width: 1280, height: 800 } },
    { type: 2, timestamp: 2, data: { node: { type: 0, id: 1, childNodes: [
      el(2, 'body', {}, el(3, 'canvas', { rr_dataURL: image }), el(4, 'img', { rr_dataURL: image, src: image, srcset: image }),
        el(5, 'input', { value: 'SECRET' }), el(6, 'p', { style: `color:red;background:url(${image})` }, text(7, 'Compare')),
        el(8, 'a', { 'data-name': 'SECRET' }, text(9, 'SECRET'))),
    ] } } },
    { type: 3, timestamp: 3, data: { source: 0, texts: [{ id: 7, value: 'Result' }, { id: 9, value: 'SECRET' }],
      attributes: [{ id: 4, attributes: { src: image, RR_DATAURL: image } }],
      adds: [{ parentId: 2, node: el(10, 'div', {}, el(11, 'img', { rr_dataURL: image }), el(12, 'canvas', { rr_dataURL: image })) }] } },
    { type: 3, timestamp: 4, data: { source: 9, id: 3, commands: [{ property: 'drawImage', args: [image] }] } },
    { type: 3, timestamp: 5, data: { source: 5, id: 5, text: 'SECRET' } },
    { type: 3, timestamp: 6, data: { source: 2, type: 2, id: 6, x: 10, y: 12 } },
  ];
  const original = structuredClone(events);
  const safe = projectVideoEvents(events, globalThis.ABX.detect);
  assert.deepEqual(events, original);
  assert.equal(safe[0].data.href, url, 'the privacy scanner still checks the full path');
  assert.deepEqual(safe.at(-1), events.at(-1));
  assert.match(JSON.stringify(safe), /Compare.*Result/);
  assert.doesNotMatch(JSON.stringify(safe), /SECRET|data:image|rr_dataurl|commands|drawImage/i);
  assert.equal(safe.some(e => e.data.source === 9), false);
  const chunks = projectVideoChunks([{ pageId: 'page', t1: 2, events: events.slice(0, 2) }, { pageId: 'page', t1: 6, events: events.slice(2) }]);
  assert.deepEqual(chunks, [{ pageId: 'page', t1: 6, events: safe }]);
});
