// Shared helpers for the blur e2e scripts: a static server for the repo and in-page check functions.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

export function serve() {
  const server = http.createServer((req, res) => {
    const p = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (!p.startsWith(root) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(p)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(p).pipe(res);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, origin: `http://127.0.0.1:${server.address().port}` })));
}

// Runs in the page. Returns which planted strings are covered by a highlight range or a blurred element.


export function coverageInPage({ docExpr, sensitive, clear, uncaught }) {
  const doc = eval(docExpr);
  const win = doc.defaultView;
  const hl = win.CSS.highlights.get('abx-blur');
  const rs = hl ? [...hl] : [];
  // Blurred when an ancestor has a filter, or the text itself is painted transparent with a blur shadow.
  const blurredEl = (el) => {
    const cs = win.getComputedStyle(el);
    if (cs.webkitTextFillColor === 'rgba(0, 0, 0, 0)' && cs.textShadow !== 'none') return true;
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const f = win.getComputedStyle(e).filter;
      if (f && f !== 'none') return true;
    }
    return false;
  };
  const texts = [];
  const w = doc.createTreeWalker(doc.body, 4);
  for (let n = w.nextNode(); n; n = w.nextNode()) if (!/^(SCRIPT|STYLE)$/.test(n.parentNode.nodeName)) texts.push(n);
  const covered = (node, s, e) => blurredEl(node.parentElement) ||
    rs.some((r) => { try { return r.isPointInRange(node, s) && r.isPointInRange(node, e) && !r.collapsed; } catch { return false; } });
  const touched = (node, s, e) => blurredEl(node.parentElement) ||
    rs.some((r) => { try { return !r.collapsed && r.intersectsNode(node) && !(r.endContainer === node && r.endOffset <= s) && !(r.startContainer === node && r.startOffset >= e); } catch { return false; } });
  const result = { sensitiveMissed: [], sensitiveFound: 0, clearHit: [], clearOk: 0, uncaught: [], ranges: rs.length };
  for (const n of texts) {
    const t = n.data;
    for (const s of sensitive) for (let i = t.indexOf(s); i >= 0; i = t.indexOf(s, i + 1)) {
      if (covered(n, i, i + s.length)) result.sensitiveFound++; else result.sensitiveMissed.push(s + ' @ ' + t.slice(0, 60));
    }
    for (const s of clear) for (let i = t.indexOf(s); i >= 0; i = t.indexOf(s, i + 1)) {
      if (touched(n, i, i + s.length)) result.clearHit.push(s + ' @ ' + t.slice(0, 60)); else result.clearOk++;
    }
    for (const u of uncaught) if (t.includes(u.text)) result.uncaught.push({ text: u.text, covered: covered(n, t.indexOf(u.text), t.indexOf(u.text) + u.text.length) });
  }
  return result;
}

// Runs in the page: counts rAF frames for ms and returns frame-time stats.
export function fpsInPage(ms) {
  return new Promise((resolve) => {
    const times = [];
    let last = performance.now();
    const t0 = last;
    function f(t) {
      times.push(t - last); last = t;
      if (t - t0 < ms) requestAnimationFrame(f);
      else {
        const s = times.slice(1).sort((a, b) => a - b);
        const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
        resolve({ fps: +(s.length / ((t - t0) / 1000)).toFixed(1), p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +s[s.length - 1].toFixed(1), long: s.filter((x) => x > 33.4).length });
      }
    }
    requestAnimationFrame(f);
  });
}
