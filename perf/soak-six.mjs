import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, processTree } from './lib/browser.mjs';

const [ref, output, minutesText = '120', cadenceText = '120'] = process.argv.slice(2);
const minutes = Number(minutesText), cadenceSec = Number(cadenceText);
if (!ref || !output || !Number.isFinite(minutes) || minutes < 0.25 || !Number.isFinite(cadenceSec) || cadenceSec < 3) {
  throw new Error('Usage: node perf/soak-six.mjs <runtime commit> <new output directory> [minutes>=0.25] [cadence seconds>=3]');
}
const positive = (key, otherwise) => {
  const n = Number(process.env[key] ?? otherwise);
  assert.ok(Number.isFinite(n) && n > 0, `${key} must be positive`);
  return n;
};
const caps = {
  pssBytes: positive('ABX_SOAK_MAX_PSS_MB', 2000) * 1e6,
  rssBytes: positive('ABX_SOAK_MAX_RSS_MB', 3500) * 1e6,
  diskBytes: positive('ABX_SOAK_MAX_DISK_MB', 800) * 1e6,
  cpuCores: positive('ABX_SOAK_MAX_CPU_CORES', 0.75),
  cpuWindowSec: positive('ABX_SOAK_CPU_WINDOW_SEC', 60),
};
const out = resolve(output);
mkdirSync(dirname(out), { recursive: true });
mkdirSync(out);
const runtime = execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
execFileSync('tar', ['-x', '-C', out], { input: execFileSync('git', ['archive', runtime, 'extension'], { maxBuffer: 32 * 1024 * 1024 }) });
const ext = join(out, 'extension'), profile = join(out, 'profile');
const nonce = randomBytes(6).toString('hex').toUpperCase();
const duration = minutes * 60000;
const midpoint = duration / 2;
const rounds = [{ at: 0, name: 'begin' }];
for (let at = cadenceSec * 1000; at < duration; at += cadenceSec * 1000) {
  if (Math.abs(at - midpoint) > 1000 && duration - at > 1000) rounds.push({ at, name: 'tick' });
}
for (const name of ['before-interruption', 'during-interruption', 'after-interruption']) rounds.push({ at: midpoint, name });
rounds.push({ at: duration, name: 'before-stop' });
rounds.sort((a, b) => a.at - b.at);
for (const [i, round] of rounds.entries()) round.markers = Array.from({ length: 6 }, (_, lane) => ({
  lane: lane + 1, id: `ABXSOAK${nonce}L${lane + 1}M${String(i).padStart(5, '0')}Z`,
}));
const save = (file, value) => {
  const target = join(out, file);
  writeFileSync(target + '.tmp', JSON.stringify(value, null, 2) + '\n');
  renameSync(target + '.tmp', target);
};
const log = (kind, data = {}) => appendFileSync(join(out, 'driver.jsonl'), JSON.stringify({ kind, wallMs: Date.now(), ...data }) + '\n');
save('expected.json', { runtime, nonce, minutes, cadenceSec, caps, rounds });

const abort = new AbortController();
const fail = (error, kind = 'harness') => {
  if (abort.signal.aborted) return;
  log('failure', { reason: error.message, category: kind });
  abort.abort(error);
};
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => fail(new Error(`Received ${signal}`), 'signal'));
const delay = (ms) => sleep(Math.max(0, ms), undefined, { signal: abort.signal });

const server = createServer((req, res) => {
  if (!/^\/lane\/[1-6]$/.test(req.url || '')) { res.writeHead(404).end(); return; }
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end('<!doctype html><meta charset="utf-8"><title>Offview synthetic capture lane</title><button id="marker" type="button">Waiting</button>');
});
await new Promise((ok, bad) => { server.once('error', bad); server.listen(0, '127.0.0.1', ok); });

const result = { runtime, minutes, caps, interrupted: null, lanes: [], resources: {}, failure: null };
const acknowledgements = new Map();
const lanes = new Map();
let browser, control, sessionId, monitor, started, stopInvoked, stopCompleted, active = false;

async function until(fn, label, timeoutMs = 10000) {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    const v = await fn();
    if (v) return v;
    await delay(50);
  }
  throw new Error('Timed out waiting for ' + label);
}

