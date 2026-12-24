// "Watch live" shows the tabs of a running recording with the newest pictures the recorder kept: the tab at work large,
// the others small, under the name of the agent that has them. Nothing protected, and the recording does not notice.
// Aside is a stand-in (tests/aside-browser.mjs).
//   node tests/e2e/live-pictures.mjs [--tabs=15] [--seconds=30]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { extensionURL } from '../../agent/browser.mjs';
import { asideBrowser, browsers, sleep, until } from '../aside-browser.mjs';

if (process.platform === 'win32') process.exit(0);
const arg = (name, fallback) => Number(process.argv.find(a => a.startsWith('--' + name + '='))?.split('=')[1] ?? fallback);
const MANY = arg('tabs', 0), SECONDS = arg('seconds', 30), shots = process.env.ABX_SHOTS;
const main = 'taskMAIN01', helpers = [['helperAAA1', 'call_one', 'Prices'], ['helperBBB2', 'call_two', 'Pictures'], ['helperCCC3', 'call_three', 'Returns']];
const COLOURS = { red: [220, 30, 30], green: [20, 160, 60], blue: [30, 60, 220], violet: [150, 40, 190], teal: [0, 150, 160], secret: [255, 200, 0], bank: [255, 90, 200] };
const near = (a, b) => !!a && a.every((v, i) => Math.abs(v - b[i]) < 45);

async function live(a, id) {
  const { targetId } = await a.browser.pipe.send('Target.createTarget', { url: extensionURL + 'live.html?session=' + id });
  const { sessionId } = await a.browser.pipe.send('Target.attachToTarget', { targetId, flatten: true });
  await a.browser.pipe.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  const run = expression => a.browser.evaluate(expression, sessionId);
  await until(() => run("!!document.querySelector('#status.live')").catch(() => false), 'the live view', 20000);
  // each tab as it stands there: the middle of its picture, and its words
  const tabs = () => run(`(() => {
    const middle = c => { if (!c || c.hidden || !c.width) return null; const k = new OffscreenCanvas(c.width, c.height), g = k.getContext('2d'); g.drawImage(c, 0, 0); return [...g.getImageData(c.width >> 1, c.height * 0.8 | 0, 1, 1).data].slice(0, 3); };
    const large = document.querySelector('#at-work');
    return { large: large.hidden ? null : { title: large.querySelector('[data-title]').textContent, agent: large.querySelector('[data-agent]').textContent, tag: large.querySelector('[data-tag]').textContent,
        why: large.querySelector('[data-why]').hidden ? null : large.querySelector('[data-why]').textContent, colour: middle(large.querySelector('canvas')) },
      small: [...document.querySelectorAll('#tabs li')].map(li => ({ group: li.closest('.live-group').querySelector('h3')?.textContent, title: li.querySelector('b').textContent, note: li.querySelector('small').hidden ? null : li.querySelector('small').textContent,
        age: li.querySelector('time').textContent, colour: middle(li.querySelector('canvas')) })), words: document.body.innerText };
  })()`);
  const picture = async name => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, name + '.png'), Buffer.from((await a.browser.pipe.send('Page.captureScreenshot', {}, sessionId)).data, 'base64'));
  };
  return { targetId, run, tabs, picture, close: () => a.browser.pipe.send('Target.closeTarget', { targetId }) };
}

const paint = (a, tab, name, extra = '') => a.run(tab.targetId, `document.title = ${JSON.stringify('Page ' + name)}; document.body.style.background = 'rgb(${COLOURS[name]})'; ${extra}; 1`);

