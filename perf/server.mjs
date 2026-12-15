// Tiny deterministic HTTP server for the perf pages. Run standalone with
//   node perf/server.mjs [--port 8710]
// Pages are reachable per type on their own host name (Chromium resolves *.localhost to loopback):
//   http://mail.localhost:8710/   gmail-like inbox (large inlined CSS, ~4k nodes, live mutations, hash routes)
//   http://feed.localhost:8710/   long feed with infinite scroll and local SVG images
//   http://crm.localhost:8710/    GoHighLevel-like CRM with contact forms and pushState routes
//   http://ads.localhost:8710/    ads dashboard with a canvas chart redrawn 10x/s
//   http://tube.localhost:8710/   video page with a playing <video> and live counters/chat
// The same pages are also served path-based for plain 127.0.0.1: /mail/, /feed/, /crm/, /ads/, /tube/.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PAGES = path.join(here, 'pages');
export const PAGE_TYPES = ['mail', 'feed', 'crm', 'ads', 'tube'];

const sandbox = {};
new Function('globalThis', fs.readFileSync(path.join(PAGES, 'fake.js'), 'utf8'))(sandbox);
const Fake = sandbox.FakeData;

// ~500 kB of deterministic CSS, the shape of a webmail client's inlined stylesheet.
export function bigCss(seed, targetBytes = 520 * 1024) {
  const f = Fake.make(seed);
  const props = [
    () => `display:${f.pick(['flex', 'block', 'inline-flex', 'grid', 'none', 'inline-block'])}`,
    () => `padding:${f.int(0, 24)}px ${f.int(0, 24)}px`,
    () => `margin:${f.int(0, 16)}px`,
    () => `color:#${f.int(0, 0xffffff).toString(16).padStart(6, '0')}`,
    () => `background-color:rgba(${f.int(0, 255)},${f.int(0, 255)},${f.int(0, 255)},.${f.int(1, 9)})`,
    () => `font:${f.int(400, 700)} ${f.int(11, 18)}px/${f.int(14, 24)}px "Google Sans",Roboto,Arial,sans-serif`,
    () => `border-radius:${f.int(0, 24)}px`,
    () => `box-shadow:0 ${f.int(0, 4)}px ${f.int(0, 12)}px rgba(60,64,67,.${f.int(1, 3)})`,
    () => `transition:${f.pick(['opacity', 'transform', 'background-color', 'box-shadow'])} .${f.int(1, 4)}s cubic-bezier(.4,0,.2,1)`,
    () => `max-width:${f.int(40, 1200)}px`,
    () => `z-index:${f.int(0, 1000)}`,
    () => `letter-spacing:.${f.int(0, 30)}px`,
    () => `white-space:${f.pick(['nowrap', 'normal', 'pre-wrap'])}`,
    () => `overflow:${f.pick(['hidden', 'auto', 'visible'])}`,
  ];
  const cls = () => { let s = ''; const n = f.int(3, 6); for (let i = 0; i < n; i++) s += String.fromCharCode(97 + f.int(0, 25)); return s + f.int(0, 99); };
  let out = '';
  while (out.length < targetBytes) {
    const sel = f.r() < 0.2 ? `.${cls()} .${cls()}:hover` : f.r() < 0.1 ? `[jscontroller="${cls()}"] .${cls()}` : `.${cls()}`;
    const n = f.int(2, 7);
    const body = [];
    for (let i = 0; i < n; i++) body.push(f.pick(props)());
    out += `${sel}{${body.join(';')}}\n`;
    if (f.r() < 0.01) out += `@media (max-width:${f.int(600, 1400)}px){.${cls()}{display:none}}\n`;
  }
  return out;
}

const cssCache = new Map();
function svg(n) {
  const f = Fake.make(1000 + n);
  const c1 = `hsl(${f.int(0, 359)},${f.int(40, 80)}%,${f.int(45, 70)}%)`;
  const c2 = `hsl(${f.int(0, 359)},${f.int(40, 80)}%,${f.int(30, 55)}%)`;
  let shapes = '';
  for (let i = 0; i < 6; i++) shapes += `<circle cx="${f.int(0, 640)}" cy="${f.int(0, 360)}" r="${f.int(20, 120)}" fill="${f.pick([c1, c2, '#fff'])}" opacity=".${f.int(2, 8)}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs><rect width="640" height="360" fill="url(#g)"/>${shapes}</svg>`;
}

