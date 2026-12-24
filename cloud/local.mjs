import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, copyFileSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

export async function localWorker({ timeoutMs = 5400000, containers = false, storageOnly = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'offview-cloud-'));
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' };
  const options = { cwd: dir, env, stdio: 'ignore' };
  const key = randomBytes(32).toString('hex');
  const code = randomBytes(16).toString('hex');
  const digest = createHash('sha256').update(code).digest('hex');
  let child;
  async function close() {
    if (child && child.exitCode === null && !child.signalCode) {
      child.kill();
      await once(child, 'exit');
    }
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    for (const f of ['worker.js', 'schema.sql']) copyFileSync(new URL(f, import.meta.url), path.join(dir, f));
    const config = readFileSync(new URL('wrangler.jsonc', import.meta.url), 'utf8')
      .replace('"./render/Dockerfile"', JSON.stringify(fileURLToPath(new URL('render/Dockerfile', import.meta.url))))
      .replace('"build_context": ".."', '"build_context": ' + JSON.stringify(fileURLToPath(new URL('..', import.meta.url))))
      .replace('"RENDER_TIMEOUT_MS": "5400000"', '"RENDER_TIMEOUT_MS": ' + JSON.stringify(String(timeoutMs)));
    if (storageOnly) {
      const { wranglerConfig } = await import('../agent/cloud-setup.mjs');
      writeFileSync(path.join(dir, 'wrangler.jsonc'), JSON.stringify(wranglerConfig({ render: false, databaseId: '00000000-0000-0000-0000-000000000000' })));
    } else writeFileSync(path.join(dir, 'wrangler.jsonc'), config);
    writeFileSync(path.join(dir, '.dev.vars'), `SIGNING_KEY=${key}\n`, { mode: 0o600 });
    const sql = ['d1', 'execute', 'offview-index', '--local'];
    execFileSync('wrangler', [...sql, '--file', 'schema.sql'], options);
    execFileSync('wrangler', [...sql, '--command', `INSERT INTO invites VALUES ('${digest}',${Date.now() + 600000})`], options);
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const port = socket.address().port;
    socket.close();
    const endpoint = `http://127.0.0.1:${port}`;
    child = spawn('wrangler', ['dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--log-level', process.env.OFFVIEW_WRANGLER_LOG || 'none', '--enable-containers=' + containers], { ...options, stdio: process.env.OFFVIEW_WRANGLER_LOG ? ['ignore', 'inherit', 'inherit'] : 'ignore' });
    for (let i = 0; i < 1200 && child.exitCode === null; i++) {
      if (await fetch(endpoint + '/videos').then(r => r.status === 401, () => false)) return { dir, code, endpoint, key, close };
      await delay(150);
    }
    throw new Error('Local Worker did not start.');
  } catch (e) { await close(); throw e; }
}
