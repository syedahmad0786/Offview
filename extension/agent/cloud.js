import { AgentError, fail, ok } from './protocol.js';

const RENDER_OPS = ['status', 'renderBegin', 'renderPart', 'renderFinish', 'renderStatus', 'renderCancel'];

export async function cloudMessage({ op, args }, sender, bridge, runtime = chrome.runtime) {
  const page = sender?.url?.split(/[?#]/)[0];
  const allowed = page === runtime.getURL('settings.html') ? ['status', 'refresh', 'pair', 'disconnect', 'library'] :
    [runtime.getURL('viewer.html'), runtime.getURL('export.html')].includes(page) ? ['status', 'begin', 'part', 'finish'] : [];
  if (sender?.id !== runtime.id || sender.frameId !== 0 || !allowed.includes(op)) return { error: 'Only Offview can do that.' };
  if (!bridge.connected()) return { error: 'Connect the local bridge in Agent control first.' };
  try {
    const { result, error } = await bridge.asideRequest({ type: 'cloud', op, args }, op === 'status' ? 4000 : 190000);
    return error ? { error } : result;
  } catch { return { error: 'Cloud bridge unavailable. Check Agent control and the installed bridge version.' }; }
}

// Service worker only: the cloud render module's native calls. Pages never reach these ops (see cloudMessage).
export async function cloudCall(op, args, bridge) {
  if (!RENDER_OPS.includes(op)) throw new Error('Only Offview can do that.');
  if (!bridge.connected()) throw new Error('Connect the local bridge in Agent control first.');
  let reply;
  try { reply = await bridge.asideRequest({ type: 'cloud', op, args }, 190000); } catch {
    throw new Error('Cloud bridge unavailable. Check Agent control and the installed bridge version.');
  }
  if (reply?.error) throw new Error(String(reply.error));
  return reply?.result;
}

const plain = v => typeof v === 'boolean' || Number.isFinite(v) || typeof v === 'string' && v.length <= 2000;
let submitting = false;

// "offview cloud render" over the native bridge: the first call reviews (prepare), the second, with that review's
// confirm, asks the owner in Offview (approve: a trusted click on exactly that review) and only then uploads the
// original via cloud-render.js. The caller's confirm proves which review it means, never the owner's consent.
// Only short plain fields of the review go back to the caller.
export async function cloudRenderRequest(req, { settings, cloudRender, authorize, approve, signal, log }) {
  const id = typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null;
  const args = req.args && typeof req.args === 'object' && !Array.isArray(req.args) ? req.args : {};
  const step = args.confirm === undefined ? 'prepare' : 'submit';
  try {
    if (!(await settings()).enabled) return fail(id, 'disabled', 'Agent control is off in Offview', 'The person can turn it on in Offview Settings > Agent control.');
    if (!cloudRender) return fail(id, 'unavailable', 'Cloud rendering is not available in this build.');
    if (!['cli', 'mcp'].includes(req.client) || Object.keys(args).some(k => !['id', 'mode', 'fps', 'confirm', 'sessionKey'].includes(k)) ||
        typeof args.id !== 'string' || !/^s\d{1,16}$/.test(args.id) || !['walkthrough', 'full'].includes(args.mode) || ![15, 30].includes(args.fps) ||
        step === 'submit' && (typeof args.confirm !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(args.confirm))) {
      return fail(id, 'bad_request', 'Use offview cloud render with an exact recording ID, mode walkthrough or full, and fps 15 or 30.');
    }
    const options = { mode: args.mode, fps: args.fps };
    if (!authorize || step === 'submit' && !approve) throw new Error('Cloud rendering is not available in this build.');
    await authorize(req);
    if (step === 'prepare') {
      const r = await cloudRender.prepare(args.id, options);
      if (typeof r?.origin !== 'string' || !Number.isSafeInteger(r.bytes) || r.bytes <= 0 || typeof r.confirm !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(r.confirm)) {
        throw new Error('Offview could not review this recording for upload.');
      }
      log?.('cloud.render', { step, ok: true });
      return ok(id, Object.fromEntries(Object.entries(r).filter(([k, v]) => /^[A-Za-z]{1,40}$/.test(k) && plain(v))));
    }
    if (submitting) return fail(id, 'conflict', 'Another cloud upload is in progress.');
    submitting = true;
    try {
      const allowed = async () => { const c = await settings(); return c.enabled === true && c.allowExport !== false; };
      const r = await cloudRender.submit(args.id, options, args.confirm, { signal, allowed, approve: detail => approve(detail, signal) });
      if (typeof r?.id !== 'string' || !/^[0-9a-f-]{36}$/.test(r.id) || !Number.isSafeInteger(r.bytes)) throw new Error('Could not verify the cloud upload.');
      log?.('cloud.render', { step, ok: true });
      return ok(id, { id: r.id, bytes: r.bytes });
    } finally { submitting = false; }
  } catch (e) {
    log?.('cloud.render', { step, ok: false });
    if (e instanceof AgentError) return fail(id, e.code, e.message, e.hint);
    if (e?.code === 'forbidden') return fail(id, 'forbidden', e.message);
    return fail(id, signal?.aborted ? 'cancelled' : 'bad_request', String(e?.message || 'Cloud render failed.').slice(0, 300));
  }
}
