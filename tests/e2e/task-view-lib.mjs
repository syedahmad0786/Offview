// A synthetic Aside-style task for the Task view: many tabs on made-up sites, recorded with the shipped capture library
// while they really load, scroll, take clicks and typing, and change by themselves; one main agent and two helpers.
//   node tests/e2e/task-view-lib.mjs out.json [tabs] [seconds] [heavy]
// heavy: long tables, a detailed map, and dashboards that redraw every second, as real work pages do.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SITES = [
  ['find', 'Search', '#2F5D62', 'riverside venue porto 40 people'], ['venue', 'Casa do Rio', '#8A3B12', 'Riverside hall for 60'],
  ['venue', 'Armazem 22', '#264653', 'Old warehouse, seats 48'], ['venue', 'Quinta Alta', '#606C38', 'Vineyard house, seats 40'],
  ['map', 'City map', '#3A5A40', 'Walking distance'], ['table', 'Train times', '#1D3557', 'Lisbon to Porto, 14 May'],
  ['table', 'Flights', '#5F0F40', 'Fares for 38 people'], ['chart', 'Weather', '#0B525B', 'Porto in May'],
  ['menu', 'Mesa Norte', '#9C6644', 'Group menu'], ['menu', 'Forno Velho', '#7F5539', 'Tasting menu'],
  ['form', 'Table booking', '#33415C', 'Thursday, 38 guests'], ['board', 'Offsite board', '#4A4E69', 'Who does what'],
  ['doc', 'Offsite plan', '#3D405B', 'Draft agenda'], ['table', 'Hotels', '#6D597A', 'Rooms near the river'],
  ['chart', 'Budget', '#344E41', 'Spent so far'], ['article', 'Boat trips', '#1B4965', 'Two hours on the Douro'],
  ['board', 'Team calendar', '#774936', 'May'], ['article', 'Walking tour', '#582F0E', 'Ribeira in 90 minutes'],
];
export const site = i => { const s = SITES[i % SITES.length], n = Math.floor(i / SITES.length); return { kind: s[0], name: s[1] + (n ? ' ' + (n + 1) : ''), color: s[2], line: s[3], host: s[1].toLowerCase().replace(/[^a-z0-9]+/g, '-') + (n ? n + 1 : '') + '.test' }; };