function typeFor(req, url) {
  const host = (req.headers.host || '').split(':')[0];
  const sub = host.endsWith('.localhost') ? host.slice(0, -'.localhost'.length) : '';
  if (PAGE_TYPES.includes(sub)) return { type: sub, base: '/' };
  const seg = url.pathname.split('/')[1];
  if (PAGE_TYPES.includes(seg)) return { type: seg, base: `/${seg}/` };
  return null;
}

function send(res, status, type, body, extra = {}) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...extra });
  res.end(body);
}

export async function startServer({ port = 8710, host = '127.0.0.1', perTabCss = false, heavy = false } = {}) {
  // Heavy pages (perf/heavy.mjs): gmail/tube/x/li.localhost, generated once per seed.
  const heavyMod = heavy ? await import('./heavy/pages.mjs') : null;
  const heavyCache = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (p === '/_/fake.js' || p === '/_/common.js') {
      return send(res, 200, 'text/javascript; charset=utf-8', fs.readFileSync(path.join(PAGES, p.slice(3))));
    }
    if (p === '/_/push') {
      // Long-poll stand-in for a push channel: network callbacks are not throttled in background tabs,
      // timers are. Pages use this to emit live mutations at a steady rate like a webmail client.
      const ms = Math.min(5000, Math.max(10, Number(url.searchParams.get('ms')) || 100));
      const t = setTimeout(() => send(res, 200, 'application/json', `{"t":${Date.now()}}`), ms);
      req.on('close', () => clearTimeout(t));
      return;
    }
    let m = p.match(/^\/_\/img\/(\d+)\.svg$/);
    if (m) return send(res, 200, 'image/svg+xml', svg(Number(m[1])), { 'cache-control': 'max-age=3600' });
    if (p === '/_/media/clip.webm') {
      const file = path.join(PAGES, 'media', 'clip.webm');
      const stat = fs.statSync(file);
      const range = req.headers.range && req.headers.range.match(/bytes=(\d*)-(\d*)/);
      if (range) {
        const start = range[1] ? Number(range[1]) : 0;
        const end = range[2] ? Number(range[2]) : stat.size - 1;
        res.writeHead(206, { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${stat.size}`, 'content-length': end - start + 1 });
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(200, { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': stat.size });
      return fs.createReadStream(file).pipe(res);
    }
    if (p === '/favicon.ico') return send(res, 204, 'text/plain', '');
    if (heavyMod) {
      const sub = (req.headers.host || '').split(':')[0].replace(/\.localhost$/, '');
      if (heavyMod.HEAVY_TYPES.includes(sub) && p === '/') {
        const key = sub + ':' + (Number(url.searchParams.get('seed')) || 1);
        if (!heavyCache.has(key)) heavyCache.set(key, heavyMod.heavyPage(sub, Number(url.searchParams.get('seed')) || 1));
        return send(res, 200, 'text/html; charset=utf-8', heavyCache.get(key));
      }
    }
    const t = typeFor(req, url);
    if (!t) {
      const links = PAGE_TYPES.map((x) => `<li><a href="/${x}/">${x}</a></li>`).join('');
      return send(res, 200, 'text/html; charset=utf-8', `<!doctype html><title>Offview perf pages</title><ul>${links}</ul>`);
    }
    let html = fs.readFileSync(path.join(PAGES, `${t.type}.html`), 'utf8');
    const seed = Number(url.searchParams.get('seed')) || 1;
    if (t.type === 'mail') {
      // The stylesheet is app code, identical in every tab of the same webmail app (as in Gmail);
      // only the mailbox content differs per tab. --per-tab-css restores the older per-seed CSS.
      const cssSeed = perTabCss ? seed : 1;
      if (!cssCache.has(cssSeed)) cssCache.set(cssSeed, bigCss(cssSeed));
      html = html.replace('/*BIGCSS*/', cssCache.get(cssSeed));
    }
    html = html.replace('<!--BASE-->', `<script>window.PERF_BASE=${JSON.stringify(t.base)};</script>`);
    return send(res, 200, 'text/html; charset=utf-8', html);
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--port');
  const port = i > 0 ? Number(process.argv[i + 1]) : 8710;
  startServer({ port }).then(() => console.log(`perf pages on http://mail.localhost:${port}/ (also feed, crm, ads, tube)`));
}
