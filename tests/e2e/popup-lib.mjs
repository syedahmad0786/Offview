// The real toolbar popup: CDP Extensions.triggerAction on a tab (the same path as a click on the icon), then the
// popup's own CDP target over a WebSocket (Playwright does not attach to extension popups).
import fs from 'node:fs';
import path from 'node:path';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function popupTarget(B) {
  for (let i = 0; i < 40; i++) {
    const list = await (await fetch('http://127.0.0.1:' + B.port + '/json')).json();
    const t = list.find((x) => x.url.startsWith('chrome-extension://' + B.extId + '/popup.html'));
    if (t) return t;
    await sleep(100);
  }
  return null;
}

// B: { port, extId, bc (browser CDP session) }. Returns { ev, shot, close, cdp } or null when no popup opened.
export async function openPopup(B, tabUrlPrefix, out = '.') {
  const tabs = (await B.bc.send('Target.getTargets', { filter: [{ type: 'tab' }] })).targetInfos;
  const t = tabs.find((x) => x.url.startsWith(tabUrlPrefix));
  await B.bc.send('Extensions.triggerAction', { id: B.extId, targetId: t.targetId });
  const pt = await popupTarget(B);
  if (!pt) return null;
  const ws = new WebSocket(pt.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  ws.onclose = () => { for (const [, r] of pending) r({ result: {} }); pending.clear(); };
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
  const cdp = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); setTimeout(() => { if (pending.has(i)) { pending.delete(i); r({ result: { result: { value: undefined } }, timeout: true }); } }, 8000); });
  const ev = async (fn, arg) => {
    const r = await cdp('Runtime.evaluate', { expression: '(' + fn + ')(' + JSON.stringify(arg === undefined ? null : arg) + ')', awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.result && r.result.exceptionDetails) { const x = r.result.exceptionDetails; throw new Error('popup: ' + ((x.exception && x.exception.description) || x.text)); }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  for (let i = 0; i < 50; i++) { if (await ev(() => document.body?.classList.contains('is-ready') || false)) break; await sleep(100); }
  const shot = async (file) => { const r = await cdp('Page.captureScreenshot', { format: 'png' }); if (r.result && r.result.data) fs.writeFileSync(path.join(out, file), Buffer.from(r.result.data, 'base64')); };
  const close = async () => { try { ws.send(JSON.stringify({ id: ++id, method: 'Runtime.evaluate', params: { expression: 'window.close()' } })); } catch (e) { /* closed */ } await sleep(300); ws.close(); };
  return { ev, shot, close, cdp };
}

// Evaluated in the popup: size, overflow and whether the footer is flush with the bottom and right edges.
export const measure = () => {
  const main = document.querySelector('main'); const foot = document.querySelector('.pp-foot');
  const fr = foot.getBoundingClientRect();
  return { w: innerWidth, h: innerHeight, sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight,
    bodyH: document.body.getBoundingClientRect().height, mainOver: main.scrollHeight - main.clientHeight, cut: [...document.querySelectorAll('.is-cut')].map((e) => e.id),
    gapBelow: Math.round(innerHeight - fr.bottom), gapRight: Math.round(innerWidth - fr.right), dpr: devicePixelRatio };
};
