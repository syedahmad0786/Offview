// Offview Cloud rendering: the original recording, unblurred, packed as one bundle and uploaded to the
// person's own Worker, which renders it in a container with the recording's own blur choices and stores the MP4 as a
// normal cloud video. Runs in the service worker only; pages see sizes, states, ids and the inventory, never the bundle.
// The bundle is a render projection: only what the video can show, and the settings that decide its blur.
import { blurChosen, recordingBlur } from './studio-page.js';
import { UNFINISHED } from './password-cleaning.js';
import { dumpSession, get } from '../db.js';
import { cloudCall } from '../agent/cloud.js';
import { chatOf, maskChat, studioOnly } from './conversation.js';
import '../shared/privacy.js';

// The Worker refuses render uploads above this (cloud/worker.js BUNDLE_MAX); the renderer decodes at most JSON_MAX.
export const BUNDLE_MAX = 256 * 1024 ** 2;
export const JSON_MAX = 500 * 1024 ** 2;
const tooLarge = 'This recording is too large to render in the cloud (limit 256 MB compressed, 500 MB uncompressed). Export it locally instead.';
const RENDER_SETTINGS = ['blur', 'privateSuggested', 'chatInVideo', 'hideCode', 'studioAmounts'];
const MODES = ['walkthrough', 'full'], RATES = [15, 30], FORMATS = ['16x9', '9x16'], SPEEDS = [1, 2, 4];
const hex = bytes => Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
const sha = async data => hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? new TextEncoder().encode(data) : data));
const base64 = bytes => bytes.toBase64 ? bytes.toBase64() : btoa(Array.from(bytes, b => String.fromCharCode(b)).join(''));
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

export const RENDER_ORIGINAL_NOTICE = 'This uploads the original recording, unblurred: included pages, URLs, titles, saved assets, actions, notes, identifiers, timing and everything typed ' +
  '(password and card fields stay masked). Studio blur applies only to the video. Your Worker schedules the original for deletion when rendering ends; cleanup can take longer on failure. The MP4 and timings stay until you delete them.';

// mode and fps go to the Worker; format, speed and the lanes left out travel inside the bundle (and so in the review).
export const STYLE = { captions: true, camera: true, trail: true, notes: true };
export function checkOptions({ mode, fps, format = '16x9', speed = 1, include = null, style = STYLE } = {}) {
  if (!MODES.includes(mode) || !RATES.includes(fps)) throw new Error('Choose Walkthrough or Full, at 15 or 30 fps.');
  if (!FORMATS.includes(format) || !SPEEDS.includes(speed)) throw new Error('Cloud render supports Landscape or Vertical at 1×, 2× or 4×.');
  if (include !== null && (!Array.isArray(include) || include.length > 500 || include.some(t => !Number.isSafeInteger(t)))) throw new Error('Choose the tabs to leave out again.');
  if (!style || typeof style !== 'object' || Object.keys(style).some(k => !Object.hasOwn(STYLE, k) || typeof style[k] !== 'boolean')) {
    throw new Error('Cloud render supports captions, camera, cursor trail and note cards only.');
  }
  return { mode, fps, format, speed, include, style: { ...STYLE, ...style } };
}

// Every address the recording shows: tab addresses and each page's own meta event.
export function recordedUrls(dump) {
  const urls = new Set();
  for (const t of dump.tabs || []) for (const u of [t?.url, t?.firstUrl]) if (typeof u === 'string') urls.add(u);
  for (const s of dump.steps || []) if (typeof s?.url === 'string') urls.add(s.url);
  for (const c of dump.chunks || []) for (const e of c?.events || []) if (e?.type === 4 && typeof e.data?.href === 'string') urls.add(e.data.href);
  return [...urls];
}

// The render projection of a portable dump. Left out: tabs the person hid or unticked (and their steps), Studio-only
// rows (reasoning, checklists, traces), code changes and words the person hid, and every message's words when the
// conversation is off in videos.
function renderProjection(dump, { settings, exclude }) {
  const out = new Set(exclude);
  const session = dump.session || {};
  const tabs = (dump.tabs || []).filter(t => !out.has(Number(t.tabId)));
  const chunks = (dump.chunks || []).filter(c => !out.has(Number(c.tabId)));
  const kept = (dump.steps || []).filter(s => s && !(s.tabId != null && out.has(Number(s.tabId))));
  const words = settings.chatInVideo !== false && !session.chatHidden;
  const visible = kept.filter(s => !studioOnly(s));
  const chat = words ? maskChat(chatOf(visible, null, false, session), { codeHidden: session.codeHidden ?? settings.hideCode }) : [];
  const steps = visible.filter(s => s.kind !== 'chat').concat(chat.map(m => ({ kind: 'chat', ...m }))).sort((a, b) => a.ts - b.ts);
  const urls = recordedUrls({ tabs, chunks, steps });
  const { id, startedAt, endedAt, trim, originalFields, imported, blurNodes, startedBy } = session;
  const summary = { id, startedAt, endedAt, trim, originalFields, imported, blurNodes: blurNodes?.filter(n => !out.has(Number(n.tabId))), ...(startedBy && { startedBy: { agent: startedBy.agent } }),
    ...(session.settings?.recordCanvas && { settings: { recordCanvas: true } }) };
  const projected = { ...dump, session: summary, tabs, chunks, steps };
  const policy = { privateSites: settings.privateSites, privateSuggested: false };
  const privatePages = urls.flatMap((url, i) => globalThis.ABX.privacy.privateFor(url, policy) ? [i] : []);
  const inventory = {
    tabs: tabs.length, leftOut: (dump.tabs || []).length - tabs.length, studioOnly: kept.filter(studioOnly).length,
    messages: chat.length, changes: chat.filter(s => s.change).length, privatePages: privatePages.length,
    blurTerms: Array.isArray(settings.blur?.terms) ? settings.blur.terms.length : 0,
  };
  return { dump: projected, privatePages, inventory };
}

