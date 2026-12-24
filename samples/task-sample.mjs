// The welcome page's sample: one made-up agent task, recorded from real pages with the recorder the extension ships.
// A main agent sets up a small tea shop, one subagent adds the products, another connects visitor statistics; four
// tabs, with the conversation. Chromium is offline: the pages below are served to four reserved .test hosts, the
// bundled recorder takes the snapshots, clicks, typing and page changes, and this script sets the clock, the pointer
// paths, the step labels and the conversation. No real site, company or person is in it.
//   node samples/task-sample.mjs && cp samples/task-sample.json extension/samples/ && node samples/poster.mjs
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const capture = await readFile(new URL('../extension/lib/afr-capture.js', import.meta.url), 'utf8');
const startedAt = Date.UTC(2026, 10, 3, 9, 30), LENGTH = 70000, at = ms => startedAt + ms;
const ID = 'task-sample';
const tabs = [], chunks = [], steps = [];

// ---- the made-up pages ----
const icon = (color, letter) => 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="' + color + '"/><text x="16" y="23" text-anchor="middle" font-family="sans-serif" font-size="19" font-weight="700" fill="#fff">' + letter + '</text></svg>');
const ICONS = { 'shopadmin.test': icon('#1f7a5a', 'S'), 'visitors.test': icon('#5b4bd6', 'V'), 'thimblelane.test': icon('#b4552d', 'T') };
const page = (title, css, body, script = '') => '<!doctype html><html lang="en"><meta charset="utf-8"><title>' + title + '</title><style>*{box-sizing:border-box}body{margin:0;font:16px/1.45 system-ui,sans-serif}h1{margin:0 0 4px;font-size:28px}h2{margin:0 0 10px;font-size:18px}input,select,button{font:inherit}button{font-weight:600;color:#fff;border:0;border-radius:8px;padding:10px 20px}button:disabled{opacity:.4}' + css + '</style>' + body + (script && '<script>' + script + '</script>') + '</html>';

const ADMIN_CSS = 'body{display:flex;height:100vh;color:#1c2b26;background:#f4f6f3}nav{width:190px;padding:20px 12px;background:#12392d;color:#cfe3da}nav b{display:flex;gap:10px;align-items:center;margin:0 8px 22px;color:#fff;font-size:17px}nav b::before{content:"";width:22px;height:22px;border-radius:6px;background:#7ed6ae}nav a{display:block;padding:9px 12px;border-radius:8px}nav .on{background:#1f5a47;color:#fff}main{flex:1;min-width:0;padding:24px 32px}.sub{margin:0 0 16px;color:#5c6f68}.card{background:#fff;border:1px solid #dbe3de;border-radius:12px;padding:16px 20px;margin-bottom:14px}label{display:flex;align-items:center;gap:16px;margin:8px 0}label span{width:150px;color:#3d5049}input:not([type]),select{padding:8px 12px;border:1px solid #b9c7c0;border-radius:8px;width:300px;background:#fff}input[type=checkbox]{width:20px;height:20px;accent-color:#1f7a5a}button{background:#1f7a5a}output{margin-left:16px;color:#1f7a5a;font-weight:600}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:10px 8px;border-bottom:1px solid #e3e9e5}th{color:#5c6f68;font-size:13px;text-transform:uppercase;letter-spacing:.04em}.ok{padding:3px 10px;border-radius:99px;background:#dff3e8;color:#176246;font-size:13px;font-weight:600}.cols{display:flex;gap:14px;align-items:flex-start}.add{display:flex;gap:8px;margin-bottom:8px}.add input{width:0;flex:1}.add input:first-child{flex:2}li{margin:8px 0}.tiles{display:flex;gap:14px}.tiles .card{flex:1}.tiles small{display:block;color:#5c6f68}.tiles strong{font-size:28px}';
const admin = (title, on, body, script) => page(title, ADMIN_CSS, '<nav><b>Shop admin</b>' + ['Settings', 'Products', 'Orders'].map(n => '<a' + (n === on ? ' class="on"' : '') + '>' + n + '</a>').join('') + '</nav><main>' + body + '</main>', script);

