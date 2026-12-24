// Windows test kit for window-origin targeting (agent/window-origin.cs), synthetic windows only. It builds the helper into its own
// temporary folder (never the installed one), compiles tests/fixtures/origin-window.cs under the names Aside.exe,
// chrome.exe, msedge.exe and offview-host.exe, and opens windows of class Chrome_WidgetWin_1 that are never
// activated and sit at the bottom of the z-order. Each scenario starts the bridge chain the way a browser does
// (browser -> cmd -> offview-host -> node) and asks the real helper for an Aside window:
//   chrome, edge   a Chrome or Edge caller is refused (origin_not_aside), with Aside windows at the same bounds
//   aside          the calling Aside's window is filmed (its own handle, frames), beside Chrome, Edge and a second
//                  Aside process at equal bounds; asked again by its handle; minimized -> no_match, restored -> filmed;
//                  moved after the lookup -> no_match; closed while filmed -> closed
//   two            two equal windows of the calling Aside -> ambiguous; asked by one's handle -> that window
//   elsewhere      the calling Aside has no window there, another Aside process does -> no_match
// Usage: node tests/fixtures/window-origin-kit.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { compilerPath, windowsLaunchers } from '../../agent/windows-launcher.mjs';
import { bindPopup, installCapture, windowCapture, captureOrigin } from '../../agent/windows-capture.mjs';

assert.equal(process.platform, 'win32', 'This kit requires Windows');
const self = fileURLToPath(import.meta.url);
const B = [240, 180, 960, 640], ELSEWHERE = [300, 260, 700, 500];

if (process.argv[2] === '--inner') await inner(process.argv[3], process.argv[4], process.argv[5]);
else await outer();