function inventoryText(inv, typed, choice, origin) {
  const parts = [
    `Included: ${plural(inv.tabs, 'page tab')}${inv.leftOut ? ` (${inv.leftOut} hidden or unticked ${inv.leftOut === 1 ? 'tab' : 'tabs'} left out)` : ''}`,
    inv.messages ? `${plural(inv.messages, 'conversation message')} with their words` : 'no conversation',
    inv.changes ? plural(inv.changes, 'code change') : 'no code changes',
    typed?.key ? `the typed-text protection key and ${plural(typed.h.length, 'typed-value tag')}` : 'no typed-text key',
    `${plural(inv.privatePages, 'page marked private', 'pages marked private')} (not your site list)`,
    `${plural(inv.blurTerms, 'custom blur term')}, blur categories and item overrides, suggested-sites, conversation, code and amounts settings. ${inv.blur}`,
    `${choice.format === '9x16' ? 'Vertical' : 'Landscape'} at ${choice.speed}×, ${Object.entries(choice.style).filter(([, on]) => on).map(([k]) => k).join(', ') || 'no captions, camera, trail or notes'}.`,
  ];
  return `${parts.join('; ')} Not included: ${inv.studioOnly ? plural(inv.studioOnly, 'Studio-only row') + ' (reasoning, checklists, traces), ' : 'Studio-only rows, '}` +
    `window and screen video, other recordings and other settings. Destination: ${origin}.`;
}