const TEAS = [['Garden Mint', '80 g', '6.50'], ['Smoky Breakfast', '100 g', '7.20'], ['Orchard Oolong', '60 g', '9.80']];
const SHOP = 'Thimble Lane Tea', CUSTOMER = 'Marta Lindqvist';

const settings = admin('Shop settings', 'Settings', '<h1>Shop settings</h1><p class="sub">thimblelane.test · <span id="state">not open yet</span></p>' +
  '<div class="card"><h2>Shop</h2><label><span>Shop name</span><input id="name" placeholder="Name on the shop front"></label>' +
  '<label><span>Currency</span><select id="cur"><option>Choose a currency</option><option>Pound sterling (£)</option><option>Euro (€)</option></select></label></div>' +
  '<div class="card"><h2>Delivery</h2><label><span>Flat rate</span><input id="rate" placeholder="0.00"></label>' +
  '<label><span>United Kingdom</span><input type="checkbox" id="uk"></label><label><span>European Union</span><input type="checkbox" id="eu"></label></div>' +
  '<button id="save">Save settings</button><output id="out"></output>',
  'save.onclick=()=>{out.textContent="Saved";state.textContent="open"}');

const products = admin('Products', 'Products', '<h1>Products</h1><p class="sub"><b id="n">0</b> of 3 teas from the price list are on sale</p><div class="cols">' +
  '<div class="card" style="flex:1"><h2>Add a product</h2><div class="add"><input id="tea" placeholder="Name"><input id="g" placeholder="Weight"><input id="price" placeholder="Price in £"><button id="add">Add</button></div>' +
  '<table><thead><tr><th>Product<th>Weight<th>Price<th>Status</tr></thead><tbody id="rows"></tbody></table></div>' +
  '<div class="card" id="list" style="width:210px"><h2>Price list</h2><p class="sub">prices-2027.csv</p><ul style="margin:0;padding-left:18px">' + TEAS.map(t => '<li>' + t[0] + '<br>' + t[1] + ' · £' + t[2]).join('') + '</ul></div></div>',
  'add.onclick=()=>{const r=rows.insertRow();for(const v of[tea.value,g.value,"£"+price.value])r.insertCell().textContent=v;r.insertCell().innerHTML="<span class=ok>On sale</span>";tea.value=g.value=price.value="";n.textContent=rows.rows.length}');

const orders = admin('Orders', 'Orders', '<h1>Orders</h1><p class="sub">thimblelane.test · open</p><div class="tiles"><div class="card"><small>Orders today</small><strong>1</strong></div><div class="card"><small>Visitors today</small><strong>1</strong></div><div class="card"><small>Taken today</small><strong>£10.00</strong></div></div><div class="card"><table><thead><tr><th>Order<th>Customer<th>Items<th>Total<th>Status</tr></thead>' +
  '<tbody><tr id="order"><td>1001<td class="customer">' + CUSTOMER + '<td>Garden Mint, 80 g<td>£10.00<td><span class="ok">Paid</span></tr></tbody></table></div><p class="sub">Total with £3.50 delivery. This is the test order.</p>');

