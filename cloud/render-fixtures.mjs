// Synthetic recordings for cloud render tests: no real page, person or account data.
import { gzipSync } from 'node:zlib';
import { walkFixture } from '../tests/e2e/agent-media-lib.mjs';

// The LONG fixture of tests/e2e/studio-video-delivery.mjs: 27 min 30.6 s, six tabs, 118 pages.
export function longFixture() {
  const start = 1765000000000, duration = 1650600, url = 'https://example.test/orders';
  const tabs = Array.from({ length: 6 }, (_, i) => ({ tabId: i + 1, url }));
  const steps = [], pages = 118;
  const chunks = Array.from({ length: pages }, (_, i) => {
    const tabId = i % tabs.length + 1;
    const t0 = start + Math.floor(duration * i / pages), t1 = start + Math.floor(duration * (i + 1) / pages);
    steps.push({ tabId, ts: t0 + 200, kind: 'click', verb: 'Clicked', target: 'Next', url });
    const node = { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [
      { type: 2, id: 3, tagName: 'body', attributes: { style: 'background:#e02020' }, childNodes: [
        { type: 3, id: 4, textContent: `Domain settings ${i}` },
        { type: 2, id: 5, tagName: 'div', attributes: { role: 'dialog', style: 'width:200px;background:white' }, childNodes: [{ type: 3, id: 6, textContent: 'Synthetic chat' }] },
      ] },
    ] }] };
    const events = [
      { type: 4, timestamp: t0, data: { href: url, width: 1280, height: 720 } },
      { type: 2, timestamp: t0 + 1, data: { node, initialOffset: { left: 0, top: 0 } } },
      { type: 3, timestamp: t1 - 2000, data: { source: 0, texts: [], adds: [], removes: [],
        attributes: [{ id: 3, attributes: { style: `background:${i === pages - 1 ? '#20e020' : '#2020e0'}` } }] } },
    ];
    return { tabId, pageId: 'doc-' + i, t0, t1, events };
  });
  steps.push({ tabId: chunks.at(-1).tabId, ts: start + duration, kind: 'close', verb: 'Closed' });
  return { format: 'afr-session', version: 2, session: { id: 'cloud-long', name: 'Synthetic long',
    startedAt: start, endedAt: start + duration, settings: { recordCanvas: true } }, tabs, steps, chunks };
}

export const shortFixture = () => walkFixture({ id: 'cloud-short' });

export const renderBundle = (dump, extra = {}) => gzipSync(JSON.stringify({ format: 'offview-render-bundle', version: 1, dump,
  settings: { blur: { enabled: true, amounts: false, names: true, terms: [] } }, view: { privateView: false }, typed: null, ...extra }));

// The short fixture with a typed value its page echoes as ordinary text, tagged under a per-recording key as the
// recorder would tag it: the cloud render must blur the echo, as a local export does.
export async function typedFixture() {
  await import('../extension/shared/detect.js');
  const { newTypedKey, typedHashes } = globalThis.ABX.detect;
  const dump = walkFixture({ id: 'cloud-typed' });
  const value = 'zebraquartz7731';
  const snap = dump.chunks[0].events.find(e => e.type === 2);
  const body = JSON.stringify(snap.data.node).replace('Step one: opened walk1.example', 'Saved reference ' + value);
  snap.data.node = JSON.parse(body);
  const key = newTypedKey();
  return { dump, typed: { h: typedHashes(key, value), overflow: false, key } };
}
