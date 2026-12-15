import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { launch } from './lib/browser.mjs';
import { CDP, attach } from './lib/cdp.mjs';

const [mode, profile, arg, shot] = process.argv.slice(2);
if (!['inspect', 'restart', 'play'].includes(mode) || !profile) {
  throw new Error('Usage: node perf/long-live.mjs inspect|restart <live profile> [session id] | play <closed profile> <extension path> [screenshot]');
}

async function waitFor(fn, label, timeout = 30000) {
  const until = performance.now() + timeout;
  while (performance.now() < until) {
    const value = await fn();
    if (value) return value;
    await sleep(250);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function inspect(ctl, id) {
  return ctl.eval(async (sid) => {
    const estimate = await navigator.storage.estimate();
    const state = (await chrome.storage.local.get('afrState')).afrState;
    const { openDB, get, loadReplayIndex, countBySession } = await import('/db.js');
    const db = await openDB();
    try {
      const session = await get(db, 'sessions', sid || state.sessionId);
      const index = await loadReplayIndex(db, session);
      const chunks = await countBySession(db, 'chunks2', session.id);
      const steps = await countBySession(db, 'steps', session.id);
      return { id: session.id, recording: state.recording, startedAt: session.startedAt, endedAt: session.endedAt,
          elapsed: (session.endedAt || Date.now()) - session.startedAt, checkpointedPages: index?.pages.length || 0,
          finalizedSource: !!session.sourceRevision, bytesStored: session.bytesStored, usage: estimate.usage, quota: estimate.quota, chunks, steps };
    } finally { db.close(); }
  }, id);
}

async function live() {
  const [port, target] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n');
  const cdp = await new CDP(`ws://127.0.0.1:${port}${target}`).connect();
  const extensionTargets = async () => (await cdp.send('Target.getTargets')).targetInfos.filter((t) => t.url.startsWith('chrome-extension://'));
  try {
    const manifest = (await extensionTargets()).find((t) => t.type === 'page' && t.url.endsWith('/manifest.json'));
    const ctl = await attach(cdp, manifest.targetId);
    const before = await inspect(ctl, arg);
    if (mode === 'inspect') { console.log(JSON.stringify(before)); return; }
    assert.equal(before.recording, true);
    const origin = new URL('/', manifest.url).href;
    const runningWorker = async () => (await extensionTargets()).find((t) => t.type === 'service_worker' && t.url.startsWith(origin));
    const worker = await waitFor(runningWorker, 'active extension worker');
    const marker = await attach(cdp, worker.targetId);
    await marker.eval('globalThis.__abxLongLiveMarker = true');
    await cdp.send('Target.detachFromTarget', { sessionId: marker.sessionId });
    const versions = new Map();
    const unsubscribe = cdp.on((m) => {
      if (m.method === 'ServiceWorker.workerVersionUpdated' && m.sessionId === ctl.sessionId) {
        for (const v of m.params.versions) versions.set(v.versionId, v);
      }
    });
    await ctl.send('ServiceWorker.enable');
    const version = await waitFor(() => [...versions.values()].find((v) => v.scriptURL.startsWith(origin) && v.runningStatus === 'running'), 'extension worker version');
    await ctl.send('ServiceWorker.stopWorker', { versionId: version.versionId });
    unsubscribe();
    await ctl.send('ServiceWorker.disable');
    const restartedAt = Date.now();
    const stats = await ctl.eval(() => chrome.runtime.sendMessage({ cmd: 'stats' }));
    const fresh = await waitFor(runningWorker, 'replacement worker');
    const freshSession = await attach(cdp, fresh.targetId);
    assert.equal(await freshSession.eval('globalThis.__abxLongLiveMarker === true'), false);
    await cdp.send('Target.detachFromTarget', { sessionId: freshSession.sessionId });
    const after = await waitFor(async () => {
      const current = await inspect(ctl, before.id);
      return current.recording && current.chunks > before.chunks + 2 ? current : null;
    }, 'committed chunks after the worker restart', 120000);
    console.log(JSON.stringify({ before, after, restartMs: Date.now() - restartedAt, sameSession: stats.sessionId === before.id || after.id === before.id }));
  } finally { cdp.close(); }
}

async function play() {
  assert.ok(arg, 'pass the original extension directory');
  const b = await launch({ ext: resolve(arg), headless: true, userDataDir: profile });
  try {
    const origin = `chrome-extension://${b.extId}`;
    const manifest = await b.cdp.send('Target.createTarget', { url: `${origin}/manifest.json` });
    const ctl = await b.attach(manifest.targetId);
    await waitFor(() => ctl.eval(() => !!globalThis.chrome?.runtime?.id).catch(() => false), 'extension page');
    const id = await ctl.eval(async () => {
      const { openDB, listSessions } = await import('/db.js');
      const db = await openDB();
      try { return (await listSessions(db)).find((s) => s.endedAt && s.indexedReplay)?.id; } finally { db.close(); }
    });
    assert.ok(id, 'the recorded session survived the browser restart');
    const state = await inspect(ctl, id);
    const offset = Math.max(0, state.elapsed - 20000);
    const opened = performance.now();
    const { targetId } = await b.cdp.send('Target.createTarget', { url: `${origin}/viewer.html?session=${encodeURIComponent(id)}&t=${offset}` });
    const studio = await b.attach(targetId);
    await b.cdp.send('Target.activateTarget', { targetId });
    const content = () => studio.eval(() => {
      const time = document.querySelector('#time b')?.textContent;
      const frames = [...document.querySelectorAll('.tile:not(.is-card) iframe')];
      const replay = frames.some((frame) => frame.contentDocument?.body?.childElementCount > 0);
      return replay && time ? { time, frames: frames.length } : null;
    }).catch(() => null);
    const ready = await waitFor(content, 'replayed near-end frame', 90000);
    const openedMs = performance.now() - opened;
    await studio.eval(() => {
      const skip = document.querySelector('#skip');
      if (skip?.checked) skip.click();
      document.querySelector('#play')?.click();
    });
    const playing = await waitFor(async () => {
      const frame = await content();
      return frame?.time !== ready.time && frame;
    }, 'replay time progressing');
    if (shot) {
      const { data } = await studio.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(shot, Buffer.from(data, 'base64'));
    }
    console.log(JSON.stringify({ state: await inspect(ctl, id), offset, ready, playing, openedMs }));
  } finally { await b.close(); }
}

await (mode === 'play' ? play() : live());