const HEAVY = {
  table: () => '<table>' + Array.from({ length: 1500 }, (_, i) => '<tr>' + Array.from({ length: 9 }, (_, k) => '<td>' + (k ? '<span class="n">' + (i * 7 + k * 13) % 997 + '</span>' : 'Order ' + (4000 + i)) + '</td>').join('') + '</tr>').join('') + '</table>',
  map: () => '<svg width="1180" height="640" style="background:#e8efe4">' + Array.from({ length: 2600 }, (_, i) => '<path d="M' + (i * 37) % 1180 + ' ' + (i * 53) % 640 + 'l' + (6 + i % 17) + ' ' + (i % 11) + 'l-' + (i % 13) + ' ' + (5 + i % 9) + 'z" fill="hsl(' + (i * 7) % 360 + ' 35% 70%)" stroke="#fff"/>').join('') + '<circle class="pin" r="9" cx="50" cy="50" fill="#e76f51"/></svg>',
  dash: () => '<div class="g">' + Array.from({ length: 12 }, (_, k) => '<div class="c"><b>Metric ' + (k + 1) + '</b> <span class="n">0</span><svg width="320" height="130">' + Array.from({ length: 60 }, (_, i) => '<rect class="r" x="' + i * 5.2 + '" y="20" width="4" height="80" fill="#1b4965"/>').join('') + '</svg></div>').join('') + '</div>',
};
const HEAVY_TICK = "let h=0;setInterval(()=>{h++;const n=document.querySelectorAll('.n');for(let i=0;i<40&&n.length;i++)n[(h*41+i*17)%n.length].textContent=(h*31+i*7)%997;document.querySelectorAll('.r').forEach((r,i)=>{if((i+h)%4==0){const v=20+(i*29+h*17)%100;r.setAttribute('height',v);r.setAttribute('y',130-v)}});const q=document.querySelector('.pin');if(q){q.setAttribute('cx',50+h*13%1100);q.setAttribute('cy',50+h*7%540)}},1000)";
const css = c => 'body{margin:0;font:16px/1.5 Georgia,serif;color:#222;background:#fbfaf8}header{background:' + c + ';color:#fff;padding:22px 48px;font:600 26px system-ui;display:flex;justify-content:space-between}main{padding:34px 48px;max-width:1100px}h1{font:600 40px/1.15 system-ui;margin:0 0 18px}.g{display:grid;grid-template-columns:repeat(3,1fr);gap:22px}.c{background:#fff;border:1px solid #ddd;border-radius:10px;padding:18px;min-height:110px}.p{height:120px;border-radius:8px;background:linear-gradient(135deg,' + c + ',#e9c46a);margin-bottom:12px}table{width:100%;border-collapse:collapse;font:18px system-ui}td,th{border-bottom:1px solid #ddd;padding:13px;text-align:left}button{background:' + c + ';color:#fff;border:0;border-radius:8px;padding:13px 24px;font:600 17px system-ui}input{font:18px system-ui;padding:12px;width:420px;border:1px solid #aaa;border-radius:8px;margin-right:12px}.on{outline:4px solid #e76f51;background:#fff3ec}';
function html(s, heavy) {
  const cards = (n, f) => '<div class="g">' + Array.from({ length: n }, (_, i) => '<div class="c">' + f(i) + '</div>').join('') + '</div>';
  const rows = (h, n, f) => '<table><tr>' + h.map(x => '<th>' + x + '</th>').join('') + '</tr>' + Array.from({ length: n }, (_, i) => '<tr>' + f(i).map(x => '<td>' + x + '</td>').join('') + '</tr>').join('') + '</table>';
  const body = {
    find: () => '<p><input id="q" aria-label="Search"><button id="go">Search</button></p><div id="live"></div>' + cards(9, i => '<b>Result ' + (i + 1) + '</b><p>Hall near the river, seats ' + (30 + i * 6) + '</p>'),
    venue: () => '<div class="p" style="height:300px"></div><p>Light room beside the water, with a kitchen and a terrace.</p><button id="go">Check 14 May</button><div id="live"></div>' + cards(6, i => '<div class="p"></div>Room ' + (i + 1)),
    map: () => '<svg id="live" width="1080" height="560" style="background:#e8efe4"><path d="M0 380 C300 300 500 480 1080 360" stroke="#7fb3d5" stroke-width="70" fill="none"/><path d="M60 60 L400 220 L700 180 L1000 80 M400 220 L380 520 M700 180 L760 520" stroke="#fff" stroke-width="16" fill="none"/><circle id="dot" cx="80" cy="70" r="17" fill="#e76f51"/></svg><p><button id="go">Walk from station</button></p>',
    table: () => rows(['Leaves', 'Arrives', 'Seats', 'Price'], 12, i => [(7 + i) + ':10', (10 + i) + ':02', '<span class="n">' + (80 - i * 5) + '</span>', (24 + i * 3) + ' EUR']) + '<p><button id="go">Choose</button></p>',
    chart: () => '<div id="live" style="display:flex;align-items:flex-end;gap:14px;height:420px;border-bottom:2px solid #888">' + Array.from({ length: 14 }, (_, i) => '<i class="b" style="display:block;width:56px;background:' + s.color + ';height:' + (90 + (i * 53) % 280) + 'px"></i>').join('') + '</div><p><button id="go">Next week</button></p>',
    menu: () => cards(9, i => '<b>' + ['Caldo verde', 'Grilled octopus', 'Cod and cream', 'Roast lamb', 'Orange cake', 'Cheese plate', 'Bean stew', 'Sardines', 'Rice pudding'][i] + '</b><p>' + (9 + i * 2) + ' EUR</p>') + '<p><button id="go">Group menu</button></p>',
    form: () => '<p><input id="q" aria-label="Guests"></p>' + cards(6, i => (17 + i) + ':30') + '<p><button id="go">Ask for table</button></p>',
    board: () => cards(12, i => '<b>' + ['Venue', 'Trains', 'Dinner', 'Rooms', 'Boat', 'Budget', 'Agenda', 'Menus', 'Photos', 'Badges', 'Music', 'Weather'][i] + '</b><p class="n">open</p>') + '<p><button id="go">Update</button></p>',
    doc: () => '<div contenteditable id="q" style="min-height:420px;border:1px solid #ddd;padding:26px;background:#fff"><b>Thursday</b><br></div><p><button id="go">Save</button></p>',
    article: () => '<div class="p" style="height:260px"></div>' + '<p>The boat leaves from the lower quay every hour and turns below the last bridge. Groups can hire the upper deck.</p>'.repeat(9) + '<button id="go">Prices</button>',
  }[s.kind]();
  const tick = { map: "let k=0;setInterval(()=>{k+=.02;dot.setAttribute('cx',80+k*320%900);dot.setAttribute('cy',70+k*140%420)},200)", chart: "setInterval(()=>document.querySelectorAll('.b').forEach((b,i)=>b.style.height=90+(i*53+Date.now()/40)%280+'px'),500)",
    table: "let j=0;setInterval(()=>{const a=document.querySelectorAll('.n');a[j++%a.length].textContent=Math.floor(20+Math.random()*60)},700)", board: "let j=0;setInterval(()=>{const a=document.querySelectorAll('.n');const e=a[j++%a.length];e.textContent=e.textContent==='open'?'done':'open'},1500)" }[s.kind] || '';
  return '<!doctype html><meta charset=utf-8><title>' + s.name + '</title><style>' + css(s.color) + '</style><header><span>' + s.name + '</span><span>' + s.host + '</span></header><main><h1>' + s.line + '</h1>' + body + (heavy ? HEAVY[heavy]() : '') + '</main><script>document.querySelector("#go").onclick=e=>{const c=document.querySelectorAll(".c,tr,.p");c[Math.min(2,c.length-1)]?.classList.add("on");e.target.textContent="Done";document.querySelector("#live")?.insertAdjacentHTML("beforeend","")};' + tick + (heavy ? ';' + HEAVY_TICK : '') + '</script>';
}

