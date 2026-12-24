// Agent control end to end in real Chromium: the bridge installed into a test profile, Agent control switched on
// in Settings, then the "offview" CLI starts a chosen-tabs recording, adds a marker, stops, lists, shows the step
// log, fetches the SOP and a redacted export; the in-browser agent page and the MCP server run commands too.
// Run: node tests/e2e/agent.mjs [--shots DIR] [--no-idle]   (needs: npm i && npx playwright install chromium)
import { chromium } from 'playwright';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { holdTabs } from './held-tabs.mjs';
import { blurOn } from './blur-on.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const argv = process.argv.slice(2);
const shots = argv.includes('--shots') ? path.resolve(argv[argv.indexOf('--shots') + 1]) : null;
const idleCheck = !argv.includes('--no-idle');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + String(detail).slice(0, 300) : '')); };

const APP = '<!doctype html><html><head><title>Invoices for sara.ahmed@northwind.io</title></head><body><h1>Invoice dashboard</h1>' +
  '<p id="who">Client contact sara.ahmed@northwind.io, +92 300 1234567</p>' +
  '<button id="send">Send invoice to sara.ahmed@northwind.io</button> <label for="subj">Subject</label> <input id="subj">' +
  '<p>Account owner <span data-hovercard-id="u1">Zainab Quillon</span></p><button id="msg">Message Zainab Quillon</button>' +
  '<div id="out">-</div><script>document.getElementById("send").onclick=()=>{document.getElementById("out").textContent="sent"}</script></body></html>';
const OTHER = '<!doctype html><html><head><title>Other page</title></head><body><h1>Not recorded</h1><button id="b">Other button</button></body></html>';
const ANCHOR_CASES = [
  ['lone-percent', 'https://www.linkedin.com/in/%'],
  ['invalid-utf8', 'https://www.linkedin.com/in/%E0%A4%A'],
  ['mixed-encodings', 'https://www.linkedin.com/in/caf%C3%A9-%2520-%2F-%ZZ'],
  ['data', 'data:text/plain,%E0%A4%A'],
  ['blob', 'blob:https://example.test/%E0%A4%A'],
];
const CONTACT = 'Contact Nerys Fennwick at fixture.person@example.test or +1 202-555-0142';
const REDACTED_STEPS = ['Clicked Open dashboard', 'Clicked Contact [name] at [email] or [phone]', 'Clicked Return to dashboard'];

function checkAnchorOutput(surface, suffix, id, ok, out, json) {
  const label = `${surface} stored ${suffix} anchor`;
  const isSop = surface.endsWith('sop');
  const steps = isSop
    ? out.split('\n').filter(l => /^\d+\. /.test(l))
      .map(l => l.replace(/^\d+\. /, '').replaceAll('**', '').replaceAll('\\[', '[').replaceAll('\\]', ']'))
    : json?.steps?.map(s => s.text);
  check(`${label}: command succeeds in redacted mode`, ok && (isSop ? out.startsWith('# Synthetic anchor scan\n') :
    json?.redacted === true && json.recording?.id === id), ok ? '' : out);
  check(`${label}: following name and PII masked, unrelated steps preserved`, ok &&
    steps?.length === REDACTED_STEPS.length && REDACTED_STEPS.every((step, i) => steps[i] === step) &&
    !/Nerys|Fennwick|fixture\.person|555-0142/i.test(out), steps?.join(' | '));
}

const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(req.url.startsWith('/other') ? OTHER : APP); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + server.address().port;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bbe2e-'));
const profile = path.join(tmp, 'profile');
const agentDir = path.join(tmp, 'agent');
fs.mkdirSync(profile);
const env = Object.assign({}, process.env, { OFFVIEW_AGENT_DIR: agentDir, OFFVIEW_AGENT: 'e2e-cli' });

const ins = spawnSync(process.execPath, [path.join(root, 'agent/install.mjs'), '--profile-dir', profile], { env, encoding: 'utf8' });
check('install: host registered in the test profile', ins.status === 0 && fs.existsSync(path.join(profile, 'NativeMessagingHosts', 'com.blackbox.agent.json')), ins.stderr || ins.stdout.split('\n').slice(0, 3).join(' | '));