function monitorResources() {
  const measured = new Map(), windows = [];
  let totalCpu = 0, sample = 0, consecutive = 0;
  const peak = result.resources;
  return () => {
    try {
      const tree = processTree(browser.pid), now = performance.now();
      assert.ok(tree.length, 'Chromium process tree disappeared');
      for (const p of tree) {
        const prior = measured.get(p.pid);
        const added = prior ? Math.max(0, p.cpu - prior.cpu) : sample ? p.cpu : 0;
        totalCpu += added;
        const split = peak.cpuSecByProcessType ||= {};
        split[p.type] = (split[p.type] || 0) + added;
        measured.set(p.pid, p);
      }
      const pss = tree.reduce((n, p) => n + p.pss, 0), rss = tree.reduce((n, p) => n + p.rss, 0);
      assert.ok(pss > 0, 'Chromium PSS unavailable; cannot enforce memory cap');
      peak.peakPssBytes = Math.max(peak.peakPssBytes || 0, pss);
      peak.peakRssBytes = Math.max(peak.peakRssBytes || 0, rss);
      peak.observedCpuSec = totalCpu;
      const bucket = {};
      for (const p of tree) {
        const b = bucket[p.type] ||= { pss: 0, rss: 0 };
        b.pss += p.pss;
        b.rss += p.rss;
      }
      peak.lastBuckets = bucket;
      if (++sample % 3 === 1) {
        const disk = Number(execFileSync('du', ['-sb', profile], { encoding: 'utf8', timeout: 4000 }).trim().split(/\s+/)[0]);
        peak.peakDiskBytes = Math.max(peak.peakDiskBytes || 0, disk);
        assert.ok(disk <= caps.diskBytes, `Chromium profile disk cap exceeded: ${disk} bytes`);
      }
      assert.ok(pss <= caps.pssBytes, `Chromium PSS cap exceeded: ${pss} bytes`);
      assert.ok(rss <= caps.rssBytes, `Chromium RSS cap exceeded: ${rss} bytes`);
      windows.push({ now, totalCpu });
      while (windows.length > 2 && windows[1].now <= now - caps.cpuWindowSec * 1000) windows.shift();
      const oldest = windows[0], elapsed = (now - oldest.now) / 1000;
      if (elapsed >= caps.cpuWindowSec) {
        const cores = (totalCpu - oldest.totalCpu) / elapsed;
        peak.peakRollingCpuCores = Math.max(peak.peakRollingCpuCores || 0, cores);
        consecutive = cores > caps.cpuCores ? consecutive + 1 : 0;
        assert.ok(consecutive < 2, `Chromium rolling CPU cap exceeded on two samples: ${cores.toFixed(3)} cores`);
      }
      if (sample === 1 || sample % 6 === 0) log('resources', { pss, rss, disk: peak.peakDiskBytes, totalCpu, buckets: bucket });
    } catch (e) { fail(e, 'resource-cap'); }
  };
}

async function mark(round) {
  const responses = await Promise.allSettled(round.markers.map(async ({ lane, id }) => {
    log('planned-attempt', { lane, id, phase: round.name, dueOffsetMs: round.at });
    const actual = await lanes.get(lane).page.eval((marker) => {
      const button = document.querySelector('#marker');
      button.textContent = marker;
      button.click();
      return { text: button.textContent, at: Date.now(), visibility: document.visibilityState };
    }, id, 4500);
    assert.equal(actual?.text, id, `lane ${lane}: acknowledgement differs`);
    acknowledgements.set(id, actual);
    log('ack', { lane, id, phase: round.name, pageMs: actual.at, visibility: actual.visibility });
  }));
  for (const [i, response] of responses.entries()) if (response.status === 'rejected') {
    const marker = round.markers[i];
    log('driver-error', { ...marker, phase: round.name, reason: response.reason.message });
  }
  const failed = responses.filter((r) => r.status === 'rejected');
  if (failed.length) throw new Error(`${failed.length} lane marker acknowledgement(s) failed in ${round.name}`);
}

