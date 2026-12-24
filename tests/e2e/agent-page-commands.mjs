// The agent page (agent.html) is the Offview page agents drive. It may send agent commands, which go through Agent
// control's rules, and nothing else: not the legacy unredacted dump, the recording list, deletion, site settings,
// diagnostics or backups. The person's own pages keep those commands; the legacy names are gone for everyone.
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || path.resolve('extension');
const browser = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--no-proxy-server'],
});
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const page = async (name) => { const p = await browser.newPage(); await p.goto(new URL(name, worker.url()).href); return p; };
  const settings = await page('settings.html');
  const agent = await page('agent.html');
  const send = (from, msg) => from.evaluate(m => chrome.runtime.sendMessage(m).catch(e => ({ thrown: String(e?.message || e) })), msg);
  const id = 'agent-page-probe';
  const sid = await settings.evaluate(async (id) => {
    const { openDB, createSession } = await import('/db.js');
    const db = await openDB();
    try { await createSession(db, { id, startedAt: Date.now(), name: 'probe' }); } finally { db.close(); }
    return id;
  }, id).catch(() => null);
  const refused = {};
  for (const msg of [
    { cmd: 'dump', sessionId: id }, { cmd: 'delete', sessionId: id }, { cmd: 'sessions' }, { cmd: 'session.delete', id },
    { cmd: 'session.trim', id }, { cmd: 'session.blurNodes', id, blurNodes: [] }, { cmd: 'site.exclude', url: 'https://example.test/' },
    { cmd: 'site.strict', url: 'https://example.test/', on: true }, { cmd: 'diag.export' }, { cmd: 'diag.clear' },
    { cmd: 'backup.set', on: false }, { cmd: 'cleanup.run' }, { cmd: 'start', scope: { mode: 'tabs', tabIds: [] } },
    { cmd: 'telemetry' }, { cmd: 'agent.consent', set: { enabled: true, allowRaw: true } },
  ]) refused[msg.cmd + (msg.set ? '.set' : '')] = await send(agent, msg);
  const agentCall = await send(agent, { cmd: 'agent', via: 'page', req: { v: 1, id: '1', cmd: 'status', args: {} } });
  const consentRead = await send(agent, { cmd: 'agent.consent' });
  const fromSettings = await send(settings, { cmd: 'sessions' });
  const legacy = { dump: await send(settings, { cmd: 'dump', sessionId: id }), delete: await send(settings, { cmd: 'delete', sessionId: id }) };
  const still = await settings.evaluate(async (id) => {
    const { openDB, get } = await import('/db.js');
    const db = await openDB();
    try { return !!(await get(db, 'sessions', id)); } finally { db.close(); }
  }, id);
  const checks = {
    'agent page: every non-agent command is refused': Object.values(refused).every(r => r?.code === 'forbidden'),
    'agent page: the agent router still answers': agentCall && typeof agentCall === 'object' && 'ok' in agentCall,
    'agent page: Agent control state is still readable': consentRead && !consentRead.error,
    'settings page keeps the person\'s commands': Array.isArray(fromSettings),
    'legacy dump and delete are gone for every page': /Unknown command: dump/.test(legacy.dump?.error) && /Unknown command: delete/.test(legacy.delete?.error),
    'the probe recording was neither dumped nor deleted': sid === id && still,
  };
  for (const [label, ok] of Object.entries(checks)) console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
  assert.ok(Object.values(checks).every(Boolean), JSON.stringify({ refused, agentCall, consentRead, legacy, sid, still }));
} finally {
  await browser.close();
}