// Many tabs that all move, on purpose: does the view stand still, and does work in the tabs wait for it? Turns of ten
// seconds with the view in front and behind another tab, where it asks for nothing.
async function load(a, view) {
  const tabs = [];
  for (let i = (await view.tabs()).small.length; i < MANY; i++) {
    const tab = await a.open(helpers[i % 3][0], 'busy' + i);
    await a.run(tab.targetId, "document.body.insertAdjacentHTML('beforeend', '<canvas id=c width=900 height=500></canvas>'); let n = 0; const g = c.getContext('2d'); setInterval(() => { g.fillStyle = 'hsl(' + (n += 7) % 360 + ' 70% 50%)'; g.fillRect(0, 0, 900, 500); }, 100); 1");
    tabs.push(tab);
  }
  await until(async () => (await view.tabs()).small.length === MANY, MANY + ' tabs', 60000);
  await sleep(5000);
  await view.run("window.gaps = []; { let last = performance.now(); const frame = t => { if (!document.hidden && last) gaps.push(t - last); last = t; requestAnimationFrame(frame); }; requestAnimationFrame(frame); document.addEventListener('visibilitychange', () => { last = 0; }); } 1");
  const { targetId: other } = await a.browser.pipe.send('Target.createTarget', { url: 'about:blank' });
  const clicks = { open: [], behind: [] };
  for (const turn of Array.from({ length: Math.max(2, Math.round(SECONDS / 10)) }, (_, i) => i % 2 ? 'behind' : 'open')) {
    await a.browser.pipe.send('Target.activateTarget', { targetId: turn === 'open' ? view.targetId : other });
    await sleep(1500);
    for (const end = Date.now() + 8500; Date.now() < end;) {
      const tab = tabs[clicks.open.length % tabs.length], at = performance.now();
      await a.press(tab);
      clicks[turn].push(performance.now() - at);
      await sleep(250);
    }
  }
  await a.browser.pipe.send('Target.activateTarget', { targetId: view.targetId });
  await sleep(4000);
  const at = (list, share) => Math.round(list.toSorted((x, y) => x - y)[Math.floor(list.length * share)]);
  const gaps = (await view.run('gaps')).slice(5), seen = await view.tabs();
  console.log('  ' + JSON.stringify({ tabs: MANY, clicks: Object.fromEntries(Object.entries(clicks).map(([k, v]) => [k, [v.length, at(v, 0.5), at(v, 0.95)]])), frames: gaps.length, frameGap: [at(gaps, 0.5), at(gaps, 0.99), Math.round(Math.max(...gaps))], pictures: seen.small.filter(t => t.colour).length, ages: seen.small.map(t => t.age).join(' ') }));
  await view.picture('live-many');
  assert.ok(at(gaps, 0.99) <= 100, 'the view does not stand still');
}

