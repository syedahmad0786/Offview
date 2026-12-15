import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const capture = await readFile(new URL('../extension/lib/afr-capture.js', import.meta.url), 'utf8');
const startedAt = Date.UTC(2026, 5, 6, 9);
const session = { id: 'demo', name: 'Demo 3-tab agent run', startedAt, endedAt: startedAt + 75600 };
const tabs = [], chunks = [], steps = [];
const browser = await chromium.launch({ channel: 'chromium' });
const context = await browser.newContext({ offline: true, viewport: { width: 1280, height: 800 } });

function landscape(sky, ridge, lake) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300">
    <rect width="480" height="300" fill="${sky}"/><circle cx="340" cy="92" r="58" fill="#fff1b5"/>
    <path fill="${ridge}" d="M0 178L118 46 258 196 406 96 480 156V300H0Z"/>
    <path fill="#19483e" d="M0 122L224 222 480 165V300H0Z"/>
    <path fill="${lake}" d="M0 216H480V300H0Z"/>
    <path stroke="#fff1b5" stroke-width="4" d="M295 231h84m-65 15h76m-91 16h51"/>
  </svg>`;
  return `<img alt="Lake and ridgeline" width="480" height="300" src="data:image/svg+xml,${encodeURIComponent(svg)}">`;
}

const morning = landscape('#f6c58c', '#c46546', '#478977');
const noon = landscape('#9cd8e1', '#447998', '#68b7be');
const dusk = landscape('#e5b7cb', '#88658d', '#53778b');
const stops = [
  ['Trailhead', 'Start at the stone gate beside the lake.'],
  ['Old footbridge', 'Cross the stream and turn uphill.'],
  ['Pine ridge', 'Follow the blue markers along the ridge.'],
  ['Lake overlook', 'Take the short spur for a view across the water.'],
  ['Shore path', 'Return along the quiet side of the lake.'],
];
const listings = rows => rows.map(([key, detail]) => `<article><strong>${key}</strong>${detail}</article>`).join('');

function fixture(section, title, image, content, rows) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>
  <style>
    *{box-sizing:border-box}body{margin:0 auto;width:1088px;color:#173c34;font:24px/1.4 sans-serif}
    header,article{display:flex;align-items:center;border-bottom:1px solid #acc6bc}
    header{justify-content:space-between;padding:28px 0;font:bold 18px monospace;letter-spacing:2px}
    main{display:flex;align-items:center;justify-content:space-between;margin:48px 0}
    img{border-radius:18px}section{width:560px}h1{font:normal 62px/1.1 serif;margin:0 0 20px}
    p{margin:16px 0 28px}input,button{font:inherit;border-radius:8px;padding:10px 16px}
    input{border:2px solid #879e95;width:310px;accent-color:#165b48}button{border:none;color:white;background:#165b48}
    label{display:flex;align-items:center;justify-content:space-between;margin:12px 0}input[type=checkbox],input[type=radio]{width:24px;height:24px}
    article{padding:32px 0}strong{width:300px}output{margin-left:24px;color:#165b48;font-weight:bold}
  </style>
  <header>${section}<span>WEEKEND FIELD GUIDE</span></header>
  <main><section><h1>${title}</h1>${content}</section>${image}</main>${listings(rows)}</html>`;
}

async function open(tabId, at, route, html) {
  const url = `https://${route}`;
  const page = await context.newPage();
  await page.route(url, r => r.fulfill({ contentType: 'text/html', body: html }));
  await page.goto(url);
  await page.evaluate(capture);
  const title = await page.title();
  const tab = tabs.find(t => t.tabId === tabId);
  const step = (ms, kind, label) => steps.push({ sessionId: session.id, tabId, ts: startedAt + ms, kind, label, url });
  if (!tab) {
    tabs.push({ sessionId: session.id, tabId, url, title, status: 'live' });
    step(at, 'open', 'Opened new tab');
  } else Object.assign(tab, { url, title });
  step(at, 'nav', `Went to ${route}`);
  const pageId = route;
  const flush = async () => {
    const events = await page.evaluate(() => window.events.splice(0));
    if (events.length) chunks.push({ sessionId: session.id, tabId, pageId, t0: events[0].timestamp, t1: events.at(-1).timestamp, events });
  };
  await page.evaluate(start => {
    window.events = [];
    window.time = start;
    window.stopCapture = rrwebRecord({
      emit({ type, data }) {
        if (type === 3 && data.source === 1) return;
        window.events.push({ type, data, timestamp: type === 3 ? window.time++ : start });
      },
    });
  }, startedAt + at);
  await flush();
  const focus = ms => step(ms, 'focus', 'Switched to this tab');
  async function point(ms, selector) {
    const el = page.locator(selector);
    const box = await el.boundingBox();
    const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2);
    await el.evaluate((node, { time, x, y }) => {
      const id = rrwebRecord.mirror.getId(node);
      const positions = [0, 1, 2, 3, 4].map(i => ({ x: x - 16 * i, y: y - 8 * i, timeOffset: -60 * i, id })).reverse();
      window.events.push({ type: 3, data: { source: 1, positions }, timestamp: time - 50 });
      window.time = time;
    }, { time: startedAt + ms, x, y });
    return { x, y };
  }
  async function click(ms, selector, label) {
    const { x, y } = await point(ms, selector);
    await page.mouse.click(x, y);
    step(ms, 'click', `Clicked${selector.startsWith('#') ? ' field' : ''} "${label}"`);
  }
  async function type(ms, selector, label, value) {
    await click(ms, selector, label);
    await page.evaluate(t => { window.time = t; }, startedAt + ms + 600);
    await page.locator(selector).fill(value);
    step(ms + 600, 'type', `Typed in "${label}"`);
  }
  async function scroll(ms, distance) {
    await page.evaluate(({ time, distance }) => {
      const id = rrwebRecord.mirror.getId(document);
      for (let i = 1; i <= 12; i++) {
        window.events.push({ type: 3, timestamp: time + 90 * i, data: { source: 3, id, x: 0, y: Math.round(distance * i / 12) } });
      }
    }, { time: startedAt + ms, distance });
  }
  async function close() {
    await page.evaluate(() => window.stopCapture());
    await flush();
    await page.close();
  }
  return { focus, step, point, click, type, scroll, close, page };
}

