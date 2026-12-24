// Reading a recording where Stop now leaves it: in the Offview library of the test's agent folder.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openBrowser } from '../../agent/browser.mjs';
import { extensionPage } from '../../agent/keeper.mjs';
import { libraryRoot, lockLibrary } from '../../agent/library.mjs';
import { privateDir, readRecord, taskRoot } from '../../agent/tasks.mjs';

export const libraryProfile = dir => privateDir(path.join(libraryRoot(dir), 'profile.named'));

// Ends the library controller of this folder, so its profile can be opened here.
export async function quitLibrary(dir) {
  const root = libraryRoot(dir);
  const pid = readRecord(path.join(root, 'controller.json'))?.pid;
  if (pid) { try { process.kill(pid, 'SIGTERM'); } catch {} }
  for (let i = 0; i < 300; i++) {
    try { lockLibrary(root)(); return; } catch (e) { if (e.code !== 'busy') throw e; }
    await delay(100);
  }
  throw new Error('The library controller did not end.');
}

// expression runs in an extension page of the library browser, with db.js as db and its open database as d.
export async function inLibrary(dir, expression, page = 'library.html') {
  await quitLibrary(dir);
  const b = await openBrowser({ root: taskRoot(dir), folder: libraryProfile(dir) });
  try {
    const view = await extensionPage(b, page);
    return await view.evaluate(`import('./db.js').then(async db => { const d = await db.openDB(); ${expression} })`);
  } finally { await b.close(); }
}

// The saved recording as db.loadSession gives it, or null when the library does not hold it.
export const savedRecording = (dir, id) => inLibrary(dir, `return db.loadSession(d, ${JSON.stringify(id)}).catch(() => null);`);
export const libraryHolds = dir => fs.existsSync(path.join(libraryRoot(dir), 'profile.named', 'data'));
