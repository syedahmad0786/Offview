// A rebuilt page stands where the page stood: a lazy picture that never loaded keeps the room the page gave it, and a
// style the page added while it was recorded has its rules after a jump.
import { chromium } from 'playwright';
import { serve } from './export-lib.mjs';

const PAGE = '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/extension/lib/afr-replay.css">'
  + '<div id="host" style="position:relative;width:1280px;height:720px"></div><script src="/extension/lib/afr-replay.js"></script>'
  + '<script type="module">import { defaultCreateReplayer } from "/extension/stage/stage.js"; window.create = defaultCreateReplayer; window.ready = true;</script>';
const LAZY = 'https://pictures.example/lazy.webp';
const STYLES = ['width:688px;height:auto', 'max-width:100%;height:auto', 'width:auto;height:200px', 'width:100px;height:100px', 'width:300px;height:auto;aspect-ratio:16/9', 'width:100%;height:auto;max-height:200px', 'width:auto;height:auto', ''];
const BASE = 1_765_000_000_000;
let id = 10;
const tag = (tagName, attributes = {}, childNodes = [], own = id++) => ({ type: 2, id: own, tagName, attributes, childNodes });
const text = (textContent, own = id++) => ({ type: 3, id: own, textContent });
const pictures = STYLES.map(style => tag('div', { style: 'width:640px' }, [tag('img', { src: LAZY, width: '990', height: '742', loading: 'lazy', style: 'display:block;' + style })]));
const RULES = '#popup { position: fixed; right: 20px; bottom: 20px; width: 200px; height: 100px; }';
const popup = tag('div', { id: 'popup' }, [text('Sign up')], 5000), style = tag('style', {}, [], 5001);
const body = tag('body', { style: 'margin:0' }, [tag('div', { style: 'height:30000px' }), ...pictures, tag('p', { id: 'after', style: 'margin:0' }, [text('After')]), tag('iframe', { width: '10', height: '10' })], 5);
const events = [
  { type: 4, timestamp: BASE, data: { href: 'https://pictures.example/', width: 1280, height: 720 } },
  { type: 2, timestamp: BASE + 1, data: { node: { type: 0, id: 1, childNodes: [{ type: 1, id: 2, name: 'html', publicId: '', systemId: '' }, tag('html', {}, [tag('head', {}, [], 4), body], 3)] }, initialOffset: { top: 0, left: 0 } } },
  // as the recorder writes it: the style first, its text after it
  { type: 3, timestamp: BASE + 1000, data: { source: 0, texts: [], attributes: [], removes: [], adds: [
    { parentId: 5, nextId: null, node: popup }, { parentId: 5, nextId: null, node: style },
    { parentId: 5001, nextId: null, node: { ...text(RULES), isStyle: true } },
  ] } },
  { type: 3, timestamp: BASE + 5000, data: { source: 1, positions: [{ x: 1, y: 1, id: 5, timeOffset: 0 }] } },
];

const { server, base } = await serve();
const b = await chromium.launch();
const results = [], errors = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? ' · ' + detail : '')); };
const boxes = d => [...d.querySelectorAll('img')].map(i => { const r = i.getBoundingClientRect(); return [r.width, r.height]; });
try {
  // the same markup in a browser that never comes near the pictures
  const live = await b.newPage({ viewport: { width: 1280, height: 720 } });
  await live.route(LAZY, route => route.abort());
  const html = n => n.type === 3 ? n.textContent : `<${n.tagName} ${Object.entries(n.attributes).map(([k, v]) => `${k}="${v}"`).join(' ')}>${n.childNodes.map(html).join('')}${n.tagName === 'img' ? '' : `</${n.tagName}>`}`;
  await live.setContent('<!doctype html><html><head></head>' + html(body).replace('</body>', html(popup) + `<style>${RULES}</style></body>`));
  const wanted = await live.evaluate(`(${boxes})(document)`), height = await live.evaluate('document.documentElement.scrollHeight');

  const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  p.on('pageerror', e => errors.push(e.message));
  await p.route('**/replay-layout.html', route => route.fulfill({ contentType: 'text/html', body: PAGE }));
  await p.goto(base + '/replay-layout.html');
  await p.waitForFunction(() => window.ready);
  const got = await p.evaluate(async ({ events, boxes }) => {
    const r = window.r = window.create({ events }, document.getElementById('host'), { offline: true });
    r.pause(3000);
    const d = r.iframe.contentDocument, look = () => ({ boxes: (0, eval)(boxes)(d), height: d.documentElement.scrollHeight, popup: d.defaultView.getComputedStyle(d.querySelector('#popup')).position, rules: d.querySelector('body > style').sheet.cssRules.length });
    await Promise.all([...d.images].map(i => i.decode().catch(() => {})));
    const jump = look();
    r.pause(100); r.pause(3000);
    await Promise.all([...d.images].map(i => i.decode().catch(() => {})));
    return { jump, again: look() };
  }, { events, boxes: `(${boxes})` });
  STYLES.forEach((s, i) => check(`a picture that never loaded, ${s || 'no style'}`, [0, 1].every(k => Math.abs(wanted[i][k] - got.jump.boxes[i][k]) <= 1), `${wanted[i].map(Math.round)} live, ${got.jump.boxes[i].map(Math.round)} rebuilt`));
  check('the page is as tall as it was', Math.abs(height - got.jump.height) <= 1, `${height} live, ${got.jump.height} rebuilt`);
  check('an added style has its rules after a jump', got.jump.popup === 'fixed' && got.jump.rules === 1, JSON.stringify([got.jump.popup, got.jump.rules]));
  check('and after a jump back and forward', got.again.popup === 'fixed' && Math.abs(height - got.again.height) <= 1, JSON.stringify([got.again.popup, got.again.height]));
  check('no page error', !errors.length, errors.join('; '));
} finally { await b.close(); server.close(); }
console.log(`${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