const CALL = n => String(n).padStart(24, '0');
const helper = id => ({ id, parentId: 1, kind: 'aside', call: CALL(id) });
const REPORT = `The plan is ready. Everything below is checked on the venues' own pages.

## Where and when

- **Venue:** Casa do Rio, both days. It seats 60 and has a terrace.
- **Train:** the 9:10, which arrives at 12:02. All 38 seats fit in two coaches.
- **Dinner:** Mesa Norte on Thursday at 20:00, with the group menu.

## Costs

| Item | Per person | Total |
|---|---|---|
| Train | 30 EUR | 1,140 EUR |
| Dinner | 19 EUR | 722 EUR |

## What I need from you

1. May I send the booking request to Casa do Rio?
2. Does anyone need a vegetarian or vegan menu?`;
// The rows of the chat and who worked: as a recorder keeps them (session.agents, startedAt, did, files).
export function chatRows(start, ms) {
  const at = f => Math.round(start + ms * f);
  const row = (f, role, intent, text, actor, more = {}) => ({ tabId: 0, ts: at(f), kind: 'chat', role, ...(intent && { intent }), text, src: 'aside', task: actor || 1, ...(actor && { actor: helper(actor) }), ...more });
  const step = (f, text, actor, did) => row(f, 'agent', 'action', text, actor, did && { did });
  return [
    row(0, 'person', 'instruction', 'Plan our two-day team offsite in Porto for 38 people on 14 and 15 May. Compare venues, trains, dinner and rooms, and draft the agenda. Use helpers for food and travel.'),
    row(.045, 'agent', 'plan', 'I’ll look for riverside venues first. One helper takes travel, the other takes dinner, so I can write the agenda as their answers come in.', null, { startedAt: at(.02) }),
    step(.07, 'Search for riverside venues'), step(.1, 'Open three venues that seat 40 or more'),
    row(.13, 'person', '', 'Find the best train from Lisbon to Porto on 14 May for 38 people, before 13:00. Compare fares and check that the seats are together. Return one recommendation with the price per person.', 2),
    row(.15, 'person', '', 'Find a restaurant near the river that can seat 38 on Thursday evening. Compare group menus and prices. Do not book anything.', 3),
    row(.17, 'agent', '', 'I’ll read the timetable first, then the group fares.', 2, { startedAt: at(.155) }), row(.19, 'agent', '', 'Two places are close enough to walk to. I’ll compare their menus.', 3, { startedAt: at(.175) }),
    step(.22, 'Check Casa do Rio on 14 May'), step(.25, 'Read the morning trains', 2, { read: 3 }), step(.29, 'Open the Mesa Norte menu', 3),
    row(.36, 'agent', '', '**Casa do Rio** is free on 14 May and seats 60. Armazem 22 is closer to the station but holds only 48, which is tight with tables.', null, { startedAt: at(.32) }),
    step(.4, 'Compare fares for 38 people', 2, { searches: 1, read: 2 }), step(.44, 'Ask for a table for 38', 3),
    step(.5, 'Measure the walk from the station'), step(.56, 'Update the offsite board', null, { edited: 2, added: 31, removed: 4 }),
    row(.64, 'agent', 'result', '**Take the 9:10.** It arrives at 12:02 and has 74 free seats.\n\n- Price: 30 EUR each with the group fare\n- Two reserved coaches, next to each other\n- The 10:10 costs 3 EUR more and arrives after lunch starts', 2, { startedAt: at(.6) }),
    step(.7, 'Draft the agenda', null, { edited: 1, added: 46 }),
    row(.78, 'agent', 'result', '**Mesa Norte** can seat 38 on Thursday at 20:00.\n\n- Group menu: 19 EUR, three courses\n- 7 minutes on foot from the venue\n- **Not checked:** vegan options, which the page does not mention', 3, { startedAt: at(.74) }),
    step(.84, 'Check the budget'),
    row(.95, 'agent', 'result', REPORT, null, { startedAt: at(.88), files: [{ kind: 'file', name: 'offsite-agenda.md' }, { kind: 'file', name: 'budget.csv' }] }),
  ];
}
export const taskAgents = (start, ms) => {
  const at = f => Math.round(start + ms * f);
  return [{ id: 1, parentId: null, kind: 'aside', title: 'Plan the Porto offsite', model: 'claude-opus-5-6', state: 'complete', startedAt: start, endedAt: at(.95) },
    { id: 2, parentId: 1, kind: 'aside', title: 'Trains and fares', model: 'gpt-6.2-sol', state: 'complete', startedAt: at(.13), endedAt: at(.64) },
    { id: 3, parentId: 1, kind: 'aside', title: 'Dinner for 38', model: 'claude-opus-5-5', state: 'complete', startedAt: at(.15), endedAt: at(.78) }];
};
// travel tabs belong to the first helper, food tabs to the second, the rest to the main agent
export const ownerOf = i => ({ table: 2, menu: 3, form: 3 })[site(i).kind] || 1;

