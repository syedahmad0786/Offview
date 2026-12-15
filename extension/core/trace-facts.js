export function pageSource(value, partial = false) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    return { kind: 'page', value: url.origin + url.pathname, ...(partial || /[?#]/.test(value) ? { partial: true } : {}) };
  } catch { return null; }
}

const modelName = /^(?:[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._:-]*$/i;
const privateName = /\.\.|[a-z0-9]{24}|[a-f0-9]{16}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|^(?:home|users|root|tmp|var|etc)\/|(?:^|\/)(?:msg|req|resp|call|thread|session|toolu|sk)[_-]/i;
export const safeModel = (model, ids) => typeof model === 'string' && model.length <= 100 && modelName.test(model) && !privateName.test(model) && !ids?.has(model);

export function traceUsage(value, clean = text => text) {
  if (!value || typeof value !== 'object') return;
  const usage = {};
  const model = value.model;
  if (safeModel(model) && clean(model) === model) usage.model = model;
  if (Number.isSafeInteger(value.tokens) && value.tokens >= 0 && value.tokens <= 1e12) usage.tokens = value.tokens;
  for (const key of ['elapsedMs', 'responseMs']) {
    if (Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 604800000) usage[key] = value[key];
  }
  for (const key of ['costUSD', 'sessionCostUSD']) {
    if (Number.isFinite(value[key]) && value[key] >= 0 && value[key] <= 1e9) usage[key] = value[key];
  }
  if (usage.sessionCostUSD != null && Number.isSafeInteger(value.sessionTokens) && value.sessionTokens >= 0) usage.sessionTokens = value.sessionTokens;
  if (!Object.keys(usage).length && value.shared !== true) return;
  if (value.shared === true) usage.shared = true;
  if (value.boundary === 'start' || value.boundary === 'stop') usage.boundary = value.boundary;
  return usage;
}

export function traceFacts(data, clean = text => text) {
  if (!data || typeof data !== 'object') return;
  const tool = typeof data.tool === 'string' && /^[a-z0-9_.:-]{1,64}$/i.test(data.tool) && clean(data.tool);
  const skill = typeof data.skill === 'string' && data.skill.length <= 200 && clean(data.skill.trim());
  const call = typeof data.call === 'string' && /^[a-f0-9]{24}$/.test(data.call) && data.call;
  if (data.outcome === 'error' || data.outcome === 'refused') return { outcome: data.outcome, ...(call && { call }) };
  const usage = traceUsage(data.usage, clean);
  if (!tool && !skill && !usage) return call ? { call, ...(data.succeeded === true && { succeeded: true }) } : undefined;
  const sources = [];
  if (tool && Array.isArray(data.sources)) for (const s of data.sources.slice(0, 16)) {
    if (typeof s?.value !== 'string' || /[\u0000-\u001f]/.test(s.value)) continue;
    const value = s.value.trim();
    if (!value) continue;
    if (s.kind === 'page') {
      const page = pageSource(value);
      if (!page) continue;
      const safe = clean(page.value, 'page');
      if (safe) sources.push({ ...page, value: safe, ...(s.partial === true || safe !== page.value ? { partial: true } : {}) });
    } else if (s.kind === 'file' && value.length <= 512 && !/[\\:]/.test(value) &&
        value.split('/').length <= 2 && value.split('/').every(p => p && p !== '.' && p !== '..' && p !== '~')) {
      sources.push({ kind: 'file', value: clean(value) });
    } else if (s.kind === 'search' && value.length <= 1000) sources.push({ kind: 'search', value: clean(value) });
  }
  return { ...(tool && { tool }), ...(skill && { skill }), ...(call && { call }), ...(sources.length && { sources }), ...(usage && { usage }) };
}
