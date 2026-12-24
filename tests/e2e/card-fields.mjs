// A payment form without the autocomplete marks: the card number, security code and expiry date are never recorded,
// by typing, by script or in a full snapshot, while order numbers, phones, postcodes and other cards are (synthetic
// fixture, public test numbers). A number typed into a field that does not say what it is for is held back after its
// first six digits until the field is finished: a card number then goes, any other number is recorded.
// Usage: node tests/e2e/card-fields.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-cards-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CARD = '4242 4242 4242 4242', AMEX = '378282246310005';
const lab = (id, text, more = '') => '<label for="' + id + '">' + text + '</label><input id="' + id + '" ' + more + '>';
// [form, [[id, html, typed, card field?]]]
const FORMS = [
  ['English', [['e1', lab('e1', 'Card number'), CARD, 1], ['e2', lab('e2', 'Expiry (MM/YY)'), '11/29', 1], ['e3', lab('e3', 'Security code'), '739', 1], ['e4', lab('e4', 'Name on card'), 'Ada Example', 0], ['e5', lab('e5', 'Postcode'), 'SW1A 1AA', 0], ['e6', lab('e6', 'Phone', 'type="tel"'), '4155550100', 0]]],
  ['by name only', [['n1', '<input id="n1" name="cardNumber" autocomplete="off">', AMEX, 1], ['n2', '<input id="n2" name="exp_date">', '12/30', 1], ['n3', '<input id="n3" name="cvv">', '7391', 1], ['n4', '<input id="n4" name="orderNumber">', '4111111111111111', 0]]],
  ['by the words beside it', [['w1', '<div>Card number</div><div><input id="w1"></div>', CARD, 1], ['w2', '<p>Valid thru</p><input id="w2">', '01/31', 1], ['w3', '<p>Delivery note</p><input id="w3">', 'Ring 2 times', 0], ['w4', lab('w4', 'Gift card number', 'name="card_number"'), '6011111111111117', 0], ['w5', '<p>Have a gift card?</p><input id="w5" name="card_number">', CARD, 1]]],
  ['German', [['d1', lab('d1', 'Kreditkartennummer'), CARD, 1], ['d2', lab('d2', 'Gültig bis'), '02/32', 1], ['d3', lab('d3', 'Prüfnummer'), '640', 1], ['d4', lab('d4', 'Bestellnummer'), '5105105105105100', 0]]],
  ['French', [['f1', lab('f1', 'Numéro de carte'), CARD, 1], ['f2', lab('f2', "Date d'expiration"), '03/33', 1], ['f3', lab('f3', 'Cryptogramme visuel'), '641', 1], ['f4', lab('f4', 'Code postal'), '75011', 0], ['f5', lab('f5', 'Numéro de carte de fidélité'), '6011000990139424', 0]]],
  ['Spanish', [['s1', lab('s1', 'Número de tarjeta'), CARD, 1], ['s2', lab('s2', 'Fecha de caducidad'), '04/34', 1], ['s3', lab('s3', 'Código de seguridad'), '642', 1], ['s4', lab('s4', 'Número de pedido'), '4012888888881881', 0]]],
  ['Arabic', [['a1', lab('a1', 'رقم البطاقة'), CARD, 1], ['a2', lab('a2', 'تاريخ الانتهاء'), '05/35', 1], ['a3', lab('a3', 'رمز الأمان'), '643', 1], ['a4', lab('a4', 'رقم الطلب'), '100245', 0]]],
  ['Japanese', [['j1', lab('j1', 'カード番号'), CARD, 1], ['j2', lab('j2', '有効期限'), '06/36', 1], ['j3', lab('j3', '電話番号'), '0312345678', 0]]],
  ['no card in the form', [['p1', lab('p1', 'Passport expiry date'), '07/2037', 0], ['p2', lab('p2', 'Security code'), '884120', 0], ['p3', lab('p3', 'Valid until'), '08/2038', 0]]],
  ['nothing says what it is', [['u1', '<input id="u1">', CARD, 2], ['u2', '<input id="u2">', '4155550100', 0], ['u3', '<input id="u3">', '4242424242424241', 0], ['u4', '<textarea id="u4"></textarea>', 'Order 4242424242424242 please', 0], ['u5', '<input id="u5">', '', 0], ['u6', '<input id="u6">', '', 0]]],
];
const PAGE = '<!doctype html><meta charset="utf-8"><title>Synthetic checkout</title><style>form{display:inline-block;width:260px;vertical-align:top}input,textarea{display:block}</style>' +
  FORMS.map(([name, fields]) => '<form onsubmit="return false"><h4>' + name + '</h4>' + fields.map((f) => f[1]).join('') + '</form>').join('') +
  '<form><h4>Menus</h4>' + lab('m0', 'Card number') + '<label for="m1">Expiry month</label><select id="m1"><option value="">MM</option><option value="mm-01">01</option><option value="mm-02">02</option></select>' +
  '<label for="m2">Country</label><select id="m2"><option value="">-</option><option value="pk">Pakistan</option></select></form>' +
  '<form><h4>Set by script</h4>' + lab('x1', 'Card number') + '<input id="x2">' + lab('x3', 'Order number') + '</form><iframe id="side" src="/side"></iframe><button id="done">Done</button>';
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(/side|private/.test(req.url) ? '<p>Side</p>' : PAGE); });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok && detail !== '' ? '  ' + JSON.stringify(detail).slice(0, 900) : '')); if (!ok) failed++; };
const ctx = await chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,900', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const control = await ctx.newPage();
  await control.goto(new URL('/settings.html', worker.url()).href);
  await sleep(2000);
  const base = { quality: 'balanced', openViewerOnStop: false, cleanup: {}, exclusions: ['localhost/private'] };
  const set = (s) => control.evaluate((v) => chrome.storage.local.set({ abxSettings: v }), s);
  await set(base);
  const page = await ctx.newPage();
  await page.goto('http://localhost:' + server.address().port + '/');
  const tabId = await control.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, page.url());
  const started = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] }, via: 'popup' }), tabId);
  if (!started?.recording) throw new Error('not recording: ' + JSON.stringify(started));
  await sleep(1500);
  for (const [, fields] of FORMS) for (const [id, , value] of fields) { await page.click('#' + id); await page.keyboard.type(value); }
  await page.click('#done');
  await page.selectOption('#m1', 'mm-02');
  await page.selectOption('#m2', 'pk');
  await page.evaluate(([card]) => { const $ = (x) => document.getElementById(x); $('x1').value = card; $('x2').value = card; $('x3').value = '4000056655665556'; }, [CARD]);
  await sleep(2500);
  // full snapshots while everything is filled in, and while a number is half typed
  await page.click('#u2');
  await page.keyboard.press('Control+A');
  await page.keyboard.type('555555555555');
  await set({ ...base, strictPrivacy: true });
  await sleep(2000);
  await set(base);
  await sleep(2500);
  await page.keyboard.press('Control+A');
  await page.keyboard.type('4155550100');
  await page.click('#done');
  // a frame of the page moves to an excluded page while a number is half typed: the capture starts again, and what is
  // held stays out
  await page.click('#u6');
  await page.keyboard.type('411111111');
  await page.evaluate(() => { document.getElementById('side').src = '/private'; });
  await sleep(2500);
  await page.keyboard.type('1111111');
  await page.click('#done');
  // the recording ends with a field still open
  await page.click('#u5');
  await page.keyboard.type('4155550199');
  await sleep(1500);
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  await sleep(2500);
  const out = await control.evaluate(async (sid) => {
    const { openDB, loadSession, get } = await import('/db.js');
    const db = await openDB();
    const { chunks, steps } = await loadSession(db, sid);
    const session = await get(db, 'sessions', sid);
    db.close();
    const events = chunks.flatMap((c) => c.events).sort((a, b) => a.timestamp - b.timestamp);
    const names = new Map(), texts = {};
    const see = (id, v) => { if (names.has(id) && typeof v === 'string') (texts[names.get(id)] ||= []).push(v); };
    const walk = (n) => { const a = n.attributes || {}; if (a.id) names.set(n.id, a.id); if (/^(input|textarea|select)$/.test(n.tagName)) see(n.id, String(a.value ?? '')); if (n.tagName === 'option' && a.selected) (texts.options ||= []).push(a.value); for (const c of n.childNodes || []) walk(c); };
    for (const e of events) {
      if (e.type === 2) walk(e.data.node);
      else if (e.type === 3 && e.data.source === 5) see(e.data.id, e.data.text);
      else if (e.type === 3 && e.data.source === 0) { for (const a of e.data.adds || []) walk(a.node); for (const a of e.data.attributes || []) if ('value' in a.attributes) see(a.id, a.attributes.value ?? ''); }
    }
    return { texts, full: events.filter((e) => e.type === 2).length, all: JSON.stringify([events, steps, session]) };
  }, started.sessionId);
  console.log('INFO ' + out.full + ' full snapshots');
  const seen = (id) => out.texts[id] || [];
  for (const [name, fields] of FORMS) {
    const leaked = fields.filter((f) => f[3] === 1 && seen(f[0]).some((t) => t !== '')).map((f) => [f[0], seen(f[0]).filter(Boolean).slice(-2)]);
    const lost = fields.filter((f) => f[3] === 0 && f[2] && seen(f[0]).at(-1) !== f[2]).map((f) => [f[0], f[2], seen(f[0]).slice(-3)]);
    if (fields.some((f) => f[3] === 1)) check(name + ': no card field is recorded', !leaked.length, leaked);
    check(name + ': every other field is recorded as typed', !lost.length, lost);
  }
  check('a number nothing explains: at most six digits while it is typed, none once it is known to be a card', seen('u1').every((t) => t.replace(/\D/g, '').length <= 6) && seen('u1').at(-1) === '', seen('u1').slice(-4));
  check('a number half typed when the capture starts again is left out', seen('u6').every((t) => t.length <= 6), seen('u6').slice(-4));
  check('a number in a field that is still open at Stop is recorded', seen('u5').at(-1) === '4155550199', seen('u5').slice(-3));
  check('a number half typed when a snapshot is taken is left out', !seen('u2').some((t) => /^5{7,}/.test(t)), seen('u2').filter((t) => /^5/.test(t)));
  check('an expiry menu is not recorded, another menu is', !seen('m1').includes('mm-02') && !out.texts.options?.includes('mm-02') && seen('m2').includes('pk'), [seen('m1'), out.texts.options, seen('m2')]);
  check('values set by script: card numbers are not recorded, an order number is', !seen('x1').some(Boolean) && !seen('x2').some(Boolean) && seen('x3').at(-1) === '4000056655665556', ['x1', 'x2', 'x3'].map(seen));
  check('the capture started again with the form filled in', out.full >= 3, out.full);
  const rest = out.all.match(/.{0,50}(?:4242 4242|37828224631).{0,20}/g) || []; // the ordinary fields hold none of these
  check('no card number anywhere else in the recording', !rest.length, rest.slice(0, 4));
} catch (e) { failed++; console.log('FAIL ' + (e && e.stack || e)); }
finally { await ctx.close(); server.close(); await fs.rm(profile, { recursive: true, force: true }).catch(() => {}); }
console.log(failed ? failed + ' check(s) failed' : 'card fields: all checks passed');
process.exit(failed ? 1 : 0);