// A copy of the extension in which a recording counts as long after 30 seconds and is loaded in parts of 12.
export function shortParts() {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'task-long-')), file = path.join(copy, 'core/replay-window.js');
  fs.cpSync(path.join(root, 'extension'), copy, { recursive: true });
  let source = fs.readFileSync(file, 'utf8');
  for (const [name, ms] of [['REPLAY_WINDOW_MS', 12000], ['LONG_REPLAY_MS', 30000]]) {
    const next = source.replace(new RegExp('(' + name + ' = )[^;]+'), '$1' + ms);
    if (next === source) throw new Error(name + ' was not found');
    source = next;
  }
  fs.writeFileSync(file, source);
  return copy;
}

export async function recordTask({ tabs = 18, seconds = 60, heavy = false } = {}) {
  const lib = fs.readFileSync(path.join(root, 'extension/lib/afr-capture.js'), 'utf8');
  const browser = await chromium.launch({ channel: 'chromium' });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.route('**/*', r => { const i = Array.from({ length: tabs }, (_, k) => k).find(k => site(k).host === new URL(r.request().url()).host); return i == null ? r.fulfill({ status: 204 }) : r.fulfill({ contentType: 'text/html', body: html(site(i), heavy && ['table', 'map', 'dash'][i % 3]) }); });
  const events = Array.from({ length: tabs }, () => []), steps = [];
  await ctx.exposeBinding('__put', ({ page }, list) => events[page.__i].push(...JSON.parse(list)));
  await ctx.addInitScript({ content: lib + ';addEventListener("DOMContentLoaded",()=>{const q=[];rrwebRecord({emit:e=>q.push(e),sampling:{scroll:100,mousemove:50}});setInterval(()=>{if(q.length)__put(JSON.stringify(q.splice(0)))},200)})' });
  const start = Date.now(), end = start + seconds * 1000, wait = ms => new Promise(r => setTimeout(r, ms));
  const pages = [];
  const step = (i, kind, label) => steps.push({ sessionId: 'task', tabId: 101 + i, ts: Date.now(), kind, label, url: 'https://' + site(i).host + '/' });
  const open = async i => { const p = await ctx.newPage(); p.__i = i; pages[i] = p; step(i, 'open', 'Opened new tab'); step(i, 'nav', 'Went to ' + site(i).host); await p.goto('https://' + site(i).host + '/'); };
  const act = async i => { const p = pages[i], q = await p.$('#q');
    if (q) { await q.click(); step(i, 'click', 'Clicked field'); await p.keyboard.type(site(i).kind === 'doc' ? 'Train at 9:10, venue at noon, workshops until five, dinner at eight.' : site(i).line, { delay: 45 }); step(i, 'type', 'Typed in field'); }
    await p.mouse.move(300, 300, { steps: 6 }); const go = p.locator('#go'); await go.scrollIntoViewIfNeeded(); await go.hover(); await wait(250); await go.click(); step(i, 'click', 'Clicked "' + (await go.textContent()) + '"');
    await p.mouse.wheel(0, 260); step(i, 'scroll', 'Scrolled the page'); };
  // tabs open in the first two thirds; a tab is worked in soon after it opens and again near the end
  const gap = Math.min(seconds, 600) * 660 / tabs;
  for (let i = 0; i < tabs; i++) { const at = start + i * gap; await wait(Math.max(0, at - Date.now())); await open(i); await act(i); }
  for (let k = 0; Date.now() < end - 2500; k++) { await act((k * 5) % tabs).catch(() => {}); await wait(seconds > 300 ? 9000 : 900); }
  await wait(Math.max(0, end - Date.now()));
  await browser.close();
  const chunks = events.map((ev, i) => ({ sessionId: 'task', tabId: 101 + i, pageId: 'p' + i, t0: ev[0].timestamp, t1: ev.at(-1).timestamp, events: ev }));
  return { format: 'afr-session', version: 1, session: { id: 'task', name: 'Plan the Porto offsite', startedAt: start, endedAt: end, originalFields: true, agents: taskAgents(start, end - start) },
    tabs: chunks.map((c, i) => ({ sessionId: 'task', tabId: c.tabId, url: 'https://' + site(i).host + '/', title: site(i).line, status: 'live', openedAt: c.t0, agents: [{ id: ownerOf(i), from: c.t0, to: end }] })), chunks, steps: [...steps, ...chatRows(start, end - start)] };
}

if (process.argv[1]?.endsWith('task-view-lib.mjs') && process.argv[2]) {
  const d = await recordTask({ tabs: Number(process.argv[3] || 18), seconds: Number(process.argv[4] || 60), heavy: process.argv[5] === 'heavy' });
  fs.writeFileSync(process.argv[2], JSON.stringify(d));
  console.log(d.tabs.length + ' tabs, ' + d.chunks.reduce((n, c) => n + c.events.length, 0) + ' page events, ' + fs.statSync(process.argv[2]).size + ' bytes');
}
