// Agent video jobs through the real CLI and the real MCP server: a hidden-Studio export answers with a job id at once,
// and the existing status command watches the same job to its protected result.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { root } from './export-lib.mjs';

const script = f => path.join(root, 'agent', f);
// a finished video can also say how long it is against the recording (#26, export cuts): cut, recordingMs,
// videoMs, leftOutMs and lengthNote together (shortenedMs and cardsMs only when there are any). They are checked
// to come together and left out of the shape compared here.
export const LENGTH_KEYS = ['cut', 'leftOutMs', 'lengthNote', 'recordingMs', 'videoMs'];
export function doneKeysOf(r) {
  const has = LENGTH_KEYS.filter((k) => Object.hasOwn(r, k));
  assert.ok(!has.length || has.length === LENGTH_KEYS.length, 'length fields come together: ' + JSON.stringify(r));
  return Object.keys(r).filter((k) => !LENGTH_KEYS.includes(k) && k !== 'shortenedMs' && k !== 'cardsMs').sort();
}
export const doneKeys = ['bytes', 'delivery', 'frames', 'id', 'jobId', 'mime', 'omittedDurationMs', 'omittedScenes', 'status', 'surface', 'timelineDurationMs'];

export function cliJson(env, args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [script('offview.mjs'), ...args], { env, timeout: timeoutMs, maxBuffer: 1 << 20 }, (error, stdout) => {
      try { resolve(JSON.parse(stdout)); } catch { reject(error || new Error(`CLI printed no JSON: ${stdout}`)); }
    });
  });
}

// surface: how the video is painted (the fixed enum agent/video.js SURFACES); a hidden Studio renders in the background.
export function assertStarted(reply, id, surface = 'background') {
  assert.equal(reply.status, 'rendering', JSON.stringify(reply));
  assert.deepEqual(Object.keys(reply).sort(), ['id', 'jobId', 'status', 'surface'], JSON.stringify(reply));
  assert.equal(reply.surface, surface, JSON.stringify(reply));
  assert.equal(reply.id, id);
  assert.match(reply.jobId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
}

export function assertDone(status, id, jobId, surface = 'background') {
  assert.equal(status.status, 'done', JSON.stringify(status));
  assert.deepEqual(doneKeysOf(status), doneKeys, JSON.stringify(status));
  assert.equal(status.surface, surface, JSON.stringify(status));
  assert.equal(status.id, id);
  assert.equal(status.jobId, jobId);
  assert.equal(status.delivery, 'viewer-requested');
  assert.ok(Number.isSafeInteger(status.frames) && status.frames > 0 && Number.isSafeInteger(status.bytes) && status.bytes > 0);
}

// offview video ID, then offview video-status ID JOB_ID --wait. onStarted runs between the two (checks at reply time).
export async function cliJob(env, id, { waitSeconds = 3600, onStarted } = {}) {
  const t0 = Date.now();
  const reply = await cliJson(env, ['video', id, '--timeout', '120'], 130000);
  const replyMs = Date.now() - t0;
  assertStarted(reply, id);
  await onStarted?.(reply, replyMs);
  const status = await cliJson(env, ['video-status', id, reply.jobId, '--wait', '--timeout', String(waitSeconds)], waitSeconds * 1000 + 30000);
  return { reply, replyMs, status, totalMs: Date.now() - t0 };
}

// One MCP server session: initialize, offview_export_video, then offview_export_video_status with wait:true.
export function mcpSession(env) {
  const child = spawn(process.execPath, [script('mcp.mjs')], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  let serial = 0;
  createInterface({ input: child.stdout }).on('line', line => {
    const m = JSON.parse(line);
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  });
  const request = (method, params) => new Promise(resolve => {
    const id = ++serial;
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const tool = async (name, args) => {
    const m = await request('tools/call', { name, arguments: args });
    return JSON.parse(m.result.content[0].text);
  };
  const close = () => new Promise(resolve => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    child.once('exit', resolve);
    child.stdin.end();
  });
  return { request, tool, close, child, lastId: () => serial };
}

export async function mcpJob(env, id, { onStarted } = {}) {
  const session = mcpSession(env);
  try {
    assert.ok((await session.request('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo);
    const t0 = Date.now();
    const reply = await session.tool('offview_export_video', { id });
    const replyMs = Date.now() - t0;
    assertStarted(reply, id);
    await onStarted?.(reply, replyMs);
    const status = await session.tool('offview_export_video_status', { id, jobId: reply.jobId, wait: true });
    return { reply, replyMs, status, totalMs: Date.now() - t0 };
  } finally {
    assert.equal(await session.close(), 0);
  }
}

// Polls the job once a quarter second until it leaves "rendering": done, waiting_for_visibility or a typed error.
export async function settle(status, deadlineMs = 120000) {
  const until = Date.now() + deadlineMs;
  for (;;) {
    const r = await status();
    if (r.status !== 'rendering') return r;
    if (Date.now() > until) throw new Error(`The video job was still rendering after ${deadlineMs} ms`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}
