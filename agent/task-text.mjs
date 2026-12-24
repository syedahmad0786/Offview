import { createHash } from 'node:crypto';
import { CHAT_MAX } from '../extension/core/conversation.js';
import { uncovered } from '../extension/core/studio-page.js';
import { sensitivePart } from '../extension/core/code-changes.js';
import { hidePaths } from '../extension/core/aside-display.js';
import '../extension/shared/detect.js';
import { cap } from './aside-chat.mjs';
import { hideTyped } from './terminal-hide.mjs';

const MAX_TITLE = 200;
const line = (s) => typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim() : '';
export const shortLine = (s) => { const t = line(s); return t.length > MAX_TITLE ? t.slice(0, MAX_TITLE - 1).trimEnd() + '…' : t; };
const hideSecrets = (s) => s.replace(/-----BEGIN [^\r\n]*PRIVATE KEY-----[\s\S]*/g, '[secret]')
  .replace(/((?:--?[\w-]{0,40}(?:pass(?:word)?|token|secret|key|credential|auth)|-u|--user|bearer|basic)[=\s]+|(?:authorization|cookie|set-cookie|[\w-]{0,40}(?:token|password|secret|api[-_]?key))\s*[:=]\s*)[^\r\n]*/gi, '[secret]')
  .replace(/([a-z]+:\/\/)[^/\s]+@/gi, '$1[secret]@');
// A recording holds commands and their output as they were: keys, tokens and card numbers never enter it, but a name, an
// address or an amount is blur's to cover, in Studio and in exports. Long IDs stay out too: a key whose label nobody knows
// is only told by its form.
const SECRETS_ONLY = uncovered({});
SECRETS_ONLY.pageBlur.categories.ids = true;
const placeholders = (s) => globalThis.ABX.detect.placeholderText(s, SECRETS_ONLY);
export function terminalText(s) {
  if (typeof s !== 'string' || !s.trim()) return '';
  const clean = hidePaths(hideSecrets(hideTyped(s.slice(0, CHAT_MAX + 512).replace(/\x1b\[[0-9;]*[a-z]/gi, ''))));
  return cap(placeholders(clean));
}
export const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

export const callToken = (id) => typeof id === 'string' && id ? createHash('sha256').update(id).digest('hex').slice(0, 24) : null;
const MAX_SOURCE = 300;
const scrubs = (s) => placeholders(hideSecrets(s)) !== s;
const OPAQUE = /[A-Za-z0-9_-]{32,}/;
export function pageSource(v) {
  if (typeof v !== 'string' || v.length > 4096) return null;
  let u;
  try { u = new URL(v.trim()); } catch (e) { return null; }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname || scrubs(u.hostname)) return null;
  let partial = !!(u.search || u.hash || u.username || u.password || /[?#]/.test(v));
  let path = u.pathname;
  let decoded;
  try { decoded = decodeURIComponent(path); } catch (e) { decoded = null; }
  if (decoded === null || scrubs(decoded) || OPAQUE.test(decoded) || u.origin.length + path.length > MAX_SOURCE) { path = '/'; partial = true; }
  return { kind: 'page', value: u.origin + path, ...(partial ? { partial: true } : {}) };
}
export function searchSource(v) {
  const q = line(v);
  if (!q || q.length > MAX_SOURCE) return null;
  const clean = line(hidePaths(placeholders(hideSecrets(q))));
  return clean ? { kind: 'search', value: clean } : null;
}
const HOMES = /^(?:home|users|documents and settings|profiles)$/i;
export function fileSource(v) {
  if (typeof v !== 'string' || !v || v.length > 4096 || /[\u0000-\u001f\u007f]/.test(v)) return null;
  const parts = v.replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
  if (!parts.length || parts.some(sensitivePart)) return null;
  const base = parts.at(-1), folder = parts.at(-2), above = parts.at(-3);
  if (/:/.test(base) || base === '~' || (folder && HOMES.test(folder))) return null;
  const keep = folder && !/:/.test(folder) && folder !== '~' && !(above && HOMES.test(above)) && !(parts.length === 2 && /^[/\\]/.test(v) && folder === 'root');
  const value = keep ? folder + '/' + base : base;
  if (value.length > MAX_SOURCE || line(value) !== value || scrubs(value) || hidePaths(value) !== value) return null;
  return { kind: 'file', value };
}