async function watch(exe) {
  const a = await asideBrowser(exe);
  try {
    await a.inPage(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { tabVideo: true } }));
    a.session(main);
    for (const [id, call, title] of helpers) a.session(id, { parent: main, call, title });
    a.person(main, 'Record this: compare the shops');
    a.turn(main);
    const first = await a.start('key-main', main, 'red');
    const { sessionId: id } = await a.command('cmd=status&key=key-main');
    for (const [helper, call] of helpers) { a.spawn(main, call); a.turn(helper); a.agent(helper, 'First result.'); }
    const tabs = { red: first, green: await a.open(helpers[0][0], 'green'), blue: await a.open(helpers[0][0], 'blue'), violet: await a.open(helpers[1][0], 'violet'), teal: await a.open(helpers[2][0], 'teal') };
    for (const name of Object.keys(tabs)) await paint(a, tabs[name], name);
    await until(async () => (await a.command('cmd=health&check=pages&key=key-main')).tabCounts?.capturedTabs === 5, 'five tabs', 40000);
    const view = await live(a, id);
    // each tab was worked in once, so that each has had its picture
    for (const name of Object.keys(tabs)) { await a.press(tabs[name]); await sleep(1500); }
    const seen = await until(async () => {
      const s = await view.tabs();
      return s.small.length === 5 && s.small.every(t => t.note === 'Shown large' || t.colour) && s.large?.colour && s.small.some(t => t.group === 'Prices') && s;
    }, 'a picture of every tab', 60000).catch(async e => { console.log(JSON.stringify(await view.tabs(), null, 1)); await view.picture('fail'); throw e; });
    await view.picture('live');
    for (const t of seen.small) if (t.colour) assert.ok(near(t.colour, COLOURS[t.title.slice(5)]), t.title + ' has its own picture: ' + t.colour);
    assert.ok(near(seen.large.colour, COLOURS[seen.large.title.slice(5)]));
    const groups = Object.groupBy(seen.small, t => t.group);
    assert.deepEqual(Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.map(t => t.title)])), { 'Main agent': ['Page red'], Prices: ['Page green', 'Page blue'], Pictures: ['Page violet'], Returns: ['Page teal'] });
    assert.doesNotMatch(seen.words, /Subagent \d/);

    // the large place follows the work, and its picture what happens there
    await a.press(tabs.green);
    await until(async () => (await view.tabs()).large.title === 'Page green', 'the tab at work');
    await paint(a, tabs.green, 'red', 'document.title = "Page green"');
    const changed = Date.now();
    await until(async () => near((await view.tabs()).large.colour, COLOURS.red), 'the change in it');
    console.log('  a change in the tab at work is there after', Date.now() - changed, 'ms');
    await paint(a, tabs.green, 'green');

    // a readable password: its page is in no picture
    const secret = await a.open(main, 'secret');
    await paint(a, secret, 'secret', "document.body.insertAdjacentHTML('beforeend', '<input type=text name=password value=hunter2-shown style=\"position:fixed;left:300px;top:100px\">')");
    await until(async () => (await view.tabs()).small.some(t => t.title === 'Page secret'), 'the new tab', 30000);
    await a.press(secret);
    const covered = await until(async () => { const s = await view.tabs(); assert.ok(!near(s.large.colour, COLOURS.secret) && !s.small.some(t => near(t.colour, COLOURS.secret)), 'no picture of a readable password'); return /password/.test(s.large.why) && s; }, 'the reason', 30000);
    console.log('  ' + covered.large.why);
    await view.picture('live-password');

    // A place is hidden by hand only after Stop. A row that holds one all the same shows no picture of that tab. What the
    // person excludes or blurs while it records is gone at once.
    const store = list => a.inPage(async (id, list) => {
      const { openDB } = await import('./db.js'), t = (await openDB()).transaction('sessions', 'readwrite'), rows = t.objectStore('sessions');
      rows.get(id).onsuccess = ({ target }) => rows.put({ ...target.result, blurNodes: list });
      await new Promise((done, no) => { t.oncomplete = done; t.onerror = no; });
    }, id, list);
    const show = tabId => until(async () => (await view.tabs()).small.every(t => t.title !== 'Page ' + tabId || t.colour), 'the picture again', 20000);
    await a.press(tabs.red);
    const row = (await a.read(id)).tabs.find(t => t.url.endsWith('/blue')).tabId;
    const refused = await a.inPage((id, tabId) => chrome.runtime.sendMessage({ cmd: 'session.blurNodes', id, blurNodes: [{ nodeId: 7, tabId, text: '' }] }), id, row);
    assert.deepEqual(refused, { refused: 'live' });
    await store([{ nodeId: 7, tabId: row, text: '' }]);
    await until(async () => { const t = (await view.tabs()).small.find(t => t.title === 'Page blue'); return !t.colour && /You hid/.test(t.note); }, 'a tab with a hidden place');
    await store([]);
    await show('blue');
    const settings = change => a.inPage(async change => { const { abxSettings } = await chrome.storage.local.get('abxSettings'); await chrome.storage.local.set({ abxSettings: { ...abxSettings, ...change } }); }, change);
    await settings({ blur: { enabled: true, chosen: true, names: true, amounts: false, terms: [] } });
    await until(async () => { const s = await view.tabs(); return !s.large.colour && s.small.every(t => !t.colour) && /Blur is on/.test(s.large.why); }, 'blur');
    await settings({ blur: { enabled: false, chosen: true, names: true, amounts: false, terms: [] } });
    await show('blue');
    await a.shut(tabs.violet);
    await until(async () => !(await view.tabs()).small.some(t => t.title === 'Page violet'), 'a closed tab to go');

    if (MANY) await load(a, view);
    for (const [helper] of helpers) a.turn(helper, false);
    const { sessionId } = await a.command('cmd=stop&export=none&key=key-main');
    assert.equal(sessionId, id);
    await until(() => view.run("location.pathname === '/viewer.html'").catch(() => false), 'the saved recording', 30000).catch(async e => { await view.picture('fail'); console.log(await view.run('location.href + document.body.innerText.slice(0, 300)')); throw e; });
    await view.close();
  } finally { await a.close(); }
}

for (const { name, exe } of browsers()) {
  console.log(name);
  await watch(exe);
}
console.log('ok');