const stats = page('Connect a site', 'body{color:#1d1b33;background:#f5f4fb}header{display:flex;gap:24px;align-items:center;padding:14px 32px;background:#fff;border-bottom:1px solid #dddaf0}header b{display:flex;gap:10px;align-items:center;font-size:18px}header b::before{content:"";width:22px;height:22px;border-radius:50%;background:#5b4bd6}header span{color:#6b6790}main{padding:22px 32px}.sub{margin:0 0 16px;color:#6b6790}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}.card{background:#fff;border:1px solid #dddaf0;border-radius:12px;padding:16px 18px}.card p{margin:0 0 12px;color:#4a4670}label{display:block;margin:8px 0}input:not([type]){display:block;width:100%;margin:6px 0 14px;padding:9px 12px;border:1px solid #bdb8e0;border-radius:8px}input[type=radio]{width:18px;height:18px;accent-color:#5b4bd6;vertical-align:-3px;margin-right:8px}button{background:#5b4bd6;margin-top:8px}output{display:block;margin-top:12px;min-height:23px;color:#3f8a5c;font-weight:600}.now{display:flex;gap:40px;align-items:flex-end;margin-top:14px}.now small{display:block;color:#6b6790}.now strong{font-size:30px}.bars{display:flex;gap:8px;align-items:flex-end;height:70px;flex:1}.bars i{flex:1;height:4px;border-radius:4px 4px 0 0;background:#d9d5f5}.bars .on{height:52px;background:#5b4bd6}',
  '<header><b>Visitor stats</b><span>New site</span></header><main><h1>Connect a site</h1><p class="sub">Three steps. No cookies, and no personal data is kept.</p><div class="grid">' +
  '<div class="card"><h2>1 · Site</h2><label>Site address<input id="site" placeholder="yourshop.test"></label><button id="make">Create site</button><output id="o1"></output></div>' +
  '<div class="card"><h2>2 · Connect</h2><p>Where is the site built?</p><label><input type="radio" name="w" id="w1">Shop admin</label><label><input type="radio" name="w">My own code</label><button id="con" disabled>Connect</button><output id="o2"></output></div>' +
  '<div class="card"><h2>3 · Check</h2><p>Send one test visit and see that it is counted.</p><button id="ping" disabled>Send a test visit</button><output id="o3"></output></div></div>' +
  '<div class="card now"><div><small>Visitors today</small><strong id="v">0</strong></div><div class="bars">' + '<i></i>'.repeat(11) + '<i id="bar"></i></div><div><small>Status</small><strong id="st" style="font-size:20px">Not connected</strong></div></div></main>',
  'make.onclick=()=>{o1.textContent="Site created";con.disabled=false};con.onclick=()=>{o2.textContent="Connected to Shop admin";ping.disabled=false;st.textContent="Waiting for a visit"};ping.onclick=()=>{o3.textContent="Waiting for the visit…"};window.counted=()=>{o3.textContent="Counted";v.textContent=1;bar.className="on";st.textContent="Counting visits"}');

const TINS = ['#4f9a6b', '#8a4b2c', '#c98a2b'];
const shop = page(SHOP, 'body{color:#2b2118;background:#f7f1e6}header{display:flex;justify-content:space-between;align-items:center;padding:16px 40px;border-bottom:1px solid #e2d6c1}header b{font:700 22px Georgia,serif;color:#1f4a37}header span{margin-left:24px}main{padding:22px 40px}h1{font:400 34px/1.1 Georgia,serif;color:#1f4a37}.sub{margin:6px 0 18px;color:#6d5d4b}.teas{display:grid;grid-template-columns:repeat(3,1fr);gap:18px}.tea{background:#fffaf1;border:1px solid #e2d6c1;border-radius:14px;padding:14px}.tin{height:104px;border-radius:10px;display:grid;place-items:center;margin-bottom:12px}.tin i{width:54px;height:72px;border-radius:10px 10px 6px 6px;background:#fffaf1;border-top:12px solid #2b2118}.tea h2{font-family:Georgia,serif;margin:0}.tea p{margin:2px 0 10px;color:#6d5d4b}button{background:#1f4a37}#basket{display:flex;justify-content:space-between;align-items:center;margin-top:16px;padding:10px 18px;border-radius:14px;background:#efe5d2;min-height:64px}',
  '<header><b>' + SHOP + '</b><div><span>Teas</span><span>About</span><span>Basket (<b id="count" style="font:inherit;color:inherit">0</b>)</span></div></header><main><h1>Loose-leaf tea, packed by hand</h1><p class="sub">Three teas to start with. Delivery £3.50 to the UK and the EU.</p><div class="teas">' +
  TEAS.map((t, i) => '<div class="tea"><div class="tin" style="background:' + TINS[i] + '"><i></i></div><h2>' + t[0] + '</h2><p>' + t[1] + ' · £' + t[2] + '</p><button id="buy' + i + '">Add to basket</button></div>').join('') +
  '</div><div id="basket"><span id="line">Your basket is empty.</span><button id="pay" hidden>Place test order</button></div></main>',
  'buy0.onclick=()=>{count.textContent=1;line.textContent="Garden Mint, 80 g · £6.50 + £3.50 delivery";pay.hidden=false};pay.onclick=()=>{pay.hidden=true;count.textContent=0;line.textContent="Thank you. Order 1001 is placed."}');

