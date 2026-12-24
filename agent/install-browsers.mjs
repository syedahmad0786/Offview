import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST_NAME } from '../extension/agent/protocol.js';
import { WIN_KEYS, expandBrowsers } from './install.mjs';

const browsers = {
  chrome: { name: 'Google Chrome', windows: 'Google/Chrome', exe: 'chrome', mac: 'Google/Chrome', linux: 'google-chrome', bins: ['google-chrome', 'google-chrome-stable'] },
  edge: { name: 'Microsoft Edge', windows: 'Microsoft/Edge', exe: 'msedge', mac: 'Microsoft Edge', linux: 'microsoft-edge', bins: ['microsoft-edge', 'microsoft-edge-stable'], scheme: 'edge' },
  brave: { name: 'Brave Browser', windows: 'BraveSoftware/Brave-Browser', exe: 'brave', mac: 'BraveSoftware/Brave-Browser', linux: 'BraveSoftware/Brave-Browser', bins: ['brave-browser', 'brave-browser-stable', 'brave'], scheme: 'brave' },
  aside: { name: 'Aside', windows: 'Aside', exe: 'Aside', mac: 'Aside', linux: 'Aside', bins: ['aside-browser'] },
  chromium: { name: 'Chromium', windows: 'Chromium', exe: 'chrome', mac: 'Chromium', linux: 'chromium', bins: ['chromium', 'chromium-browser'] },
  vivaldi: { name: 'Vivaldi', windows: 'Vivaldi', exe: 'vivaldi', mac: 'Vivaldi', linux: 'vivaldi', bins: ['vivaldi', 'vivaldi-stable'], scheme: 'vivaldi' },
};

export const BROWSERS = Object.keys(browsers);

function locations(b, platform, home, env) {
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const roots = [base, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432].filter(Boolean);
    const executables = roots.map(root => path.join(root, b.windows, 'Application', b.exe + '.exe'));
    if (b.exe === 'Aside') executables.push(path.join(base, 'Programs', 'Aside', 'Aside.exe'));
    return { profile: path.join(base, b.windows, 'User Data'), executables };
  }
  if (platform === 'darwin') return {
    profile: path.join(home, 'Library', 'Application Support', b.mac),
    executables: ['/Applications', path.join(home, 'Applications')].map(root => path.join(root, b.name + '.app', 'Contents', 'MacOS', b.name)),
  };
  const dirs = (env.PATH || '').split(':').filter(dir => path.isAbsolute(dir));
  return {
    profile: path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), b.linux),
    executables: dirs.flatMap(dir => b.bins.map(bin => path.join(dir, bin))),
  };
}

export function browserProfile(id, { home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  return locations(browsers[id], platform, home, env).profile;
}

function windowsKeys(id) {
  if (id === 'brave') return ['HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts', WIN_KEYS.chrome];
  if (id === 'vivaldi') return [WIN_KEYS.chrome];
  return expandBrowsers([id]).map(key => WIN_KEYS[key]);
}

export function findBrowsers({ names, profileDir, home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  if (profileDir && (platform === 'win32' || names?.length > 1)) {
    throw new Error('--profile-dir is for one Linux/macOS browser and takes its --user-data-dir folder.');
  }
  if (profileDir && platform === 'linux' && names?.includes('brave')) {
    throw new Error('Brave on Linux looks for native hosts in its standard folder even with --user-data-dir. Use --browsers brave without --profile-dir.');
  }
  const selected = names || (profileDir ? ['chromium'] : BROWSERS);
  const found = [];
  for (const id of selected) {
    if (!BROWSERS.includes(id)) throw new Error('Unknown browser: ' + id + '. Choose ' + BROWSERS.join(', ') + '.');
    const browser = browsers[id];
    const { profile, executables } = locations(browser, platform, home, env);
    const exe = executables.find(file => fs.existsSync(file) && fs.statSync(file, { throwIfNoEntry: false })?.isFile());
    if (!names && !profileDir && !exe && !fs.existsSync(path.join(profile, 'Local State')) &&
        !(id === 'aside' && platform !== 'linux' && fs.existsSync(path.join(home, '.aside', 'u', '0', 'bayside.sqlite')))) continue;
    const targets = platform === 'win32'
      ? windowsKeys(id).map(root => ({ browser: id, key: root + '\\' + HOST_NAME }))
      : [{ browser: id, file: path.join(profileDir || profile, 'NativeMessagingHosts', HOST_NAME + '.json') }];
    found.push({ id, name: browser.name, exe, page: (browser.scheme || 'chrome') + '://extensions/', targets });
  }
  return found;
}