try {
  const trails = await open(101, 0, 'trails.test/explore', fixture('01 / TRAILS', 'Find a walk', morning,
    '<p>Explore quiet paths between the forest and the lake.</p><input id="search" aria-label="Trail search" placeholder="Trail search"> <button>Search</button>', stops));
  const weather = await open(102, 80, 'forecast.test/weekend', fixture('02 / FORECAST', 'Weekend outlook', noon,
    '<p>Clear skies on Saturday. A light shower is expected on Sunday afternoon.</p><button>Saturday forecast</button>',
    [['Saturday', 'Sunny · 18 °C'], ['Sunday', 'Showers · 15 °C']]));
  const plan = await open(103, 160, 'plan.test/new', fixture('03 / PLAN', 'Pack for the walk', dusk,
    `<label>Route<input id="route"></label><label>Start point<input id="start"></label>
    <label>Morning<input type="radio"></label><label>Water<input type="checkbox"></label>
    <label>Map<input type="checkbox"></label><button>Save plan</button><output>Draft</output>`, stops));
  await plan.page.evaluate(() => {
    document.querySelector('button').onclick = () => { document.querySelector('output').textContent = 'Plan saved'; };
  });
  trails.focus(1800);
  await trails.type(3200, '#search', 'Trail search', 'Pine');
  await trails.click(9700, 'button', 'Search');
  await trails.close();
  const result = await open(101, 10200, 'trails.test/results', fixture('01 / TRAILS', 'Pine ridge loop', morning,
    '<p>6 km · 2 hours · Moderate</p><p>A lakeside trail with an open ridge and five waypoints.</p><button>View route</button>', stops));
  weather.focus(18500);
  await weather.click(21800, 'button', 'Saturday forecast');
  await weather.close();
  const forecast = await open(102, 22500, 'forecast.test/saturday', fixture('02 / FORECAST', 'Saturday', noon,
    '<p>Best walking window: 8–11 am.</p><p>Clear all morning, with a gentle breeze from the lake.</p>',
    [13, 14, 16, 17, 18, 18, 17].map((t, i) => [`${8 + i}:00`, `${t} °C · Sunny`])));
  await forecast.scroll(27000, 320);
  forecast.step(27000, 'scroll', 'Scrolled the page');
  await forecast.close();
  plan.focus(32000);
  await plan.type(33400, '#route', 'Route', 'Pine loop');
  await plan.type(36900, '#start', 'Start point', 'Stone gate');
  await plan.click(40800, 'input[type=radio]', 'Morning');
  await plan.click(43900, 'input[type=checkbox] >> nth=0', 'Water');
  await plan.click(47200, 'input[type=checkbox] >> nth=1', 'Map');
  result.focus(51000);
  await result.click(54200, 'button', 'View route');
  await result.close();
  const route = await open(101, 54700, 'trails.test/pine-ridge', fixture('01 / TRAILS', 'Route notes', morning,
    '<p>Pine ridge loop · Clockwise</p><p>Follow the lakeshore east to reach the old footbridge.</p>', stops));
  await route.scroll(58800, 150);
  await route.close();
  plan.focus(67000);
  await plan.click(72100, 'button', 'Save plan');
  await plan.point(75600, 'output');
  await plan.close();
  steps.sort((a, b) => a.ts - b.ts);
  chunks.sort((a, b) => a.t0 - b.t0);
  const dump = { format: 'afr-session', version: 1, session, tabs, chunks, steps };
  await writeFile(new URL('sample-session.json', import.meta.url), JSON.stringify(dump) + '\n');
} finally {
  await browser.close();
}