// ---- the recorder ----
const browser = await chromium.launch({ channel: 'chromium' });
const context = await browser.newContext({ offline: true, viewport: { width: 960, height: 600 } });

async function open(tabId, ms, route, html, agent) {
  const url = 'https://' + route, host = route.split('/')[0];
  const pg = await context.newPage();
  await pg.route(url, r => r.fulfill({ contentType: 'text/html', body: html }));
  await pg.goto(url);
  await pg.evaluate(capture);
  const title = await pg.title();
  const step = (t, kind, label, more) => steps.push({ sessionId: ID, tabId, ts: at(t), kind, label, url, ...more });
  const tab = tabs.find(t => t.tabId === tabId);
  if (!tab) {
    tabs.push({ sessionId: ID, tabId, url, title, status: 'live', openedAt: at(ms), favicon: ICONS[host], agents: [{ id: agent, from: at(ms), to: at(LENGTH) }] });
    step(ms, 'open', 'Opened new tab');
  } else Object.assign(tab, { url, title });
  step(ms, 'nav', 'Went to ' + route, { title });
  await pg.evaluate(start => {
    window.events = [];
    window.time = start;
    window.stopCapture = rrwebRecord({ emit({ type, data }) {
      if (type === 3 && data.source === 1) return; // the pointer's path is written by point() below
      window.events.push({ type, data, timestamp: type === 3 ? window.time++ : start });
    } });
  }, at(ms));
  let last = { x: 480, y: 240 };
  const clock = t => pg.evaluate(time => { window.time = time; }, at(t));
  // the pointer travels to the middle of an element and arrives at t
  async function point(t, selector) {
    const el = pg.locator(selector), box = await el.boundingBox();
    const to = { x: Math.round(box.x + Math.min(box.width / 2, 120)), y: Math.round(box.y + box.height / 2) };
    await el.evaluate((node, { time, from, to }) => {
      const id = rrwebRecord.mirror.getId(node), n = 9;
      const positions = Array.from({ length: n }, (_, i) => { const k = i / (n - 1), e = k * k * (3 - 2 * k); return { x: Math.round(from.x + (to.x - from.x) * e), y: Math.round(from.y + (to.y - from.y) * e), timeOffset: -50 * (n - 1 - i), id }; });
      window.events.push({ type: 3, data: { source: 1, positions }, timestamp: time - 40 });
      window.time = time;
    }, { time: at(t), from: last, to });
    return last = to;
  }
  async function click(t, selector, label) {
    const { x, y } = await point(t, selector);
    await pg.mouse.click(x, y);
    step(t, 'click', 'Clicked ' + label);
  }
  // typed key by key, one key every 'pace' milliseconds; returns the time of the last key
  async function type(t, selector, label, text, pace = 110) {
    await click(t, selector, 'field "' + label + '"');
    for (let i = 0; i < text.length; i++) { await clock(t + 300 + i * pace); await pg.keyboard.type(text[i]); }
    const end = t + 300 + text.length * pace;
    step(end, 'type', 'Typed in "' + label + '"');
    return end;
  }
  async function choose(t, selector, value) {
    await point(t, selector);
    await pg.locator(selector).selectOption(value);
    step(t, 'click', 'Chose "' + value + '"');
  }
  async function run(t, fn) { await clock(t); await pg.evaluate(fn); }
  async function close() {
    await pg.evaluate(() => window.stopCapture());
    const events = await pg.evaluate(() => window.events.sort((a, b) => a.timestamp - b.timestamp));
    chunks.push({ sessionId: ID, tabId, pageId: route, t0: events[0].timestamp, t1: events.at(-1).timestamp, events });
    await pg.close();
  }
  return { step, point, click, type, choose, run, close, focus: t => step(t, 'focus', 'Switched to this tab') };
}