export function createCloudRender({ db, settings, viewer, bridge, call = cloudCall, store = { dumpSession, get } }) {
  const native = (op, args) => call(op, args, bridge);

  async function bundle(id, choice) {
    const d = await db();
    const dump = await store.dumpSession(d, id);
    const session = dump.session;
    if (!session?.endedAt) throw new Error('Stop this recording before rendering it in the cloud.');
    const record = await store.get(d, 'sessions', id);
    const revision = record?.sourceRevision;
    if (!revision) throw new Error('This recording is still saving. Try again shortly.');
    if (record.cleaning) throw new Error(UNFINISHED + ' Export it from Studio instead.');
    // Typed-text echo protection travels with the original only when it tagged something (its per-recording key
    // tags what was typed, which the original already holds), so the cloud render blurs page echoes of typed values.
    // An upload stays blurred unless the person switched blur off, for this recording or in Settings
    const all = await settings(), chosen = recordingBlur(all, record), on = chosen.enabled || !blurChosen(all, record);
    let typed = null;
    if (!record.imported && on && record.typed?.overflow) throw new Error('Typed-text protection is incomplete. Export locally instead.');
    if (!record.imported && on && record.typed?.h?.length) {
      const key = await store.get(d, 'abxEchoKeys', id);
      if (!key) throw new Error('This recording\'s typed-text protection key is unavailable. Export it locally instead.');
      typed = { h: record.typed.h, key };
    }
    const viewerPrefs = (await viewer?.()) || {};
    const hidden = Array.isArray(viewerPrefs['exportHidden:' + id]) ? viewerPrefs['exportHidden:' + id].filter(Number.isSafeInteger) : [];
    const exclude = hidden.concat(choice.include === null ? [] : dump.tabs.map(t => Number(t.tabId)).filter(t => !choice.include.includes(t)));
    const recordingSites = Array.isArray(record.settings?.privateSites) ? record.settings.privateSites : [];
    const merged = { ...all, hideCode: record.settings?.hideCode ?? all?.hideCode, privateSites: [...new Set([...(all?.privateSites || []), ...recordingSites])] };
    const projection = renderProjection(dump, { settings: merged, exclude });
    if (!projection.dump.tabs.length && !projection.dump.steps.some(s => s.kind === 'chat')) throw new Error('Every tab of this recording is hidden or unticked. Choose a tab to render.');
    const kept = Object.fromEntries(RENDER_SETTINGS.filter(k => merged?.[k] !== undefined).map(k => [k, merged[k]]));
    const view = { privateView: !!viewerPrefs.privateView };
    const pageBlur = record.pageBlur ? { ...record.pageBlur, enabled: on, chosen: true, privateView: record.pageBlur.privateView ?? view.privateView } : null;
    projection.inventory.blur = record.imported ? 'Imported recording: shared blur rules' : pageBlur?.enabled === false ? 'Page blur is OFF' : 'Page blur is on';
    const render = { format: choice.format, speed: choice.speed, style: choice.style, imported: !!record.imported, privatePages: projection.privatePages, selected: choice.include !== null };
    const json = new Blob([JSON.stringify({ format: 'offview-render-bundle', version: 1, dump: projection.dump, settings: { ...kept, blur: { ...kept.blur, enabled: on, chosen: true } }, view, typed, pageBlur, render })]);
    if (json.size > JSON_MAX) throw new Error(tooLarge);
    const gz = await new Response(json.stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    if (gz.byteLength > BUNDLE_MAX) throw new Error(tooLarge);
    return { bytes: new Uint8Array(gz), revision, durationMs: Math.max(0, session.endedAt - session.startedAt), tabs: projection.dump.tabs.length,
      inventory: projection.inventory, typed, render };
  }

  async function review(id, options) {
    const { origin } = await native('status', {});
    if (!origin) throw new Error('Pair Offview Cloud in Settings first.');
    const b = await bundle(id, options);
    const confirm = await sha(JSON.stringify([id, b.revision, options.mode, options.fps, origin, b.bytes.length, await sha(b.bytes)]));
    return { origin, bundle: b, confirm, review: RENDER_ORIGINAL_NOTICE + ' ' + inventoryText(b.inventory, b.typed, b.render, origin) };
  }

  return {
    async prepare(id, options) {
      const o = checkOptions(options);
      const { origin, bundle: b, confirm, review: text } = await review(id, o);
      return { origin, bytes: b.bytes.length, durationMs: b.durationMs, tabs: b.tabs, mode: o.mode, fps: o.fps, format: o.format, speed: o.speed, confirm, review: text };
    },
    // approve: the owner's own decision on exactly this review (agent requests); nothing is sent before it says yes.
    // allowed: checked before each part, so revoking Agent control mid-upload stops it.
    async submit(id, options, confirm, { signal, progress, approve, allowed } = {}) {
      const o = checkOptions(options);
      const { origin, bundle: b, confirm: current, review: text } = await review(id, o);
      if (confirm !== current) throw new Error('The recording, options or destination changed. Review the upload again.');
      const bytes = b.bytes.length;
      if (approve && await approve({ id, origin, bytes, mode: o.mode, fps: o.fps, format: o.format, speed: o.speed, durationMs: b.durationMs, review: text, confirm }) !== true) {
        throw Object.assign(new Error('The owner did not approve this cloud upload. Nothing was uploaded.'), { code: 'forbidden' });
      }
      if (signal?.aborted || allowed && await allowed() !== true) throw new Error('Upload cancelled.');
      const { id: render, partSize } = await native('renderBegin', { origin, bytes, options: { mode: o.mode, fps: o.fps }, confirmOriginal: true });
      const parts = [];
      try {
        for (let offset = 0; offset < bytes; offset += partSize) {
          if (signal?.aborted || allowed && await allowed() !== true) throw new Error('Upload cancelled.');
          progress?.(offset / bytes);
          parts.push(await native('renderPart', { origin, id: render, number: parts.length + 1, data: base64(b.bytes.subarray(offset, offset + partSize)) }));
        }
        if (signal?.aborted || allowed && await allowed() !== true) throw new Error('Upload cancelled.');
        await native('renderFinish', { origin, id: render, parts, bytes });
      } catch (e) {
        await native('renderCancel', { origin, id: render, confirm: true }).catch(() => {});
        throw e;
      }
      return { id: render, bytes };
    },
    async status(id) {
      const { origin } = await native('status', {});
      return native('renderStatus', { origin, id });
    },
    async cancel(id) {
      const { origin } = await native('status', {});
      return native('renderCancel', { origin, id, confirm: true });
    },
  };
}

// Studio's messages: only the viewer page, top frame. The bundle never leaves the service worker.
export async function cloudRenderMessage(msg, sender, render, runtime = chrome.runtime) {
  const page = sender?.url?.split(/[?#]/)[0];
  if (sender?.id !== runtime.id || sender.frameId !== 0 || page !== runtime.getURL('viewer.html')) return { error: 'Only Offview can do that.' };
  try {
    const options = { mode: msg.mode, fps: msg.fps, ...(msg.format !== undefined && { format: msg.format }), ...(msg.speed !== undefined && { speed: msg.speed }),
      ...(msg.include !== undefined && { include: msg.include }), ...(msg.style !== undefined && { style: msg.style }) };
    if (msg.op === 'prepare') return await render.prepare(String(msg.id), options);
    if (msg.op === 'submit') return await render.submit(String(msg.id), options, String(msg.confirm));
    if (msg.op === 'status') return await render.status(String(msg.render));
    if (msg.op === 'cancel') return await render.cancel(String(msg.render));
    return { error: 'Unknown cloud render step.' };
  } catch (e) { return { error: String(e?.message || 'Cloud render failed.').slice(0, 300) }; }
}