async function duringPause(round) {
  const origin = `chrome-extension://${browser.extId}/`;
  const workerTarget = async () => (await browser.targets()).find((t) => t.type === 'service_worker' && t.url.startsWith(origin));
  const target = await until(workerTarget, 'worker target');
  const worker = await browser.attach(target.targetId);
  await worker.send('Debugger.enable', {}, 5000);
  let paused = false;
  try {
    const signal = browser.cdp.waitFor((e) => e.sessionId === worker.sessionId && e.method === 'Debugger.paused', 5000);
    await Promise.all([worker.send('Debugger.pause', {}, 5000), signal]);
    paused = true;
    result.interrupted = { mechanism: 'CDP Debugger.pause', pauseConfirmedAt: Date.now() };
    log('worker-paused', result.interrupted);
    await mark(round);
    await delay(1200);
  } finally {
    if (paused) {
      result.interrupted.resumeRequestedAt = Date.now();
      await worker.send('Debugger.resume', {}, 5000);
      result.interrupted.resumedAt = Date.now();
      log('worker-resumed', result.interrupted);
    }
    await browser.cdp.send('Target.detachFromTarget', { sessionId: worker.sessionId }).catch(() => {});
  }
  const versions = new Map();
  const off = browser.cdp.on((m) => {
    if (m.sessionId === control.sessionId && m.method === 'ServiceWorker.workerVersionUpdated') {
      for (const v of m.params.versions) versions.set(v.versionId, v);
    }
  });
  await control.send('ServiceWorker.enable', {}, 5000);
  try {
    const current = await until(() => [...versions.values()].find((v) => v.scriptURL.startsWith(origin) && v.runningStatus === 'running'), 'running worker version');
    result.interrupted.stopRequestedAt = Date.now();
    await control.send('ServiceWorker.stopWorker', { versionId: current.versionId }, 5000);
    const recovering = await controls('stats');
    assert.equal(recovering?.state?.sessionId, sessionId, 'worker restart changed session');
    assert.equal(recovering?.state?.recording, true, 'worker restart stopped recording');
    const fresh = await until(async () => {
      const r = await workerTarget();
      return r && r.targetId !== target.targetId ? r : null;
    }, 'replacement worker');
    result.interrupted.freshWorkerAt = Date.now();
    log('worker-restarted', { previousTarget: target.targetId, freshTarget: fresh.targetId, ...result.interrupted });
  } finally {
    off();
    await control.send('ServiceWorker.disable', {}, 5000).catch(() => {});
  }
}

async function controls(method) {
  return control.eval((cmd) => chrome.runtime.sendMessage({ cmd }), method, 30000);
}

async function decode() {
  return control.eval(async ({ sid, nonce }) => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const data = await loadSession(db, sid);
      const pattern = new RegExp('ABXSOAK' + nonce + 'L[1-6]M[0-9]{5}Z', 'g');
      const markers = new Map();
      const perTab = {};
      for (const c of data.chunks) {
        const tab = perTab[c.tabId] ||= { chunks: 0, events: 0, fullSnapshots: 0 };
        tab.chunks++;
        for (const event of c.events) {
          tab.events++;
          if (event.type === 2) tab.fullSnapshots++;
          if (event.type !== 2 && !(event.type === 3 && event.data?.source === 0)) continue;
          for (const id of new Set(JSON.stringify(event.data).match(pattern) || [])) {
            const key = `${c.tabId}:${id}`;
            const m = markers.get(key) || { id, tabId: c.tabId, firstMs: event.timestamp, occurrences: 0 };
            m.firstMs = Math.min(m.firstMs, event.timestamp);
            m.occurrences++;
            markers.set(key, m);
          }
        }
      }
      return {
        markers: [...markers.values()], perTab,
        tabs: data.tabs.map(({ tabId, status, wasFrozen, wasDiscarded, captureGaps }) => ({
          tabId, status, wasFrozen, wasDiscarded,
          captureGaps: (captureGaps || []).map(({ from, to }) => ({ from, to })),
        })),
        life: data.steps.filter((s) => ['frozen', 'resumed', 'discarded', 'restored', 'gap', 'excluded'].includes(s.kind)).map(({ tabId, kind, ts }) => ({ tabId, kind, ts })),
        session: { startedAt: data.session.startedAt, endedAt: data.session.endedAt, bytesStored: data.session.bytesStored, bytesRaw: data.session.bytesRaw },
        quota: await navigator.storage.estimate(),
      };
    } finally { db.close(); }
  }, { sid: sessionId, nonce }, 180000);
}