function cli(...args) {
  const r = spawnSync(process.execPath, [path.join(root, 'agent/offview.mjs'), ...args], { env, encoding: 'utf8', timeout: 150000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch (e) { /* markdown or empty */ }
  return { code: r.status, out: r.stdout, err: r.stderr, json };
}

const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: { width: 1280, height: 900 },
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
try {
  let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const extId = new URL(sw.url()).host;
  check('manifest key: the extension id is fixed', extId === EXTENSION_ID, extId);
  const E = (p) => 'chrome-extension://' + extId + '/' + p;
  await sleep(800);
  for (const p of ctx.pages()) if (p.url().includes('library.html')) await p.close();

  let r = cli('status');
  check('off by default: the CLI cannot reach Offview', r.code === 3 && r.json && r.json.error.code === 'unavailable', r.out);

  const app = await ctx.newPage(); await app.goto(BASE + '/app');
  const other = await ctx.newPage(); await other.goto(BASE + '/other');

  const settings = await ctx.newPage();
  await settings.goto(E('settings.html#agent'));
  await blurOn(settings);
  await settings.waitForSelector('#agent-on');
  const offState = await settings.evaluate(() => ({ on: document.getElementById('agent-on').checked, raw: document.getElementById('agent-raw').disabled }));
  check('settings: Agent control switch present and off, raw switch disabled', offState.on === false && offState.raw === true, JSON.stringify(offState));
  await settings.click('label[for="agent-on"]');
  let bridge = null;
  for (let i = 0; i < 50; i++) {
    bridge = await settings.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge);
    if (bridge && bridge.state === 'connected') break;
    await sleep(200);
  }
  check('settings: turning it on connects the native bridge', bridge && bridge.state === 'connected', JSON.stringify(bridge));
  await sleep(300);
  if (shots) { fs.mkdirSync(shots, { recursive: true }); await (await settings.$('#agent')).screenshot({ path: path.join(shots, 'settings-agent-on.png') }); }

  r = cli('status');
  check('CLI status', r.code === 0 && r.json.recording === false && r.json.agentControl.enabled === true, r.out);

  r = cli('tabs');
  const ids = await settings.evaluate(async base => {
    const tabs = await chrome.tabs.query({});
    return ['/app', '/other'].map(p => tabs.find(t => t.url === base + p).id);
  }, BASE);
  const [appTab, otherTab] = ids.map(id => r.json?.tabs.find(t => t.tabId === id));
  check('CLI tabs: ids listed, title and URL redacted', appTab?.title === '' && otherTab?.title === '' &&
    !/sara\.ahmed|127\.0\.0\.1/.test(r.out), r.out.slice(0, 600));

  r = cli('start', '--tabs', String(appTab.tabId));
  check('CLI start --tabs is refused: the tab was open before', r.code !== 0 && /not_yours/.test(r.out + r.err), r.out + r.err);
  r = cli('start', '--quality', 'lite', '--label', 'agent: run begins');
  await holdTabs(sw, null, appTab.tabId);
  check('CLI start', r.code === 0 && r.json.recording && r.json.startedBy.agent === 'e2e-cli', r.out);
  const sessionId = r.json && r.json.sessionId;
  await sleep(2500);
  sw = ctx.serviceWorkers()[0];
  const badge = await sw.evaluate(async () => ({ text: await chrome.action.getBadgeText({}), title: await chrome.action.getTitle({}) }));
  check('indicator: badge shows an agent started the recording', badge.text === 'AI' && /started by an agent \(e2e-cli\)/.test(badge.title), JSON.stringify(badge));

  r = cli('start');
  check('CLI start twice: the same caller gets its running recording back, marked joined', r.code === 0 && r.json.sessionId === sessionId && r.json.reused === true && r.json.joined === true, r.out);

  // Offview's own content script (a page could compromise it) cannot raise the person's consent.
  {
    const cdp = await ctx.newCDPSession(app);
    const worlds = [];
    cdp.on('Runtime.executionContextCreated', (e) => worlds.push(e.context));
    await cdp.send('Runtime.enable');
    await sleep(300);
    const cs = worlds.find((c) => c.auxData && c.auxData.type === 'isolated' && String(c.origin || '').startsWith('chrome-extension://' + extId));
    let attack = null;
    if (cs) {
      const expression = `(async () => { const r = { readable: [], writable: [] };
        const local = chrome.storage.local;
        try { await local.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }); r.unlocked = true; } catch {}
        for (const key of ['abxAgent', 'abxKeySecret', 'abxKeyProofV1', 'abxActiveSessions', 'afrState', 'abxSettings',
          'abxBackup', 'abxBackupOwed', 'abxBackupState', 'abxTelemetry', 'abxTelemetrySent', 'abxTelemetryTestHost']) {
          let value = null;
          try { value = (await local.get(key))[key] ?? null; r.readable.push(key); } catch {}
          if (key === 'abxAgent') value = { enabled: true, allowRaw: true, allowLoosen: true };
          try { await local.set({ [key]: value }); r.writable.push(key); } catch {}
        }
        try { await local.get(null); r.all = true; } catch {}
        try { r.telemetry = await chrome.runtime.sendMessage({ cmd: 'telemetry', set: true }); } catch {}
        try { r.status = await chrome.runtime.sendMessage({ cmd: 'telemetry' }); } catch {}
        try {
          chrome.storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && changes.abxSettings) globalThis.sawSettings = true;
          });
        } catch {}
        try { r.msg = await chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, allowRaw: true, allowLoosen: true } }); } catch (e) { r.msg = 'rejected: ' + String(e && e.message || e); }
        try { r.session = await chrome.storage.session.get(null).then(() => 'readable', (e) => 'blocked'); } catch (e) { r.session = 'blocked'; }
        r.idbStores = await new Promise((res) => { const q = indexedDB.open('abxAgent'); q.onsuccess = () => res(q.result.objectStoreNames.length); q.onerror = () => res(-1); });
        return JSON.stringify(r); })()`;
      const ev = await cdp.send('Runtime.evaluate', { expression, contextId: cs.id, awaitPromise: true, returnByValue: true });
      attack = JSON.parse(ev.result.value);
      await settings.evaluate(async () => {
        const { abxSettings } = await chrome.storage.local.get('abxSettings');
        await chrome.storage.local.set({ abxSettings: { ...abxSettings, fixtureOnly: true } });
      });
      await sleep(200);
      attack.sawSettings = (await cdp.send('Runtime.evaluate', { expression: '!!globalThis.sawSettings', contextId: cs.id })).result.value;
    }
    await cdp.detach().catch(() => {});
    const st = cli('status');
    const a2 = st.json && st.json.agentControl;
    check('isolated world: cannot unlock, read or write any local policy, ownership, backup or analytics state',
      attack && !attack.unlocked && !attack.all && !attack.readable.length && !attack.writable.length &&
      !attack.telemetry?.enabled && !attack.status?.sent && !attack.sawSettings,
      JSON.stringify(attack));
    check('consent: a content script cannot allow raw output or loosening (storage.local write, runtime message, IndexedDB)',
      !!cs && attack && !(attack.msg && attack.msg.allowRaw) && attack.session === 'blocked' && attack.idbStores === 0 && a2 && a2.rawAllowed === false && a2.loosenAllowed === false,
      JSON.stringify({ found: !!cs, attack, agentControl: a2 }));
  }

  await app.bringToFront();
  await app.click('#send');
  await sleep(400);
  await app.click('#msg');
  await sleep(400);
  // the person label changes after the click: the earlier name must stay hidden everywhere
  await app.evaluate(() => { document.querySelector('[data-hovercard-id]').textContent = 'Irene Haskov'; });
  await sleep(400);
  await app.fill('#subj', 'secret subject words');
  await other.bringToFront();
  await other.click('#b');
  await app.bringToFront();
  await sleep(500);
  r = cli('mark', 'agent: starting invoice task');
  check('CLI mark', r.code === 0 && r.json.label === 'agent: starting invoice task' && r.json.tabId === appTab.tabId, r.out);
  await sleep(3500);

  r = cli('stop');
  check('CLI stop: Studio not opened', r.code === 0 && r.json.recording === false && r.json.studioOpened === false, r.out);
  await sleep(1500);
  const viewerOpen = ctx.pages().some((p) => p.url().includes('viewer.html'));
  check('stop by an agent does not open the viewer', !viewerOpen);

  r = cli('list');
  check('CLI list: the new recording first, started by the agent', r.code === 0 && r.json.recordings[0].id === sessionId && r.json.recordings[0].startedBy.agent === 'e2e-cli', r.out);

  r = cli('show', 'latest');
  const steps = (r.json && r.json.steps) || [];
  const tabsRec = (r.json && r.json.tabs) || [];
  check('CLI show: marker and click in the step log', steps.some((s) => s.kind === 'marker' && s.text.includes('agent: starting invoice task')) && steps.some((s) => s.kind === 'marker' && s.text.includes('agent: run begins')) && steps.some((s) => s.kind === 'click'), steps.map((s) => s.kind + ':' + s.text).join(' | '));
  check('CLI show: redacted (no email or phone)', !/sara\.ahmed|1234567/.test(r.out) && /\[email\]/.test(r.out));
  check('CLI show: typed text never present', !/secret subject words/.test(r.out));
  check('scope: only the chosen tab was recorded', tabsRec.length === 1 && tabsRec[0].tabId === appTab.tabId && !steps.some((s) => s.tabId === otherTab.tabId), JSON.stringify(tabsRec.map((t) => t.tabId)));

  r = cli('sop', 'latest');
  check('CLI sop: Markdown with the marker, redacted', r.code === 0 && /^# /.test(r.out) && /agent: starting invoice task/.test(r.out) && !/sara\.ahmed/.test(r.out), r.out.split('\n').slice(0, 12).join(' / '));

  // The agent SOP hides the names Studio learns from the page (a person-marked span), like Studio's Copy SOP
  {
    const agentSop = r.out;
    const viewer = await ctx.newPage();
    await viewer.goto(E('viewer.html?session=' + encodeURIComponent(sessionId)));
    await viewer.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage && window.__abx.blurMod, null, { timeout: 30000 });
    await viewer.waitForTimeout(1500);
    await viewer.evaluate(() => { navigator.clipboard.writeText = (t) => { window.__clip = t; return Promise.resolve(); }; });
    await viewer.click('#copySop'); await viewer.waitForTimeout(600);
    const clip = await viewer.evaluate(() => window.__clip || '');
    await viewer.close();
    if (shots) { fs.writeFileSync(path.join(shots, 'studio-copy-sop.md'), clip); fs.writeFileSync(path.join(shots, 'agent-sop.md'), agentSop); }
    check('SOP parity: Studio Copy SOP and the agent SOP both hide the learned name', /Message/.test(clip) && /Message/.test(agentSop) && !/Zainab|Quillon/.test(clip) && !/Zainab|Quillon/.test(agentSop),
      JSON.stringify({ studio: clip.split('\n').filter((l) => /Message/.test(l)), agent: agentSop.split('\n').filter((l) => /Message/.test(l)) }));
    const show = cli('show', sessionId);
    check('step log (show): the learned name is hidden after the label changed', show.code === 0 && /Message/.test(show.out) && !/Zainab|Quillon/.test(show.out),
      (show.out.match(/.{0,30}Message.{0,40}/) || [''])[0]);
    check('SOP parity: the step lines are identical', JSON.stringify(clip.split('\n').filter((l) => /^\d+\./.test(l))) === JSON.stringify(agentSop.split('\n').filter((l) => /^\d+\./.test(l))),
      JSON.stringify({ studio: clip.split('\n').filter((l) => /^\d+\./.test(l)), agent: agentSop.split('\n').filter((l) => /^\d+\./.test(l)) }));
  }
  {
    const id = await settings.evaluate(async (sid) => {
      const { openDB, dumpSession, importDump } = await import('./db.js');
      const db = await openDB();
      try {
        const d = await dumpSession(db, sid);
        const tabId = d.tabs[0].tabId, ts = d.session.startedAt + 45 * 60000;
        d.session = { ...d.session, id: 'indexed-sop-test', startedAt: d.session.startedAt - 1, endedAt: ts + 10 };
        const text = { type: 3, id: 5, textContent: 'Runa Pebblewick' };
        const span = { type: 2, id: 4, tagName: 'span', attributes: { 'data-name': 'person' }, childNodes: [text] };
        const body = { type: 2, id: 3, tagName: 'body', attributes: {}, childNodes: [span] };
        const html = { type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [body] };
        d.chunks.push({ tabId, pageId: 'later', seq: 0, t0: ts, t1: ts, events: [
          { type: 4, timestamp: ts, data: { href: 'https://example.test/contact', width: 800, height: 600 } },
          { type: 2, timestamp: ts, data: { node: { type: 0, id: 1, childNodes: [html] } } },
        ] });
        d.steps.push({ tabId, ts, kind: 'click', label: 'Clicked Contact Runa Pebblewick', verb: 'Clicked', target: 'Contact Runa Pebblewick' });
        return await importDump(db, d);
      } finally { db.close(); }
    }, sessionId);
    const viewer = await ctx.newPage();
    await viewer.goto(E('viewer.html?session=' + encodeURIComponent(id)));
    await viewer.waitForFunction(() => window.__abx?.replay && window.__abx?.stage);
    await viewer.evaluate(() => { navigator.clipboard.writeText = async t => { window.__clip = t; }; });
    await viewer.click('#copySop');
    await viewer.waitForFunction(() => !!window.__clip);
    const clip = await viewer.evaluate(() => window.__clip);
    const cliSop = cli('sop', id);
    const line = s => s.split('\n').find(l => /^\d+\..*Contact /.test(l));
    check('indexed SOP: clipboard and CLI mask a person only marked 45 minutes after opening', cliSop.code === 0 &&
      !!line(clip) && line(clip) === line(cliSop.out) && !/Runa|Pebblewick/.test(clip + cliSop.out), JSON.stringify({ studio: line(clip), agent: line(cliSop.out) }));
    await viewer.close();
  }
  const anchorFixtures = await settings.evaluate(async ({ cases, contact }) => {
    const { openDB, dumpSession, importDump } = await import('./db.js');
    const db = await openDB();
    const tabId = 1, ts = Date.now() - 60_000, url = 'https://example.test/dashboard';
    const element = (id, tagName, attributes, childNodes) => ({ type: 2, id, tagName, attributes, childNodes });
    const text = (id, textContent) => ({ type: 3, id, textContent });
    try {
      const fixtures = [];
      for (const [suffix, href] of cases) {
        const body = element(3, 'body', {}, [
          element(4, 'a', { href }, [text(5, 'Fixture link')]),
          element(6, 'a', { href: 'https://www.linkedin.com/in/fixture-profile' }, [text(7, 'Nerys Fennwick')]),
        ]);
        const id = await importDump(db, {
          format: 'afr-session', version: 2,
          session: { id: 'stored-anchor-' + suffix, name: 'Synthetic anchor scan', startedAt: ts, endedAt: ts + 4000 },
          tabs: [{ tabId, url, title: 'Dashboard' }],
          chunks: [{ tabId, pageId: 'dashboard', seq: 0, t0: ts, t1: ts, events: [
            { type: 4, timestamp: ts, data: { href: url, width: 800, height: 600 } },
            { type: 2, timestamp: ts, data: { node: { type: 0, id: 1, childNodes: [element(2, 'html', {}, [body])] } } },
          ] }],
          steps: ['Open dashboard', contact, 'Return to dashboard'].map((target, i) => ({
            tabId, ts: ts + (i + 1) * 1000, kind: 'click', verb: 'Clicked', target, label: 'Clicked ' + target,
          })),
        });
        const stored = await dumpSession(db, id);
        const anchors = stored.chunks[0].events[1].data.node.childNodes[0].childNodes[0].childNodes;
        fixtures.push({ suffix, id, persisted: anchors[0].tagName === 'a' && anchors[0].attributes.href === href });
      }
      return fixtures;
    } finally { db.close(); }
  }, { cases: ANCHOR_CASES, contact: CONTACT });
  check('stored anchor tests run without raw consent', cli('status').json?.agentControl?.rawAllowed === false);
  for (const { suffix, id, persisted } of anchorFixtures) {
    check(`stored ${suffix} anchor: href round-trips unchanged through IndexedDB`, persisted);
    for (const cmd of ['show', 'sop']) {
      const result = cli(cmd, id);
      checkAnchorOutput('CLI ' + cmd, suffix, id, result.code === 0, result.out, result.json);
    }
  }
  const outFile = path.join(tmp, 'export.json');
  r = cli('export', sessionId, '--out', outFile);
  const dumpText = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
  let dump = null; try { dump = JSON.parse(dumpText); } catch (e) { /* checked below */ }
  check('CLI export: redacted session file', r.code === 0 && r.json.redacted === true && dump && dump.format === 'afr-session' && dump.chunks.length > 0, r.out);
  check('CLI export: no email or phone anywhere in the file', dumpText && !/sara\.ahmed|1234567/.test(dumpText));
  const pageText = dump ? JSON.stringify(dump.chunks) : '';
  check('CLI export: page DOM text masked (heading, button), layout kept', pageText && !/Invoice dashboard|Send invoice|Client contact/.test(pageText) && /"tagName":"button"/.test(pageText), pageText.length + ' chars of events');
  {
    // the recording's typed-echo key (its own store) and tags never appear in an agent export
    const sw2 = ctx.serviceWorkers()[0];
    const echo = await sw2.evaluate(async (id) => {
      const d = await new Promise((res, rej) => { const q = indexedDB.open('afr'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
      const get = (store, k) => new Promise((res, rej) => { const q = d.transaction(store).objectStore(store).get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
      return { key: (await get('abxEchoKeys', id)) || null, h: ((await get('sessions', id)) || {}).typed?.h || [] };
    }, sessionId).catch((e) => ({ error: String(e) }));
    check('CLI export: no typed-echo key or tags in the file', !echo.error && echo.key && !dumpText.includes(echo.key) && !/"typed"/.test(dumpText) && echo.h.every((t) => !dumpText.includes(t)),
      JSON.stringify({ hasKey: !!echo.key, tags: echo.h && echo.h.length, error: echo.error }));
  }
  r = cli('export', sessionId, '--out', path.join(tmp, 'raw.json'), '--raw');
  check('CLI export --raw refused without the setting', r.code === 1 && r.json.error.code === 'forbidden', r.out);
  for (const as of ['html', 'guide']) {
    const files = [1, 2].map(() => cli('export', sessionId, '--as', as).json?.result?.files[0].path);
    // a page holds the recording packed; the code around it has the alphabet with 0123456789 in it
    const said = f => { const text = fs.readFileSync(f, 'utf8'), packed = [...text.matchAll(/<script type="application\/octet-stream"[^>]*>([^<]+)/g)]; return as === 'html' ? packed.map(m => gunzipSync(Buffer.from(m[1], 'base64'))).join('\n') : text; };
    check(`CLI export --as ${as} twice: two files, both blurred`, new Set(files).size === 2 && files.every(f => f && /\[email\]|•{5}/.test(said(f)) && !/sara\.ahmed|1234567/.test(said(f))), files.join(' '));
    files.forEach(f => f && fs.rmSync(f));
  }

  // the redacted file imports and replays in Studio
  const lib = await ctx.newPage();
  await lib.goto(E('library.html'));
  const imported = await lib.evaluate(async (text) => { const db = await import('./db.js'); const d = await db.openDB(); return db.importDump(d, JSON.parse(text)); }, dumpText);
  check('redacted export imports into Studio', typeof imported === 'string', imported);
  await lib.close();

  r = cli('keep', sessionId);
  check('CLI keep', r.code === 0 && r.json.keep === true);
  r = cli('delete', sessionId);
  check('CLI delete of a kept recording needs --force', r.code === 1 && r.json.error.code === 'conflict');
  r = cli('video', 'latest');
  check('CLI video requires an explicit recording id', r.code === 1 && r.json.error.code === 'bad_request', r.out);

  r = cli('settings', 'set', 'quality=full', 'blur.amounts=true');
  const r2 = cli('settings');
  check('CLI settings set/get', r.code === 0 && r2.json.settings.quality === 'full' && r2.json.settings.blur.amounts === true, r2.out);

  // in-browser agent page
  const ap = await ctx.newPage();
  await ap.goto(E('agent.html?cmd=recordings.list&limit=2&agent=playwright'));
  await ap.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
  const page = await ap.evaluate(() => ({ text: document.getElementById('result').textContent, url: location.search, title: document.title }));
  let pj = null; try { pj = JSON.parse(page.text); } catch (e) { /* fail below */ }
  check('agent page: URL command runs and shows JSON (only this caller\'s and the person\'s recordings)', pj && pj.ok && Array.isArray(pj.result.recordings) && pj.result.recordings.every((x) => !x.startedBy || x.startedBy.agent === 'playwright') && /ok/.test(page.title), page.title);
  check('agent page: address rewritten so a reload does not repeat it', page.url === '?ran=recordings.list', page.url);
  const viaJs = await ap.evaluate(() => window.offview.call('status', {}, 'playwright'));
  check('agent page: window.offview.call', viaJs.ok && viaJs.result.recording === false);
  if (shots) await ap.screenshot({ path: path.join(shots, 'agent-page.png'), fullPage: false });

  // MCP over the real bridge
  const mcp = spawn(process.execPath, [path.join(root, 'agent/mcp.mjs')], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const mcpOut = [];
  mcp.stdout.setEncoding('utf8');
  let mbuf = '';
  mcp.stdout.on('data', (c) => { mbuf += c; let i; while ((i = mbuf.indexOf('\n')) >= 0) { mcpOut.push(JSON.parse(mbuf.slice(0, i))); mbuf = mbuf.slice(i + 1); } });
  const send = (o) => mcp.stdin.write(JSON.stringify(o) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-mcp', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'offview_status', arguments: {} } });
  for (let i = 0; i < 50 && mcpOut.length < 3; i++) await sleep(100);
  let requestId = 3;
  try {
    const m3 = mcpOut.find((m) => m.id === 3);
    check('MCP over the real bridge: tools/list + offview_status', mcpOut.find((m) => m.id === 2)?.result.tools.length >= 15 && m3 && !m3.result.isError && JSON.parse(m3.result.content[0].text).recording === false, JSON.stringify(m3)?.slice(0, 200));
    for (const { suffix, id } of anchorFixtures) {
      for (const tool of ['offview_get', 'offview_sop']) {
        send({ jsonrpc: '2.0', id: ++requestId, method: 'tools/call', params: { name: tool, arguments: { id } } });
        let response;
        for (let i = 0; i < 50 && !response; i++) {
          response = mcpOut.find(m => m.id === requestId);
          if (!response) await sleep(100);
        }
        const out = response?.result?.content?.[0]?.text ?? JSON.stringify(response?.error ?? 'No MCP response');
        const ok = !!response?.result && !response.result.isError;
        let json = null;
        if (ok && tool === 'offview_get') {
          try { json = JSON.parse(out); } catch (e) { /* reported by the response check */ }
        }
        checkAnchorOutput('MCP ' + tool, suffix, id, ok, out, json);
      }
    }
  } finally { mcp.kill(); }

  // every agent command is in the diagnostics log
  const diagFile = path.join(tmp, 'diag.json');
  r = cli('diagnostics', '--out', diagFile);
  const diag = JSON.parse(fs.readFileSync(diagFile, 'utf8'));
  const cmds = diag.entries.filter((e) => e.type === 'agent.cmd');
  check('diagnostics: agent commands logged from the bridge and the page', cmds.some((e) => e.cmd === 'start' && e.via === 'native') && cmds.some((e) => e.cmd === 'recordings.list' && e.via === 'page') && cmds.some((e) => e.code === 'forbidden'), cmds.length + ' entries');
  check('diagnostics: recording.start and recording.stop carry via agent', diag.entries.some((e) => e.type === 'recording.start' && e.via === 'agent' && e.scope === 'tabs') && diag.entries.some((e) => e.type === 'recording.stop' && e.via === 'agent'));
  check('diagnostics export carries the agent control state', diag.agentControl && diag.agentControl.enabled === true && diag.agentControl.bridge === 'connected', JSON.stringify(diag.agentControl));

  if (idleCheck) {
    await sleep(40000);
    r = cli('status');
    check('bridge survives 40 s of service-worker idle', r.code === 0, r.out);
  }

  await settings.bringToFront();
  await settings.click('label[for="agent-on"]');
  await sleep(1500);
  r = cli('status');
  check('turning Agent control off closes the bridge', r.code === 3, r.out);
  const ap2 = await ctx.newPage();
  await ap2.goto(E('agent.html?cmd=status'));
  await ap2.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
  const off = await ap2.evaluate(() => JSON.parse(document.getElementById('result').textContent));
  check('agent page refuses while off', off.ok === false && off.error.code === 'disabled');
} finally {
  await ctx.close();
  server.close();
  if (!process.env.KEEP_TMP) fs.rmSync(tmp, { recursive: true, force: true }); else console.log("tmp", tmp);
}
const failed = results.filter((x) => !x.ok).length;
console.log('\n' + (results.length - failed) + '/' + results.length + ' checks passed');
process.exit(failed ? 1 : 0);