// ---- the conversation ----
const CALL = id => String(id).padStart(24, '0');
const row = (ts, role, intent, text, actor, more) => steps.push({ sessionId: ID, tabId: 0, ts: at(ts), kind: 'chat', role, ...(intent && { intent }), text, src: 'aside', task: actor || 1,
  ...(actor && { actor: { id: actor, parentId: 1, kind: 'aside', call: CALL(actor) } }), ...more });
const say = (from, to, text, actor, intent = '') => row(to, 'agent', intent, text, actor, { startedAt: at(from) });
const did = (from, to, text, actor, more) => row(from, 'agent', 'action', text, actor, { endedAt: at(to), ...more });

try {
  row(200, 'person', 'instruction', 'Open our tea shop online. Fill in the shop settings, add the three teas from the price list and connect visitor statistics. Use subagents for the products and the statistics, then place a test order.');
  const a = await open(101, 700, 'shopadmin.test/settings', settings, 1);
  say(1000, 3800, 'I’ll do the shop settings and the delivery myself. One subagent adds the teas, another connects the statistics. Then I place a test order and check that it arrives.', null, 'plan');
  did(4200, 8000, 'Name the shop and choose pounds');
  await a.type(4200, '#name', 'Shop name', SHOP);
  await a.choose(7400, '#cur', 'Pound sterling (£)');

  row(8600, 'person', '', 'Add the three teas from the price list to Products, each with its weight and price. Check every row against the list.', 2);
  row(9200, 'person', '', 'Connect visitor statistics to thimblelane.test and prove that a visit is counted. Change nothing in the shop.', 3);
  say(9000, 10400, 'The list has three teas. I’ll add them one at a time.', 2);
  const b = await open(102, 11000, 'shopadmin.test/products', products, 2); // both at once: the view then gives both a place together
  say(9600, 11200, 'I’ll create the site, connect it to the shop and send one test visit.', 3);
  const c = await open(103, 11000, 'visitors.test/setup', stats, 3);

  // the main agent: delivery, then save
  did(12000, 13200, 'Set delivery to £3.50');
  await a.type(12000, '#rate', 'Flat rate', '3.50', 180);
  did(17000, 19800, 'Deliver to the UK and the EU');
  await a.click(17000, '#uk', '"United Kingdom"');
  await a.click(19500, '#eu', '"European Union"');
  did(24000, 24500, 'Save the settings');
  await a.click(24000, '#save', '"Save settings"');
  say(27000, 29500, 'The settings are saved. I’ll open the shop when the teas are in.');

  // the first subagent: three teas
  did(11700, 12700, 'Read the price list', 2);
  await b.point(12200, '#list li >> nth=0');
  let t = 13000;
  for (const [name, weight, price] of TEAS) {
    const from = t;
    t = await b.type(t, '#tea', 'Name', name);
    t = await b.type(t + 300, '#g', 'Weight', weight);
    t = await b.type(t + 300, '#price', 'Price in £', price);
    await b.click(t + 500, '#add', '"Add"');
    did(from, t + 700, 'Add ' + name, 2);
    t += 2400;
  }
  did(t, t + 2000, 'Check the prices against the list', 2);
  await b.point(t + 600, '#list li >> nth=2');
  await b.point(t + 1600, '#rows tr >> nth=2');
  const backB = t + 5000;
  say(t + 2400, backB, '**All three teas are on sale.**\n\n- Garden Mint, 80 g, £6.50\n- Smoky Breakfast, 100 g, £7.20\n- Orchard Oolong, 60 g, £9.80\n\nEvery price matches the price list.', 2, 'result');
  await b.close();

  // the second subagent: visitor statistics
  did(13500, 16600, 'Create the site', 3);
  const typed = await c.type(13500, '#site', 'Site address', 'thimblelane.test');
  await c.click(typed + 800, '#make', '"Create site"');
  did(20000, 22300, 'Connect it to Shop admin', 3);
  await c.click(20000, '#w1', '"Shop admin"');
  await c.click(22000, '#con', '"Connect"');
  did(26500, 30700, 'Send a test visit', 3);
  await c.click(26500, '#ping', '"Send a test visit"');
  await c.run(30500, () => window.counted());
  await c.point(31500, '#v');
  const backC = backB + 3000;
  say(backC - 3000, backC, '**Statistics are connected.** The test visit was counted: 1 visitor today.\n\n**Not checked:** visits from phones.', 3, 'result');
  await c.close();

  // the main agent again: a test order, and the order in Shop admin
  let m = backC + 1500;
  say(m, m + 1800, 'Both subagents are back. Now the test order.');
  m += 2500;
  did(m, m + 1200, 'Open the shop');
  const d = await open(104, m, 'thimblelane.test/', shop, 1);
  did(m + 3000, m + 6800, 'Buy Garden Mint as a test');
  await d.click(m + 3000, '#buy0', '"Add to basket"');
  await d.click(m + 6500, '#pay', '"Place test order"');
  await d.close();
  m += 10500;
  did(m, m + 3000, 'Check the order in Shop admin');
  a.focus(m);
  await a.close();
  const e = await open(101, m + 600, 'shopadmin.test/orders', orders, 1);
  await e.point(m + 2600, '#order td >> nth=2');
  const done = m + 8500;
  say(m + 4000, done, '**The shop is open, and visits are counted.**\n\n- Settings and delivery are saved\n- Three teas are on sale\n- Visitor statistics count visits\n- The test order arrived: order 1001, paid\n\n**Needs you:** refund the test order before the first real customers come.', null, 'result');
  await e.point(LENGTH - 400, '#order .ok');
  await e.close();

  const agents = [{ id: 1, parentId: null, kind: 'aside', title: 'Open the tea shop', model: '', state: 'complete', startedAt, endedAt: at(done) },
    { id: 2, parentId: 1, kind: 'aside', title: 'Add the teas', model: '', state: 'complete', startedAt: at(8600), endedAt: at(backB) },
    { id: 3, parentId: 1, kind: 'aside', title: 'Connect statistics', model: '', state: 'complete', startedAt: at(9200), endedAt: at(backC) }];
  for (const tab of tabs) { const a = tab.agents[0], who = agents.find(x => x.id === a.id); if (who.id !== 1) a.to = who.endedAt; }
  steps.sort((x, y) => x.ts - y.ts);
  chunks.sort((x, y) => x.t0 - y.t0);
  const dump = { format: 'afr-session', version: 1, session: { id: ID, name: 'Open the tea shop', startedAt, endedAt: at(LENGTH), originalFields: true, agents }, tabs, chunks, steps };
  const file = new URL('task-sample.json', import.meta.url);
  await writeFile(file, JSON.stringify(dump) + '\n');
  console.log(tabs.length + ' tabs, ' + steps.length + ' rows, ' + chunks.reduce((n, c) => n + c.events.length, 0) + ' page events, ' + (JSON.stringify(dump).length + 1) + ' bytes, last answer at ' + done + ' ms of ' + LENGTH);
} finally {
  await browser.close();
}
