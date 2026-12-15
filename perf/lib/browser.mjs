// Launches Playwright's Chromium build directly (no Playwright automation attached) with an
// unpacked extension, and returns a raw CDP connection plus helpers.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { CDP, attach } from './cdp.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function chromiumPath() {
  return chromium.executablePath();
}

export async function launch({ ext, headless = false, width = 1600, height = 1000, userDataDir, extraArgs = [] }) {
  const dir = userDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'abx-perf-'));
  const args = [
    `--user-data-dir=${dir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--password-store=basic',
    '--use-mock-keychain',
    '--disable-sync',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-features=DisableLoadExtensionCommandLineSwitch,Translate,MediaRouter',
    '--autoplay-policy=no-user-gesture-required',
    `--window-size=${width},${height}`,
    '--window-position=0,0',
    ...(ext ? [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] : []),
    ...(headless ? ['--headless=new'] : []),
    ...extraArgs,
    'about:blank',
  ];
  try { fs.unlinkSync(path.join(dir, 'DevToolsActivePort')); } catch { /* fresh profile */ }
  const proc = spawn(chromiumPath(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-20000); });
  const portFile = path.join(dir, 'DevToolsActivePort');
  for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await sleep(100);
  if (!fs.existsSync(portFile)) throw new Error('Chromium did not start:\n' + stderr);
  await sleep(100);
  const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
  const cdp = await new CDP(`ws://127.0.0.1:${port}${wsPath}`).connect();
  const version = await cdp.send('Browser.getVersion');
  const b = { proc, pid: proc.pid, dir, cdp, port: Number(port), version, headless };
  b.targets = async () => (await cdp.send('Target.getTargets')).targetInfos;
  b.attach = (targetId) => attach(cdp, targetId);
  b.close = async () => {
    try { await cdp.send('Browser.close', {}, undefined, 5000); } catch { /* ignore */ }
    cdp.close();
    for (let i = 0; i < 50 && proc.exitCode === null; i++) await sleep(100);
    if (proc.exitCode === null) proc.kill('SIGKILL');
  };
  if (ext) {
    const swFile = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8')).background.service_worker;
    let sw;
    for (let i = 0; i < 100 && !sw; i++) {
      sw = (await b.targets()).find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://') && new URL(t.url).pathname === '/' + swFile);
      if (!sw) await sleep(100);
    }
    if (!sw) throw new Error('extension service worker not found');
    b.extId = new URL(sw.url).host;
  }
  return b;
}

// All processes in the Chromium tree (browser + descendants) with type and CPU ticks.
export function processTree(rootPid) {
  const out = [];
  let children;
  try { children = execFileSync('ps', ['-e', '-o', 'pid=,ppid='], { encoding: 'utf8' }); } catch { return out; }
  const kids = new Map();
  for (const line of children.trim().split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  const queue = [rootPid];
  const hz = 100;
  while (queue.length) {
    const pid = queue.shift();
    for (const k of kids.get(pid) || []) queue.push(k);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const cpu = (Number(f[11]) + Number(f[12])) / hz; // utime + stime, seconds
      let cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      if (cmd.length === 1) cmd = cmd[0].split(' '); // zygote children rewrite their title into one string
      let pss = 0;
      try {
        const m = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').match(/^Pss:\s+(\d+)/m);
        if (m) pss = Number(m[1]) * 1024;
      } catch { /* ignore */ }
      const rssM = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/);
      const typeArg = cmd.find((a) => a.startsWith('--type='));
      let type = typeArg ? typeArg.slice(7) : 'browser';
      if (type === 'renderer' && cmd.includes('--extension-process')) type = 'extension';
      if (type === 'utility') {
        const sub = cmd.find((a) => a.startsWith('--utility-sub-type='));
        if (sub && /storage/i.test(sub)) type = 'storage';
      }
      if (/crashpad_handler$/.test(cmd[0] || '')) type = 'crashpad';
      out.push({ pid, type, cpu, pss, rss: rssM ? Number(rssM[1]) * 1024 : 0 });
    } catch { /* process exited */ }
  }
  return out;
}
