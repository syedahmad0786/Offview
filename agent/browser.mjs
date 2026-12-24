import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXTENSION_ID } from '../extension/agent/protocol.js';
import manifest from '../extension/manifest.json' with { type: 'json' };
import { findBrowsers } from './install-browsers.mjs';
import { PROFILE_NAME } from './install-registry.mjs';
import { powershellPath } from './winacl.mjs';
import { DebugPipe } from './relay.mjs';
import { HIDDEN_ENV, noScreen } from './paths.mjs';
import { readRecord, secret, writeRecord } from './tasks.mjs';

const extension = fileURLToPath(new URL('../extension', import.meta.url));
export const extensionURL = `chrome-extension://${EXTENSION_ID}/`;
export const workerURL = extensionURL + manifest.background.service_worker;
const win = process.platform === 'win32';
const hidden = { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' };

// A Mac checks a browser it has not run before, which can take longer than any answer to --version should. The bundle
// says what it is without being run.
export function bundleText(exe, read = file => execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', file], { ...hidden, timeout: ASK_MS })) {
  const info = path.join(path.dirname(exe), '..', 'Info.plist');
  if (path.basename(path.dirname(exe)) !== 'MacOS' || !fs.existsSync(info)) return null;
  const xml = read(info), value = key => xml.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`))?.[1];
  const name = value('CFBundleName') || value('CFBundleDisplayName'), version = value('CFBundleShortVersionString');
  return name && version ? name + ' ' + version : null;
}

// How long the browser's program, or the system asked about it, has to say which browser it is. Ten seconds were too
// few where the program had to be read from a cold, slow disk first. The answer of a program that still says nothing
// names what happened, and keeps the code by which the keeper knows a start that was only slow (keeper.mjs).
export const ASK_MS = 30000;
export function asked(run) {
  try { return run(); } catch (error) {
    if (error?.code !== 'ETIMEDOUT') throw error;
    throw Object.assign(new Error(`The browser did not say which version it is within ${ASK_MS / 1000} seconds. This computer is very busy or its disk is slow.`), { code: 'ETIMEDOUT' });
  }
}

// A browser that only missed its time. One that refuses the extension answers at once and says something else.
export const onlyLate = error => /^(?:Browser command timed out\.|Offview worker did not start within )/.test(String(error?.message || ''));

function identify(file) {
  const exe = fs.realpathSync(file);
  const text = asked(() => win ? execFileSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command',
    '$v=(Get-Item -LiteralPath $env:OFFVIEW_EXE).VersionInfo; $v.ProductName + " " + $v.ProductVersion'],
  { ...hidden, env: { ...process.env, OFFVIEW_EXE: exe }, timeout: ASK_MS }) :
    process.platform === 'darwin' && bundleText(exe) || execFileSync(exe, ['--version'], { ...hidden, timeout: ASK_MS }));
  const version = text.match(/\b\d+\.\d+\.\d+\.\d+\b/)?.[0];
  if (!version || !/Chrome|Chromium/i.test(text)) throw new Error('Cannot determine Chrome version.');
  return { exe, version, testing: /Chrome for Testing/i.test(text) };
}

export function checkVersion(previous, browser) {
  if (previous && (previous.exe !== browser.exe || previous.testing !== browser.testing ||
      parseInt(previous.version) > parseInt(browser.version))) {
    throw new Error(`This profile requires the same browser (${previous.exe}) at major version ${parseInt(previous.version)} or newer. Cannot switch or downgrade.`);
  }
}

export function checkProfilePath(profile) {
  const databaseSuffix = 123;
  const journalSuffix = '-journal'.length;
  if (profile.length + databaseSuffix + journalSuffix >= 260) {
    throw new Error(`The Chrome profile path is too long for Windows (${profile.length} characters, maximum 128). Choose a shorter private folder with --dir before starting Chrome.`);
  }
}

const downloadError = (why, next) => new Error(`Offview has no browser it can use here, and Chrome for Testing could not be downloaded: ${why}. ${next}, or name an installed Chrome or Chromium with --browser PATH.`);
const noAnswer = (url, e) => downloadError(`${new URL(url).host} did not answer (${e.cause?.code || e.cause?.message || e.code || e.name})`, 'Connect this computer to the internet and try again');

export async function download(root, notify) {
  const platform = {
    'win32-x64': 'win64', 'win32-ia32': 'win32', 'win32-arm64': 'win64',
    'darwin-arm64': 'mac-arm64', 'darwin-x64': 'mac-x64',
    'linux-x64': 'linux64', 'linux-arm64': 'linux-arm64',
  }[`${process.platform}-${process.arch}`];
  if (!platform) throw new Error('Chrome for Testing is unavailable here. Use --browser PATH.');
  const folder = `chrome-${platform}`;
  const target = path.join(root, folder);
  const exe = path.join(target, win ? 'chrome.exe' : process.platform === 'darwin'
    ? 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing' : 'chrome');
  if (fs.existsSync(exe)) return exe;
  await notify('Downloading stable Chrome for Testing from Google.');
  const get = async url => {
    const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(300000) }).catch(e => { throw noAnswer(url, e); });
    if (!r.ok) throw downloadError(`${new URL(url).host} answered ${r.status}`, 'Try again later');
    return r;
  };
  const version = (await (await get('https://googlechromelabs.github.io/chrome-for-testing/LATEST_RELEASE_STABLE')).text()).trim();
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid Chrome for Testing version.');
  const tmp = fs.mkdtempSync(path.join(root, '.download-'));
  try {
    const url = `https://storage.googleapis.com/chrome-for-testing-public/${version}/${platform}/${folder}.zip`;
    const r = await get(url);
    await pipeline(r.body, fs.createWriteStream(path.join(tmp, 'chrome.zip'), { flags: 'wx', mode: 0o600 })).catch(e => {
      throw ['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EDQUOT'].includes(e.code) ? downloadError(`the file could not be written (${e.code})`, `Make room or check the access to ${root}`) : noAnswer(url, e);
    });
    if (win) execFileSync(path.join(process.env.SystemRoot, 'System32/tar.exe'), ['-xf', 'chrome.zip'], { ...hidden, cwd: tmp });
    else {
      if (!fs.existsSync('/usr/bin/unzip')) throw downloadError('unpacking it needs unzip, which is not installed here', 'Install unzip');
      execFileSync('/usr/bin/unzip', ['-q', 'chrome.zip'], { ...hidden, cwd: tmp });
    }
    if (!fs.existsSync(exe)) fs.renameSync(path.join(tmp, folder), target);
    return exe;
  } finally {
    // the file of a download that broke off can still be opening
    try { fs.rmSync(tmp, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
}

function withDisabledFeatures(args, extra) {
  const features = [];
  const kept = [];
  for (const arg of args) {
    if (arg.startsWith('--disable-features=')) {
      for (const feature of arg.slice('--disable-features='.length).split(',')) {
        if (feature && !features.includes(feature)) features.push(feature);
      }
    } else kept.push(arg);
  }
  for (const feature of extra) if (!features.includes(feature)) features.push(feature);
  if (features.length) kept.push('--disable-features=' + features.join(','));
  return kept;
}

function startedFile(root) {
  return path.join(root, 'started.json');
}

function firstLaunch(root, version) {
  const started = readRecord(startedFile(root));
  return !started?.versions?.includes(version);
}

function markStarted(root, version) {
  const started = readRecord(startedFile(root)) || { versions: [] };
  if (!started.versions.includes(version)) started.versions.push(version);
  writeRecord(startedFile(root), started);
}

// low: everything this browser does comes after other work. It is set at launch, because its processes inherit it and
// an ordinary account cannot take it back.
function chrome(browser, profile, args, pipe, bridge, low) {
  const options = ['--no-first-run', '--disable-default-apps', '--no-default-browser-check', '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble', '--user-data-dir=' + profile, '--profile-directory=' + PROFILE_NAME];
  if (process.platform === 'darwin') options.push('--use-mock-keychain');
  if (process.platform === 'linux') options.push('--password-store=basic');
  const [exe, ...first] = low && !win ? ['/usr/bin/env', 'nice', '-n', '19', browser.exe] : [browser.exe];
  const child = spawn(exe, [...first, ...options, ...args], {
    env: { ...process.env, [HIDDEN_ENV]: bridge ? '' : '1' }, windowsHide: args.includes('--headless=new'), stdio: pipe ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] : 'ignore',
  });
  if (low && win && child.pid) try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch {}
  const exit = new Promise(resolve => {
    child.once('error', () => resolve(-1));
    child.once('exit', code => resolve(code));
  });
  return { child, exit };
}

async function checkNavigation(open, notify, redirect) {
  const route = '/' + secret();
  const { promise, resolve } = Promise.withResolvers();
  const server = http.createServer((req, res) => {
    if (req.url !== route || req.method !== 'GET' || req.headers.host !== host || req.headers.origin !== undefined) {
      return res.writeHead(404).end();
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.once('finish', () => resolve(true));
    if (redirect) res.writeHead(302, { Location: redirect }).end();
    else res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Ready</title>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = `127.0.0.1:${server.address().port}`;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await notify('Chrome missed the first page load. Retrying once.');
      await open(`http://${host}${route}`);
      if (await Promise.race([promise, delay(8000, false, { ref: false })])) return attempt > 0;
    }
    throw new Error('Chrome could not load the local readiness page.');
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export async function checkPage(browser, notify) {
  const { targetId } = await browser.pipe.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.pipe.send('Target.attachToTarget', { targetId, flatten: true });
  const retried = await checkNavigation(url => browser.pipe.send('Page.navigate', { url }, sessionId), notify);
  for (let i = 0; i < 100; i++) {
    if (await browser.evaluate('document.readyState === "complete" && document.title === "Ready"', sessionId).catch(() => false)) {
      return retried;
    }
    await delay(50);
  }
  throw new Error('Chrome did not finish loading the readiness page.');
}

async function signIn(browser, profile, signin, notify) {
  let first;
  setDownloads(profile);
  // Other accounts can read a command line. The address goes through a page in this private folder instead.
  const page = path.join(path.dirname(profile), 'signin.html');
  const launch = url => {
    let target = url;
    if (url !== 'about:blank') {
      fs.rmSync(page, { force: true });
      fs.writeFileSync(page, `<meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${url}">`, { mode: 0o600, flag: 'wx' });
      target = pathToFileURL(page).href;
    }
    const instance = chrome(browser, profile, ['--disable-extensions', target], false);
    first ??= instance;
  };
  try {
    const retried = signin !== 'about:blank' ? await checkNavigation(launch, notify, signin) : launch(signin);
    if (await first.exit !== 0) throw new Error('Sign-in browser failed. Check the display and close any open profile.');
    return { browser, retried };
  } catch (e) {
    first?.child.kill();
    throw e;
  } finally { fs.rmSync(page, { force: true }); }
}

// Where this browser puts a download when nobody chose a folder. Without one that is the person's own Downloads folder,
// also in a profile that an agent's task used before. The same file turns off Chrome's offer to keep a password.
function setDownloads(profile, folder) {
  const file = path.join(profile, PROFILE_NAME, 'Preferences');
  let all = {};
  if (fs.existsSync(file)) try { all = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { if (!folder) return; }
  const { default_directory, prompt_for_download, ...rest } = all.download || {};
  all.credentials_enable_service = false;
  all.profile = { ...all.profile, password_manager_enabled: false };
  all.download = folder ? { ...rest, default_directory: folder, prompt_for_download: false } : rest;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(all), { mode: 0o600 });
}

// Chrome for Testing hands over the pictures of a hidden page one to two seconds late on Windows with a graphics card
// (measured on 159 with an NVIDIA card; installed Chrome does not). Without DirectComposition, which only shows windows
// on a screen, they come at once, and pages keep the graphics card and WebGL.
export const pictureSwitches = ({ testing }, show, platform = process.platform) => platform === 'win32' && testing && !show ? ['--disable-direct-composition'] : [];

async function load(browser, profile, show, flag, { bridge, downloads, low, root }) {
  setDownloads(profile, downloads);
  let args = ['--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--window-size=1280,720'];
  if (!show) args.push('--headless=new');
  args.push(...pictureSwitches(browser, show));
  if (process.platform === 'darwin' && !show) {
    args = withDisabledFeatures(args, ['NativeNotifications', 'SystemNotifications']);
  }
  if (flag) args.push('--load-extension=' + extension);
  const { child, exit } = chrome(browser, profile, [...args, 'about:blank'], true, bridge, low);
  if (!child.pid) throw new Error('Cannot launch Chrome.');
  const pipe = new DebugPipe(child);
  let closing;
  const close = () => closing ??= (async () => {
    pipe.send('Browser.close', {}, undefined, { timeout: 4000 }).catch(() => {});
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exit;
    clearTimeout(timer);
  })();
  const first = firstLaunch(root, browser.version);
  const limit = first ? 60000 : 15000;
  const waiting = first
    ? `the Offview extension worker on the first launch of ${browser.version}`
    : 'the Offview extension worker';
  try {
    const deadline = Date.now() + limit;
    if (!flag) {
      const { id } = await pipe.send('Extensions.loadUnpacked', { path: extension, enableInIncognito: true }, undefined, { timeout: limit });
      if (id !== EXTENSION_ID) throw new Error('Unexpected extension identity.');
    }
    while (Date.now() < deadline) {
      const { targetInfos } = await pipe.send('Target.getTargets', {}, undefined, { timeout: Math.max(1, deadline - Date.now()) });
      const worker = targetInfos.find(t => t.type === 'service_worker' && t.url === workerURL);
      if (worker) {
        const { sessionId } = await pipe.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
        const evaluate = async (expression, session = sessionId) => {
          const { result, exceptionDetails } = await pipe.send('Runtime.evaluate', {
            expression, returnByValue: true, awaitPromise: true,
          }, session);
          if (exceptionDetails) {
            const detail = exceptionDetails.exception?.description || exceptionDetails.text;
            throw Object.assign(new Error(detail?.split('\n')[0] || 'Offview could not complete the browser operation.'), { code: 'browser_exception' });
          }
          return result.value;
        };
        while (Date.now() < deadline) {
          if (await evaluate('globalThis.chrome?.runtime?.id').catch(() => null) === EXTENSION_ID) {
            markStarted(root, browser.version);
            return { pipe, child, close, exit, evaluate, worker: sessionId, browser };
          }
          await delay(50);
        }
      }
      await delay(50);
    }
    throw new Error(`Offview worker did not start within ${limit / 1000} seconds while waiting for ${waiting}.`);
  } catch (error) {
    await close();
    throw error;
  }
}

// One fingerprint of the installed extension: the name and content of every file in it. A build that replaces the
// files without a new version number still changes it.
export function installedStamp(dir = extension) {
  const hash = createHash('sha256');
  const walk = folder => {
    for (const item of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const file = path.join(folder, item.name);
      if (item.isDirectory()) walk(file);
      else if (item.isFile()) hash.update(path.relative(dir, file).split(path.sep).join('/') + '\0').update(fs.readFileSync(file)).update('\0');
    }
  };
  walk(dir);
  return hash.digest('hex');
}

// Chrome keeps a profile's extension worker as it first read it and, with an unchanged version number, can go on
// running that copy after the files on disk were replaced. Removing the saved worker makes the next start of the
// browser read the installed files again. Nothing the extension stored is touched.
async function forgetWorker(pipe) {
  const { targetInfos } = await pipe.send('Target.getTargets');
  const page = targetInfos.find(t => t.type === 'page') || await pipe.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await pipe.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  await pipe.send('ServiceWorker.enable', {}, sessionId);
  await pipe.send('ServiceWorker.unregister', { scopeURL: extensionURL }, sessionId);
}

// bridge: lets this browser start the person's native bridge. Never for a browser an agent works in.
// downloads: the folder for downloads when a client chose none.
export async function openBrowser({ root, folder, browser, show, signin, bridge = false, downloads, low = false, notify = console.error }) {
  if (show && noScreen()) throw new Error('A browser window needs a screen, and this session has none.');
  const pin = path.join(folder, 'browser.json');
  const profile = path.join(folder, 'data');
  if (win) checkProfilePath(profile);
  const previous = readRecord(pin);
  if (!previous && fs.existsSync(profile)) throw new Error('Cannot verify this profile’s browser version.');
  const installed = () => process.platform === 'linux' && fs.existsSync('/usr/bin/google-chrome-stable')
    ? '/usr/bin/google-chrome-stable' : findBrowsers({ names: ['chrome', 'chromium'] }).find(b => b.exe)?.exe;
  const selected = browser || previous?.exe || installed();
  const fallback = async () => {
    const candidate = identify(process.env.OFFVIEW_CHROME_FOR_TESTING || await download(root, notify));
    if (!candidate.testing) throw new Error('Expected Chrome for Testing.');
    return candidate;
  };
  const first = selected ? identify(selected) : await fallback();
  checkVersion(previous, first);
  writeRecord(pin, first);
  if (signin) return signIn(first, profile, signin, notify);
  // Which files this profile's worker was last read from. Checked at every start, so the worker that runs always
  // belongs to the installed files.
  const note = path.join(folder, 'extension.json');
  const stamp = installedStamp();
  const used = fs.existsSync(profile);
  let ran;
  try { ran = readRecord(note)?.stamp; } catch {}
  // A browser that still runs on this profile makes a new one leave at once ("Browser disconnected."). The only one
  // that can be there is a browser whose own process was ended a moment ago, and it ends by itself once it notices.
  // So a used profile is tried again for a few seconds before anything else is concluded.
  const start = async () => {
    for (let attempt = 0; ; attempt++) {
      try { return await load(first, profile, show, false, { bridge, downloads, low, root }); } catch (error) {
        if (!used || attempt === 8 || error.message !== 'Browser disconnected.') throw error;
        await delay(500);
      }
    }
  };
  const launch = async () => {
    try {
      return { ...await start(), flag: false };
    } catch (error) {
      // The person's own Chrome, cold after hours without use, can miss its time once. It gets a second try, now warm,
      // before Offview moves to Chrome for Testing, which is a download.
      if (!first.testing && onlyLate(error)) {
        await notify('The browser was slow to start. Offview is trying it once more.');
        try { return { ...await start(), flag: false }; } catch (again) { error = again; }
      }
      if (!first.testing && folder.endsWith('.named')) {
        throw new Error(`Offview could not load (${error.message}). A named profile cannot switch to Chrome for Testing.`);
      }
      await notify(`Offview could not load (${error.message}). Retrying in Chrome for Testing.`);
      const testing = first.testing ? first : await fallback();
      if (!first.testing) {
        writeRecord(pin, testing);
        try {
          return { ...await load(testing, profile, show, false, { bridge, downloads, low, root }), fallback: 'Chrome for Testing', flag: false };
        } catch {
          await notify('Retrying with the Chrome for Testing extension flag.');
        }
      }
      return { ...await load(testing, profile, show, true, { bridge, downloads, low, root }), fallback: 'Chrome for Testing extension flag', flag: true };
    }
  };
  let { flag, ...opened } = await launch();
  if (used && ran !== stamp) {
    // This profile ran other files last time: its saved worker goes, and the browser starts once more.
    const { fallback: fellBack } = opened;
    try {
      await forgetWorker(opened.pipe);
    } catch (error) {
      await opened.close();
      throw new Error('Offview could not bring this profile up to the installed files. ' + error.message);
    }
    await opened.close();
    opened = { ...await load(opened.browser, profile, show, flag, { bridge, downloads, low, root }), ...(fellBack && { fallback: fellBack }), refreshed: true };
  }
  if (ran !== stamp) writeRecord(note, { v: 1, stamp });
  return opened;
}