try {
  browser = await launch({
    ext, userDataDir: profile, headless: true, width: 960, height: 720,
    extraArgs: ['--disable-background-networking', '--disable-component-update', '--no-pings'],
  });
  result.browser = browser.version.product;
  const sample = monitorResources();
  sample();
  monitor = setInterval(sample, 5000);
  const origin = `chrome-extension://${browser.extId}`;
  const makePage = async (url) => {
    const { targetId } = await browser.cdp.send('Target.createTarget', { url });
    const page = await browser.attach(targetId);
    await until(() => page.eval((expected) => location.href === expected && document.readyState === 'complete', url, 4000).catch(() => false), 'page: ' + url.split('/').at(-1));
    return { page, targetId, url };
  };
  await browser.cdp.send('Target.setDiscoverTargets', { discover: true });
  browser.cdp.on((event) => {
    if (!active || !['Target.targetCrashed', 'Target.targetDestroyed'].includes(event.method)) return;
    for (const [lane, p] of lanes) if (p.targetId === event.params.targetId) {
      log('lane-target-ended', { lane, tabId: p.tabId, event: event.method, errorCode: event.params.errorCode, status: event.params.status });
      fail(new Error(`${event.method} for lane ${lane}`), 'browser-target');
    }
  });
  ({ page: control } = await makePage(`${origin}/manifest.json`));
  for (let lane = 1; lane <= 6; lane++) lanes.set(lane, await makePage(`http://127.0.0.1:${server.address().port}/lane/${lane}`));
  const registered = await control.eval(async (urls) => {
    await chrome.storage.local.set({ abxSettings: { quality: 'balanced', openViewerOnStop: false } });
    const tabs = await chrome.tabs.query({});
    return urls.map((url) => tabs.find((t) => t.url === url)?.id);
  }, [...lanes.values()].map((p) => p.url));
  assert.ok(registered.every(Number.isInteger) && new Set(registered).size === 6, 'the browser did not register six distinct lanes');
  registered.forEach((tabId, i) => { lanes.get(i + 1).tabId = tabId; });
  const start = await control.eval((tabIds) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds } }), registered);
  assert.ok(start?.recording && start.sessionId, 'recorder did not start: ' + JSON.stringify(start));
  sessionId = start.sessionId;
  active = true;
  await until(async () => (await controls('stats'))?.tabs?.captured === 6, 'all six initial snapshots', 20000);
  started = performance.now();
  log('start', { runtime, sessionId, tabIds: registered, browser: result.browser });
  console.log(JSON.stringify({ event: 'started', runtime, minutes, output: out }));
  for (const round of rounds) {
    await delay(started + round.at - performance.now());
    if (round.name === 'during-interruption') await duringPause(round);
    else await mark(round);
    if (round.name === 'before-interruption') await delay(500);
  }
} catch (e) {
  result.failure = (abort.signal.aborted ? abort.signal.reason : e).message;
  log('run-error', { reason: result.failure });
} finally {
  if (sessionId) {
    try {
      stopInvoked = Date.now();
      const stop = await controls('stop');
      active = false;
      assert.equal(stop?.recording, false, 'Stop did not clear recording');
      assert.ok(!stop.error, 'Stop reported error: ' + stop.error);
      stopCompleted = Date.now();
      log('stop', { stopInvoked, stopCompleted });
      const resourceAbort = abort.signal.aborted && /cap exceeded|PSS unavailable/.test(abort.signal.reason.message);
      if (!resourceAbort) {
        await sleep(15500);
        const data = await decode();
        const diag = await controls('diag.export');
        result.diagnostics = {
          entries: diag.entries.length,
          fromMs: diag.entries[0]?.t,
          types: diag.entries.reduce((n, e) => { n[e.type] = (n[e.type] || 0) + 1; return n; }, {}),
        };
        save('diagnostics.json', diag.entries
          .filter((e) => /capture|worker|sw\.|port\.|chunk\.|queue\.|gap|quota|recording\.|discard|froz|restore/.test(e.type))
          .map(({ t, src, type, tabId, quota, failed, restartedDuringRecording, from, to }) => ({
            t, src, type, tabId, quota, failed, restartedDuringRecording, from, to,
          })));
        save('decoded.json', data);
        result.capture = data.session;
        result.quota = { usage: data.quota.usage, quota: data.quota.quota };
        result.lifecycleSteps = data.life;
        const laneTabs = new Set([...lanes.values()].map((lane) => lane.tabId));
        result.nonLaneMarkers = data.markers.filter((m) => !laneTabs.has(m.tabId)).length;
        for (const [lane, p] of lanes) {
          const expected = rounds.map((round) => ({ phase: round.name, ...round.markers[lane - 1] }));
          const stored = new Set(data.markers.filter((m) => m.tabId === p.tabId).map((m) => m.id));
          const missingAck = expected.filter((m) => !acknowledgements.has(m.id)).map((m) => m.phase);
          const missingStored = expected.filter((m) => !stored.has(m.id)).map((m) => m.phase);
          const last = acknowledgements.get(expected.at(-1).id);
          const terminal = expected.at(-1).id;
          const lastStored = data.markers.find((m) => m.tabId === p.tabId && m.id === terminal);
          const misplaced = data.markers.filter((m) => m.tabId === p.tabId && !expected.some((e) => e.id === m.id)).map((m) => m.id);
          const phases = Object.fromEntries(expected.filter((m) => m.phase !== 'tick').map((m) => [m.phase, {
            ackMs: acknowledgements.get(m.id)?.at ?? null,
            decodedMs: data.markers.find((row) => row.id === m.id && row.tabId === p.tabId)?.firstMs ?? null,
          }]));
          result.lanes.push({
            lane, tabId: p.tabId, expected: expected.length, acknowledged: expected.length - missingAck.length,
            stored: expected.length - missingStored.length, missingAck, missingStored, misplaced,
            lastAckToStopMs: last ? stopInvoked - last.at : null, lastStoredToStopMs: lastStored ? stopInvoked - lastStored.firstMs : null,
            phases, lifecycle: data.tabs.find((t) => t.tabId === p.tabId), payload: data.perTab[p.tabId],
          });
        }
        const interrupted = result.interrupted;
        assert.ok(!result.nonLaneMarkers && result.lanes.length === 6 && result.lanes.every((lane) => !lane.missingAck.length && !lane.missingStored.length &&
          !lane.misplaced.length && lane.lastAckToStopMs >= 0 && lane.lastAckToStopMs <= 2000 &&
          lane.lastStoredToStopMs >= 0 && lane.lastStoredToStopMs <= 2000 && lane.payload?.fullSnapshots > 0),
        'one or more lanes lack expected, acknowledged and decoded coverage through Stop');
        assert.ok(interrupted?.freshWorkerAt && result.lanes.every(({ phases }) => {
          const before = phases['before-interruption'], during = phases['during-interruption'], after = phases['after-interruption'];
          return Math.max(before.ackMs, before.decodedMs) <= interrupted.pauseConfirmedAt &&
            Math.min(during.ackMs, during.decodedMs) >= interrupted.pauseConfirmedAt &&
            Math.max(during.ackMs, during.decodedMs) <= interrupted.resumeRequestedAt &&
            Math.min(after.ackMs, after.decodedMs) >= interrupted.freshWorkerAt;
        }), 'acknowledged or decoded markers do not bracket the documented interruption');
      }
    } catch (e) { result.failure ||= e.message; log('verification-error', { reason: e.message }); }
  }
  active = false;
  clearInterval(monitor);
  if (abort.signal.aborted) result.failure ||= abort.signal.reason.message;
  if (!result.lanes.length) for (let lane = 1; lane <= 6; lane++) {
    const expected = rounds.map((r) => r.markers[lane - 1]);
    result.lanes.push({
      lane, tabId: lanes.get(lane)?.tabId, expected: expected.length,
      acknowledged: expected.filter((m) => acknowledgements.has(m.id)).length,
      stored: null, unavailable: result.failure || 'no decode result',
    });
  }
  result.stop = { stopInvoked, stopCompleted };
  result.passed = !result.failure;
  save('result.json', result);
  console.log(JSON.stringify({ event: 'finished', runtime, passed: result.passed, failure: result.failure, lanes: result.lanes }));
  if (browser) await browser.close();
  server.close();
}

process.exitCode = result.passed ? 0 : 1;