async function outer() {
  const dir = fs.mkdtempSync(path.resolve('origin-kit-'));
  const exe = name => path.join(dir, name);
  const children = [];
  try {
    const fingerprint = installCapture(dir);
    assert(fingerprint, 'the helper did not build or its --probe failed');
    console.log('helper built and probed in ' + dir + '\nfingerprint ' + fingerprint);
    const fixture = exe('origin-window.exe');
    execFileSync(compilerPath(), ['/nologo', '/target:exe', '/platform:anycpu', '/out:' + fixture,
      fileURLToPath(new URL('./origin-window.cs', import.meta.url)), fileURLToPath(new URL('../../agent/window-bounds.cs', import.meta.url))], { windowsHide: true });
    for (const name of ['a1/Aside.exe', 'a2/Aside.exe', 'b/chrome.exe', 'b/msedge.exe', 'offview-host.exe']) {
      fs.mkdirSync(path.dirname(exe(name)), { recursive: true });
      fs.copyFileSync(fixture, exe(name));
    }
    const fg = () => execFileSync(exe('offview-host.exe'), ['--ctl', 'fg', '0'], { windowsHide: true, encoding: 'utf8' }).trim();
    const focus = fg();
    const ready = child => new Promise((resolve, reject) => {
      let text = '';
      const lines = [];
      child.stdout.on('data', d => {
        text += d;
        for (let i; (i = text.indexOf('\n')) >= 0; text = text.slice(i + 1)) lines.push(text.slice(0, i).trim());
        if (lines[0]?.startsWith('ready ') && !child.ready) { child.ready = true; resolve(lines); }
      });
      child.on('exit', code => { child.lines = lines; child.ready ? null : reject(new Error('fixture exited ' + code)); });
    });
    // decoys at the same bounds: Chrome, Edge and a second, separate Aside process
    const decoys = {};
    for (const name of ['b/chrome.exe', 'b/msedge.exe', 'a2/Aside.exe']) {
      const child = spawn(exe(name), ['--windows', ...B], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
      children.push(child);
      decoys[name] = (await ready(child))[0].split(' ')[2].split(':')[0];
    }
    const b64 = s => Buffer.from(s, 'utf8').toString('base64');
    const comspec = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
    const results = {};
    for (const [scenario, root, windows] of [['chrome', 'b/chrome.exe', [B]], ['edge', 'b/msedge.exe', [B]], ['aside', 'a1/Aside.exe', [B]],
      ['two', 'a1/Aside.exe', [B, B]], ['three', 'a1/Aside.exe', [B, B, B]], ['elsewhere', 'a1/Aside.exe', [ELSEWHERE]]]) {
      const line = '/d /s /c ""' + exe('offview-host.exe') + '" --spawn "' + process.execPath + '" "' + self + '" --inner ' + scenario + ' "' + dir + '" ' + decoys['a2/Aside.exe'] + '"';
      const child = spawn(exe(root), ['--windows', ...windows.flat(), '--run', b64(comspec), b64(line)], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
      children.push(child);
      await ready(child);
      const code = await new Promise(resolve => child.on('exit', resolve));
      const out = child.lines.find(l => l.startsWith('RESULT '));
      assert(out, scenario + ': no result (exit ' + code + '): ' + child.lines.slice(-3).join(' | '));
      results[scenario] = JSON.parse(out.slice(7));
    }
    const rows = [], check = (name, ok, got) => rows.push({ check: name, result: ok ? 'PASS' : 'FAIL', got: JSON.stringify(got) });
    const r = results;
    for (const s of ['chrome', 'edge']) {
      check(s + ': origin other', r[s].origin === 'other', r[s].origin);
      check(s + ': Aside window request refused', r[s].first.code === 'origin_not_aside' && !r[s].first.hwnd, r[s].first);
      check(s + ': the helper itself refuses', r[s].direct.op === 'ended' && r[s].direct.code === 'origin_not_aside', r[s].direct);
    }
    const a = r.aside, own = a.windows[0];
    check('aside: origin aside', a.origin === 'aside', a.origin);
    check('aside: films its own window beside Chrome, Edge and another Aside at equal bounds', a.first.hwnd === own && a.first.frames > 0, a.first);
    check('aside: never a decoy', !Object.values(decoys).includes(a.first.hwnd), decoys);
    check('aside: asked by its handle, the same window', a.pinned.hwnd === own && a.pinned.frames > 0, a.pinned);
    check('aside: minimized -> no_match', a.minimized.code === 'no_match' && !a.minimized.hwnd, a.minimized);
    check('aside: restored -> filmed again', a.restored.hwnd === own && a.restored.frames > 0, a.restored);
    check('aside: moved after the lookup -> no_match', a.moved.code === 'no_match' && !a.moved.hwnd, a.moved);
    check('aside: closed while filmed -> closed', a.closed.hwnd === own && a.closed.reason === 'closed', a.closed);
    check('two: equal windows -> ambiguous', r.two.first.code === 'ambiguous' && !r.two.first.hwnd, r.two.first);
    check('two: asked by the second one\'s handle -> that window', r.two.pinned.hwnd === r.two.windows[1] && r.two.pinned.frames > 0, r.two.pinned);
    const triple = r.three;
    check('three: no proof, no capture', triple.first.code === 'ambiguous' && !triple.first.hwnd, triple.first);
    check('three: popup owner only', triple.owner.hwnd === triple.windows[1] && triple.owner.frames > 0, triple.owner);
    check('three: closed popup, no capture', !triple.stale.hwnd && !triple.stale.frames && triple.stale.code === 'no_match', triple.stale);
    check('three: direct parent only', triple.direct.hwnd === triple.windows[2] && triple.direct.frames > 0, triple.direct);
    check('three: foreign process rejected', triple.foreign === null, triple.foreign);
    check('elsewhere: another Aside process\'s window is never filmed', r.elsewhere.first.code === 'no_match' && !r.elsewhere.first.hwnd, r.elsewhere.first);
    check('elsewhere: the helper itself, asked directly, finds no window of the caller', r.elsewhere.direct.code === 'no_match', r.elsewhere.direct);
    const after = fg();
    check('focus never moved to a fixture window', after === focus && ![...Object.values(decoys), ...Object.values(r).flatMap(x => x.windows)].includes(after), { before: focus, after });
    console.table(rows);
    const failed = rows.filter(x => x.result === 'FAIL').length;
    console.log(failed ? 'FAIL ' + failed + ' of ' + rows.length : 'PASS all ' + rows.length + ' checks');
    if (failed) process.exitCode = 1;
  } finally {
    for (const c of children) { try { c.stdin.end(); } catch {} }
    await delay(500);
    for (const c of children) if (c.exitCode === null) c.kill();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  }
}

async function inner(scenario, dir, decoy) {
  const windows = (process.env.OFFVIEW_KIT_WINDOWS || '').split(';').filter(Boolean).map(w => {
    const [hwnd, dip] = w.split(':');
    const [left, top, width, height] = dip.split(',').map(Number);
    return { hwnd, bounds: { left, top, width, height } };
  });
  const ctl = (...args) => execFileSync(path.join(dir, 'offview-host.exe'), ['--ctl', ...args.map(String)], { windowsHide: true, encoding: 'utf8' }).trim();
  const dipOf = hwnd => { const [left, top, width, height] = ctl('dip', hwnd).split(',').map(Number); return { left, top, width, height }; };
  const origin = captureOrigin(windowsLaunchers(dir).capture);
  const result = { origin, windows: windows.map(w => w.hwnd) };
  let n = 0;
  async function film(target, during) {
    const id = 'kit-' + n++, seen = [];
    let frames = 0;
    const capture = windowCapture(dir, m => {
      if (m.id !== id) return;
      seen.push(m.op);
      if (m.op === 'frame' && m.part === m.parts - 1) { frames++; capture.onBrowser({ type: 'screen', v: 1, id, op: 'ack', seq: m.seq }); }
      if (m.op === 'started') out.hwnd = m.hwnd;
      if (m.op === 'ended') Object.assign(out, { reason: m.reason, code: m.code ?? null, ended: true });
    });
    const out = { hwnd: null };
    capture.onBrowser({ type: 'screen', v: 1, id, op: 'start', optIn: true, startedAt: Date.now(), sessionId: 'kit', laneId: -1,
      target: { kind: 'aside', ...target }, fps: 15, maxLong: 1280, bitrate: 900000 });
    for (let i = 0; i < 160 && !out.ended && frames < 3; i++) await delay(50);
    if (!out.ended && during) {
      await during();
      for (let i = 0; i < 100 && !out.ended; i++) await delay(50);
    }
    if (!out.ended) capture.onBrowser({ type: 'screen', v: 1, id, op: 'stop', endedAt: Date.now() });
    for (let i = 0; i < 60 && !out.ended; i++) await delay(50);
    capture.close();
    return { ...out, frames };
  }
  const [w, w2] = windows;
  if (scenario === 'aside') {
    result.first = await film({ bounds: w.bounds });
    result.pinned = await film({ bounds: w.bounds, hwnd: w.hwnd });
    ctl('min', w.hwnd); await delay(600);
    result.minimized = await film({ bounds: w.bounds });
    ctl('restore', w.hwnd); await delay(600);
    result.restored = await film({ bounds: w.bounds });
    ctl('move', w.hwnd, 300); await delay(400);
    result.moved = await film({ bounds: w.bounds });
    result.closed = await film({ bounds: dipOf(w.hwnd) }, async () => { ctl('close', w.hwnd); });
  } else if (scenario === 'three') {
    result.first = await film({ bounds: w.bounds });
    const bind = async hwnd => {
      let child;
      const proof = await new Promise(resolve => { child = bindPopup(dir, ['--parent-window=' + hwnd], resolve); });
      return { child, proof };
    };
    const popup = await bind(windows[3].hwnd);
    assert(popup.proof);
    const target = { bounds: w.bounds, hwnd: '0', proof: popup.proof };
    result.owner = await film(target);
    ctl('close', windows[3].hwnd);
    await delay(300);
    result.stale = await film(target);
    popup.child.stdin.end();
    const direct = await bind(windows[2].hwnd);
    assert(direct.proof);
    result.direct = await film({ ...target, proof: direct.proof });
    direct.child.stdin.end();
    result.foreign = (await bind(decoy)).proof;
  } else if (scenario === 'two') {
    result.first = await film({ bounds: w.bounds });
    result.pinned = await film({ bounds: w2.bounds, hwnd: w2.hwnd });
  } else {
    // the bounds of the other Aside process's window (elsewhere), or of this browser's own window (chrome, edge)
    const bounds = scenario === 'elsewhere' ? dipOf(decoy) : w.bounds;
    result.first = await film({ bounds });
    // the helper itself, asked directly, with nothing in between: refuses a caller that is not Aside
    const helper = spawn(windowsLaunchers(dir).capture, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let text = '';
    helper.stdout.on('data', d => { text += d; });
    helper.stdin.end(JSON.stringify({ optIn: true, aside: true, bounds: [bounds.left, bounds.top, bounds.width, bounds.height], fps: 5, maxLong: 1280, bitrate: 900000 }) + '\n');
    await new Promise(resolve => helper.on('close', resolve));
    result.direct = JSON.parse(text.trim().split('\n')[0] || '{}');
  }
  console.log('RESULT ' + JSON.stringify(result));
}
