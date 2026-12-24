// Edit list (pure). An edit is one JSON document on the recording clock that says what a render shows (AGENT-MEDIA.md,
// "Edit list"). normalizeEdit checks it strictly (types, unknown keys, limits, size) and returns a canonical copy with
// defaults left out, or null with errors that each start with a JSON path. compileEdit resolves an edit against a
// `timeline` result into ordered cards and clips with exact output frames; sourceTime/outputTime map between the
// clocks and sidecar writes the offview-video JSON. No DOM, no chrome: same input, same output, all times whole ms.
import { fmtTime } from './format.js';
import { EDIT_MARKER } from './legacy.js';
import { asideTranscript, asideTurns, hasAside, studioOnly } from './conversation.js';
import { hasRecordedTask, recordedOrder } from './recorded-order.js';

export const EDIT_LIMITS = Object.freeze({
  maxBytes: 65536, maxSegments: 200, maxCaptions: 200, maxZooms: 50, maxBlurs: 50, maxCuts: 200, maxText: 200,
  maxCardText: 400, minSpeed: 0.25, maxSpeed: 20, maxZoom: 4, minCardMs: 500, maxCardMs: 8000, maxOutputMs: 30 * 60 * 1000,
});
const L = EDIT_LIMITS;
const MAX_ERRORS = 50;
const QUIET = new Set(['focus', 'open', 'close', 'frozen', 'resumed', 'discarded', 'restored', 'excluded', 'gap', 'scope', 'screen', 'screen-end', 'back', 'note', 'mark']);
const TOP = ['offviewEdit', 'title', 'lanes', 'segments', 'cut', 'idle', 'speed', 'captions', 'cards', 'zoom', 'camera', 'conversation', 'blur', 'fps'];

const freeze = (v) => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } return v; };
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const has = (o, k) => o[k] !== undefined;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
// Text that has to fit n characters, for a card or a caption a person reads: never cut inside a word. It ends at the
// last whole sentence that fits when that keeps at least half of the room, else after the last whole word with "…".
// Only a single word longer than the room is cut inside (there is no other place).
export function shorten(text, n) {
  const s = String(text ?? '').trim();
  if (s.length <= n) return s;
  let end = -1;
  for (const m of s.slice(0, n + 1).matchAll(/[.!?]["')\]]*(?=\s)/g)) if (m.index + m[0].length <= n) end = m.index + m[0].length;
  if (end >= n / 2) return s.slice(0, end);
  const head = s.slice(0, n - 1), space = /\s/.test(s[n - 1]) ? head.length : head.search(/\s\S*$/);
  if (space > 0) return head.slice(0, space).replace(/[\s,;:(\[\-–—]+$/, '') + '…';
  const c = s.charCodeAt(n - 2);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 2 : n - 1) + '…';
}
const clip = shorten;
const PANEL_CHARS = 1000; // more than the conversation panel can draw of one message
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0);
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const byFrom = (a, b) => (a.from ?? -1) - (b.from ?? -1);

const rectSchema = { type: 'array', prefixItems: [{ type: 'number' }, { type: 'number' }, { type: 'number' }, { type: 'number' }], minItems: 4, maxItems: 4,
  description: `[x, y, width, height] as fractions (0 to 1) of the frame exactly as \`frame\` returns it without an edit. width and height at least 0.02; x + width and y + height at most 1.` };
const ms = (description) => ({ type: 'integer', minimum: 0, description });
const laneRef = { type: 'integer', minimum: 1, description: 'A lane number as `timeline` lists it (from 1).' };
const speedSchema = { type: 'number', minimum: L.minSpeed, maximum: L.maxSpeed };
const textSchema = (max, description) => ({ type: 'string', minLength: 1, maxLength: max, description });

export const EDIT_SCHEMA = freeze({
  title: 'Offview edit list (JSON Schema draft 2020-12)',
  description: `What a render shows, as one document. Every time is whole milliseconds on the recording clock (t: 0 is the start of the recording), so cuts and reorders never move captions, zooms or blur boxes. Send the whole document each time. At most ${L.maxBytes} bytes. Unknown fields are rejected.`,
  type: 'object', additionalProperties: false, required: ['offviewEdit'],
  properties: {
    offviewEdit: { const: 1, description: 'Format version. Always 1.' },
    title: { description: `A title card before everything else. A string is the title text.`, oneOf: [
      textSchema(L.maxText, 'Title text.'),
      { type: 'object', additionalProperties: false, required: ['text'], properties: {
        text: textSchema(L.maxText, 'Title text.'),
        subtitle: { type: 'string', maxLength: L.maxText, description: 'A smaller line under the title.' },
        ms: { type: 'integer', minimum: L.minCardMs, maximum: L.maxCardMs, default: 2500, description: 'How long the card shows.' } } }] },
    lanes: { description: 'Which lanes (tabs) may appear: keep or drop, not both. Dropped lanes never appear, whatever the segments say. Screen and app lanes never appear.', oneOf: [
      { type: 'object', additionalProperties: false, required: ['keep'], properties: { keep: { type: 'array', minItems: 1, uniqueItems: true, items: laneRef } } },
      { type: 'object', additionalProperties: false, required: ['drop'], properties: { drop: { type: 'array', minItems: 1, uniqueItems: true, items: laneRef } } }] },
    segments: { type: 'array', minItems: 1, maxItems: L.maxSegments,
      description: 'The output, in order. Without segments the output is the whole recording. A clip without a lane follows the lane the director shows, among kept lanes.',
      items: { oneOf: [
        { type: 'object', additionalProperties: false, required: ['from', 'to'], description: 'A clip by time range; to must be greater than from. Clamped to the recording.', properties: {
          from: ms('Start on the recording clock.'), to: ms('End on the recording clock (exclusive).'), lane: { ...laneRef, description: 'Show this kept lane for the whole clip.' }, speed: { ...speedSchema, description: 'Playback speed of this clip. Default: the edit speed, else 1.' } } },
        { type: 'object', additionalProperties: false, required: ['scene'], description: 'A clip by scene number from `timeline`; it takes the scene range and lane.', properties: {
          scene: { type: 'integer', minimum: 1 }, lane: { ...laneRef, description: 'Show this kept lane instead of the scene lane.' }, speed: { ...speedSchema, description: 'Playback speed of this clip.' } } },
        { type: 'object', additionalProperties: false, required: ['card'], description: 'A chapter card.', properties: {
          card: { type: 'object', additionalProperties: false, required: ['title'], properties: {
            title: textSchema(L.maxText, 'Card title.'), text: { type: 'string', maxLength: L.maxCardText, description: 'Card body.' },
            asideAt: ms('Show the recorded task at this time.'),
            ms: { type: 'integer', minimum: L.minCardMs, maximum: L.maxCardMs, default: 2000, description: 'How long the card shows.' } } } } }] } },
    cut: { type: 'array', maxItems: L.maxCuts, description: 'Ranges removed from every clip.', items: { type: 'object', additionalProperties: false, required: ['from', 'to'], properties: { from: ms('Start of the removed range.'), to: ms('End of the removed range (exclusive); greater than from.') } } },
    idle: { type: 'object', additionalProperties: false, description: 'Stretches with no step (clicks, typing, navigation) for longer than `after` ms are played at `speed` or removed with "skip": true. Give speed or skip, not both.', properties: {
      after: { type: 'integer', minimum: 500, maximum: 600000, default: 2500 }, speed: { ...speedSchema, exclusiveMinimum: 1, description: 'Speed for idle stretches; greater than 1.' }, skip: { const: true } } },
    speed: { ...speedSchema, default: 1, description: 'Speed for clips that do not set their own.' },
    captions: { type: 'object', additionalProperties: false, description: `Captions at recording times; at most ${L.maxCaptions} in total.`, properties: {
      notes: { type: 'boolean', description: "Show the agent's notes as captions." }, steps: { type: 'boolean', description: 'Show each step (click, typing, navigation) as a caption.' },
      items: { type: 'array', maxItems: L.maxCaptions, items: { type: 'object', additionalProperties: false, required: ['at', 'text'], properties: {
        at: ms('When the caption appears, on the recording clock.'), lane: { ...laneRef, description: 'Only on clips of this lane. Default: every clip that shows this time.' }, ms: { type: 'integer', minimum: 500, maximum: 15000, default: 2500, description: 'How long it shows on the output.' }, text: textSchema(L.maxText, 'Caption text.') } } } } },
    cards: { type: 'object', additionalProperties: false, properties: { notes: { type: 'boolean', description: 'Turn each titled note into a chapter card at its time.' },
      task: { type: 'boolean', description: 'Follow the recorded task and page actions in time order with waits shortened, instead of manual segments or note cards.' } } },
    zoom: { type: 'array', maxItems: L.maxZooms, description: `While the recording time is inside from..to, the page area shows rect enlarged (up to ${L.maxZoom}×).`, items: { type: 'object', additionalProperties: false, required: ['from', 'to', 'rect'], properties: {
      from: ms('Start.'), to: ms('End (exclusive); greater than from.'), rect: rectSchema, lane: { ...laneRef, description: 'Only on this lane. Default: every lane.' } } } },
    camera: { enum: ['auto', 'off'], default: 'off', description: 'auto: the camera zooms toward each click and typed field and back out when the lane goes quiet, as in Studio. A zoom rectangle wins while it is active.' },
    conversation: { enum: ['panel', 'off'], default: 'off', description: 'panel: the conversation between the person and the agent is drawn in a panel beside every page clip (the request in force on top, the latest messages under it), and the page takes the room that is left. Nothing is drawn when the recording has no conversation.' },
    blur: { type: 'array', maxItems: L.maxBlurs, description: "Opaque boxes, applied before zoom. An edit can add cover, never remove Offview's own.", items: { type: 'object', additionalProperties: false, required: ['rect'], properties: {
      rect: rectSchema, from: ms('Start; give from and to, or neither for always.'), to: ms('End (exclusive).'), lane: { ...laneRef, description: 'Only on this lane. Default: every lane.' } } } },
    fps: { enum: [15, 30], default: 15, description: 'Output frames per second.' },
  },
});

export const EDIT_EXAMPLE = freeze({ offviewEdit: 1,
  title: { text: 'Reconcile March invoices', subtitle: 'Recorded by an agent', ms: 2500 },
  lanes: { drop: [3] },
  segments: [
    { from: 0, to: 18400, lane: 1 },
    { card: { title: 'Step 2: match the contacts', ms: 2000 } },
    { scene: 4, speed: 2 },
  ],
  cut: [{ from: 9000, to: 12000 }],
  idle: { after: 2500, speed: 8 },
  captions: { notes: true, items: [{ at: 1500, ms: 2500, text: 'Open a new message' }] },
  zoom: [{ from: 3000, to: 6000, rect: [0.1, 0.25, 0.5, 0.5] }],
  blur: [{ rect: [0.6, 0.2, 0.3, 0.1], lane: 1 }],
  fps: 15 });

export const defaultEdit = () => ({ offviewEdit: 1 });

function checker(errors) {
  const fail = (path, msg) => { errors.push(`${path} ${msg}`); };
  const need = (v, path) => (v === undefined ? (fail(path, 'is required'), false) : true);
  const c = {
    fail,
    keys(o, path, allowed) { for (const k of Object.keys(o)) if (o[k] !== undefined && !allowed.includes(k)) fail(path ? `${path}.${k}` : k, 'is not a known field'); },
    obj(v, path, what = 'an object') { if (need(v, path) && !isObj(v)) fail(path, `must be ${what}`); return isObj(v); },
    int(v, path, min, max = Number.MAX_SAFE_INTEGER) {
      if (!need(v, path)) return;
      if (!Number.isSafeInteger(v)) return fail(path, 'must be an integer');
      if (v < min) return fail(path, `must be at least ${min}`);
      if (v > max) return fail(path, `must be at most ${max}`);
      return v === 0 ? 0 : v;
    },
    num(v, path, min, max) {
      if (!need(v, path)) return;
      if (typeof v !== 'number' || !Number.isFinite(v)) return fail(path, 'must be a number');
      if (v < min) return fail(path, `must be at least ${min}`);
      if (v > max) return fail(path, `must be at most ${max}`);
      return v === 0 ? 0 : v;
    },
    text(v, path, min, max) {
      if (!need(v, path)) return;
      if (typeof v !== 'string') return fail(path, 'must be a string');
      const s = v.trim();
      if (s.length < min) return fail(path, 'must not be empty');
      if (s.length > max) return fail(path, `must be at most ${max} characters`);
      return s;
    },
    bool(v, path) { if (typeof v !== 'boolean') return fail(path, 'must be true or false'); return v; },
    arr(v, path, min, max) {
      if (!need(v, path)) return;
      if (!Array.isArray(v)) return fail(path, 'must be an array');
      if (v.length < min) return fail(path, 'must not be empty');
      if (v.length > max) return fail(path, `must have at most ${max} items`);
      return v;
    },
    range(o, path) {
      const from = c.int(o.from, `${path}.from`, 0), to = c.int(o.to, `${path}.to`, 0);
      if (from !== undefined && to !== undefined && to <= from) return fail(`${path}.to`, 'must be greater than from');
      return from === undefined || to === undefined ? undefined : { from, to };
    },
    rect(v, path) {
      if (!need(v, path)) return;
      if (!Array.isArray(v) || v.length !== 4) return fail(path, 'must be [x, y, width, height]');
      if (v.some((n, i) => (typeof n !== 'number' || !Number.isFinite(n)) && (fail(`${path}[${i}]`, 'must be a number'), true))) return;
      const [x, y, w, h] = v;
      const bad = [[x < 0, 0, 'must be at least 0'], [y < 0, 1, 'must be at least 0'], [w < 0.02, 2, 'must be at least 0.02'], [h < 0.02, 3, 'must be at least 0.02']]
        .filter(([b]) => b).map(([, i, m]) => fail(`${path}[${i}]`, m));
      if (x + w > 1 + 1e-9) bad.push(fail(path, 'must fit the frame: x + width must be at most 1'));
      if (y + h > 1 + 1e-9) bad.push(fail(path, 'must fit the frame: y + height must be at most 1'));
      return bad.length ? undefined : v.map((n) => (n === 0 ? 0 : n));
    },
  };
  return c;
}

function normTitle(v, c) {
  if (typeof v === 'string') { const text = c.text(v, 'title', 1, L.maxText); return text === undefined ? undefined : { text }; }
  if (!c.obj(v, 'title', 'a string or an object')) return;
  c.keys(v, 'title', ['text', 'subtitle', 'ms']);
  const out = { text: c.text(v.text, 'title.text', 1, L.maxText) };
  const subtitle = has(v, 'subtitle') ? c.text(v.subtitle, 'title.subtitle', 0, L.maxText) : '';
  if (subtitle) out.subtitle = subtitle;
  const time = has(v, 'ms') ? c.int(v.ms, 'title.ms', L.minCardMs, L.maxCardMs) : 2500;
  if (time !== 2500 && time !== undefined) out.ms = time;
  return out;
}

function normLanes(v, c) {
  if (!c.obj(v, 'lanes')) return;
  c.keys(v, 'lanes', ['keep', 'drop']);
  if (has(v, 'keep') && has(v, 'drop')) return c.fail('lanes', 'must have keep or drop, not both');
  if (!has(v, 'keep') && !has(v, 'drop')) return c.fail('lanes', 'needs keep or drop');
  const key = has(v, 'keep') ? 'keep' : 'drop';
  const list = c.arr(v[key], `lanes.${key}`, 1, Infinity);
  if (!list) return;
  const seen = new Set();
  list.forEach((n, i) => {
    const lane = c.int(n, `lanes.${key}[${i}]`, 1);
    if (lane === undefined) return;
    if (seen.has(lane)) c.fail(`lanes.${key}[${i}]`, `repeats lane ${lane}`);
    seen.add(lane);
  });
  return { [key]: [...seen].sort((a, b) => a - b) };
}

function normSegment(s, p, c) {
  if (!c.obj(s, p)) return;
  const kinds = [has(s, 'from') || has(s, 'to'), has(s, 'scene'), has(s, 'card')].filter(Boolean).length;
  if (kinds !== 1) return c.fail(p, 'must be exactly one of a clip { from, to }, a clip { scene } or { card }');
  if (has(s, 'card')) {
    c.keys(s, p, ['card']);
    if (!c.obj(s.card, `${p}.card`)) return;
    c.keys(s.card, `${p}.card`, ['title', 'text', 'ms', 'asideAt']);
    const card = { title: c.text(s.card.title, `${p}.card.title`, 1, L.maxText) };
    if (has(s.card, 'asideAt')) card.asideAt = c.int(s.card.asideAt, `${p}.card.asideAt`, 0);
    const text = has(s.card, 'text') ? c.text(s.card.text, `${p}.card.text`, 0, L.maxCardText) : '';
    if (text) card.text = text;
    const time = has(s.card, 'ms') ? c.int(s.card.ms, `${p}.card.ms`, L.minCardMs, L.maxCardMs) : 2000;
    if (time !== 2000 && time !== undefined) card.ms = time;
    return { card };
  }
  const scene = has(s, 'scene');
  c.keys(s, p, scene ? ['scene', 'lane', 'speed'] : ['from', 'to', 'lane', 'speed']);
  const out = scene ? { scene: c.int(s.scene, `${p}.scene`, 1) } : { ...c.range(s, p) };
  if (has(s, 'lane')) out.lane = c.int(s.lane, `${p}.lane`, 1);
  if (has(s, 'speed')) out.speed = c.num(s.speed, `${p}.speed`, L.minSpeed, L.maxSpeed);
  return out;
}

function normIdle(v, c) {
  if (!c.obj(v, 'idle')) return;
  c.keys(v, 'idle', ['after', 'speed', 'skip']);
  if (has(v, 'speed') && has(v, 'skip')) return c.fail('idle', 'must have speed or skip, not both');
  if (!has(v, 'speed') && !has(v, 'skip')) return c.fail('idle', 'needs speed or "skip": true');
  const out = {};
  const after = has(v, 'after') ? c.int(v.after, 'idle.after', 500, 600000) : 2500;
  if (after !== 2500 && after !== undefined) out.after = after;
  if (has(v, 'skip')) {
    if (v.skip !== true) c.fail('idle.skip', 'must be true');
    out.skip = true;
  } else {
    const speed = c.num(v.speed, 'idle.speed', L.minSpeed, L.maxSpeed);
    if (speed !== undefined && speed <= 1) c.fail('idle.speed', 'must be greater than 1');
    out.speed = speed;
  }
  return out;
}

function normCaptions(v, c) {
  if (!c.obj(v, 'captions')) return;
  c.keys(v, 'captions', ['notes', 'steps', 'items']);
  const out = {};
  if (has(v, 'notes') && c.bool(v.notes, 'captions.notes')) out.notes = true;
  if (has(v, 'steps') && c.bool(v.steps, 'captions.steps')) out.steps = true;
  const items = has(v, 'items') ? c.arr(v.items, 'captions.items', 0, L.maxCaptions) : null;
  if (items?.length) out.items = items.map((item, i) => {
    const p = `captions.items[${i}]`;
    if (!c.obj(item, p)) return;
    c.keys(item, p, ['at', 'lane', 'ms', 'text']);
    const o = { at: c.int(item.at, `${p}.at`, 0) };
    if (has(item, 'lane')) o.lane = c.int(item.lane, `${p}.lane`, 1);
    const time = has(item, 'ms') ? c.int(item.ms, `${p}.ms`, 500, 15000) : 2500;
    if (time !== 2500 && time !== undefined) o.ms = time;
    o.text = c.text(item.text, `${p}.text`, 1, L.maxText);
    return o;
  });
  return Object.keys(out).length ? out : null;
}

function normList(v, name, max, c, one) {
  const list = c.arr(v, name, 0, max);
  return list?.length ? list.map((item, i) => (c.obj(item, `${name}[${i}]`) ? one(item, `${name}[${i}]`) : undefined)) : null;
}

const normCut = (item, p, c) => { c.keys(item, p, ['from', 'to']); return c.range(item, p); };
function normZoom(item, p, c) {
  c.keys(item, p, ['from', 'to', 'rect', 'lane']);
  const out = { ...c.range(item, p), rect: c.rect(item.rect, `${p}.rect`) };
  if (has(item, 'lane')) out.lane = c.int(item.lane, `${p}.lane`, 1);
  return out;
}
function normBlur(item, p, c) {
  c.keys(item, p, ['rect', 'from', 'to', 'lane']);
  const out = { rect: c.rect(item.rect, `${p}.rect`) };
  if (has(item, 'from') !== has(item, 'to')) c.fail(p, 'needs both from and to, or neither');
  else if (has(item, 'from')) Object.assign(out, c.range(item, p));
  if (has(item, 'lane')) out.lane = c.int(item.lane, `${p}.lane`, 1);
  return out;
}

const utf8Bytes = (s) => new TextEncoder().encode(s).length;
const capErrors = (errors) => (errors.length > MAX_ERRORS ? [...errors.slice(0, MAX_ERRORS), `edit has ${errors.length - MAX_ERRORS} more errors`] : errors);

export function currentEdit(input) {
  if (!isObj(input) || !Object.hasOwn(input, EDIT_MARKER) || Object.hasOwn(input, 'offviewEdit')) return input;
  const { [EDIT_MARKER]: version, ...rest } = input;
  return { offviewEdit: version, ...rest };
}

export function normalizeEdit(input) {
  if (!isObj(input)) return { edit: null, errors: ['edit must be an object'] };
  input = currentEdit(input);
  let bytes;
  try { bytes = utf8Bytes(JSON.stringify(input)); } catch { return { edit: null, errors: ['edit must be plain JSON data'] }; }
  if (bytes > L.maxBytes) return { edit: null, errors: [`edit is ${bytes} bytes; the limit is ${L.maxBytes}`] };
  const errors = [];
  const c = checker(errors);
  c.keys(input, '', TOP);
  if (input.offviewEdit !== 1) c.fail('offviewEdit', has(input, 'offviewEdit') ? 'must be 1' : 'is required and must be 1');
  const edit = { offviewEdit: 1 };
  const set = (k, v) => { if (v !== undefined && v !== null) edit[k] = v; };
  if (has(input, 'title')) set('title', normTitle(input.title, c));
  if (has(input, 'lanes')) set('lanes', normLanes(input.lanes, c));
  if (has(input, 'segments')) set('segments', c.arr(input.segments, 'segments', 1, L.maxSegments)?.map((s, i) => normSegment(s, `segments[${i}]`, c)));
  if (has(input, 'cut')) set('cut', normList(input.cut, 'cut', L.maxCuts, c, (o, p) => normCut(o, p, c))?.sort((a, b) => a?.from - b?.from || a?.to - b?.to));
  if (has(input, 'idle')) set('idle', normIdle(input.idle, c));
  if (has(input, 'speed')) { const speed = c.num(input.speed, 'speed', L.minSpeed, L.maxSpeed); if (speed !== 1) set('speed', speed); }
  if (has(input, 'captions')) set('captions', normCaptions(input.captions, c));
  if (has(input, 'cards') && c.obj(input.cards, 'cards')) {
    c.keys(input.cards, 'cards', ['notes', 'task']);
    if (has(input.cards, 'notes') && c.bool(input.cards.notes, 'cards.notes')) set('cards', { notes: true });
    if (has(input.cards, 'task') && c.bool(input.cards.task, 'cards.task')) {
      if (input.cards.notes || ['segments', 'lanes', 'cut', 'idle', 'title', 'conversation'].some(k => has(input, k))) c.fail('cards.task', 'supplies its own pages and chat');
      set('cards', { task: true });
    }
  }
  if (has(input, 'zoom')) set('zoom', normList(input.zoom, 'zoom', L.maxZooms, c, (o, p) => normZoom(o, p, c)));
  if (has(input, 'camera')) { if (input.camera !== 'auto' && input.camera !== 'off') c.fail('camera', 'must be "auto" or "off"'); else if (input.camera === 'auto') set('camera', 'auto'); }
  if (has(input, 'conversation')) { if (input.conversation !== 'panel' && input.conversation !== 'off') c.fail('conversation', 'must be "panel" or "off"'); else if (input.conversation === 'panel') set('conversation', 'panel'); }
  if (has(input, 'blur')) set('blur', normList(input.blur, 'blur', L.maxBlurs, c, (o, p) => normBlur(o, p, c)));
  if (has(input, 'fps')) { if (input.fps !== 15 && input.fps !== 30) c.fail('fps', 'must be 15 or 30'); else if (input.fps === 30) set('fps', 30); }
  return errors.length ? { edit: null, errors: capErrors(errors) } : { edit, errors: [] };
}

function readTimeline(t) {
  const list = (v) => (Array.isArray(v) ? v.filter(isObj) : []);
  const durationMs = Math.max(0, num(t?.durationMs));
  const within = (v) => clamp(num(v), 0, durationMs);
  return {
    durationMs,
    lanes: list(t?.lanes).map((l) => ({ lane: num(l.lane), kind: str(l.kind), viewable: l.viewable === true, site: typeof l.site === 'string' ? l.site : null,
      sites: list(l.sites).map(p => ({ t: within(p.t), site: typeof p.site === 'string' ? p.site : null })).sort((a, b) => a.t - b.t) })),
    scenes: list(t?.scenes).map((s) => ({ scene: num(s.scene), lane: num(s.lane), fromMs: within(s.fromMs), toMs: within(s.toMs) }))
      .filter((s) => s.toMs > s.fromMs).sort((a, b) => a.fromMs - b.fromMs || a.scene - b.scene),
    steps: list(t?.steps).map((s) => ({ t: num(s.t), lane: num(s.lane), kind: str(s.kind), text: typeof s.text === 'string' ? s.text : '' })).sort((a, b) => a.t - b.t),
    notes: list(t?.notes).map((n) => ({ t: num(n.t), lane: num(n.lane), title: str(n.title), text: str(n.text) })).sort((a, b) => a.t - b.t),
    chat: list(t?.conversation).map((m, i) => ({ t: within(m.t), role: m.role === 'person' ? 'person' : 'agent', intent: str(m.intent || m.kind), text: str(m.text),
      ...(t.changes?.[i] && { change: t.changes[i] }),
      ...(m.actor && { actor: m.actor }),
      ...(m.src ? { src: m.src } : {}), ...(Number.isSafeInteger(m.task) ? { task: m.task } : {}), ...(m.inferred ? { inferred: true } : {}) })).filter((m) => m.text && !studioOnly(m)).sort((a, b) => a.t - b.t),
  };
}

function subtract(pieces, cuts) {
  let out = pieces;
  for (const cut of cuts) {
    out = out.flatMap((p) => (cut.to <= p.from || cut.from >= p.to ? [p] : [
      ...(cut.from > p.from ? [{ ...p, to: cut.from }] : []),
      ...(cut.to < p.to ? [{ ...p, from: cut.to }] : []),
    ]));
  }
  return out;
}

function mergeRuns(pieces) {
  const out = [];
  for (const p of pieces) {
    const last = out[out.length - 1];
    if (last && last.src === p.src && last.to === p.from && last.lane === p.lane && last.speed === p.speed) last.to = p.to;
    else out.push({ ...p });
  }
  return out;
}

function sceneCandidates(from, to, scenes) {
  const points = [...new Set([from, to, ...scenes.flatMap((s) => [s.fromMs, s.toMs]).filter((x) => x > from && x < to)])].sort((a, b) => a - b);
  const pieces = [];
  for (let i = 0; i < points.length - 1; i++) {
    const p = { from: points[i], to: points[i + 1] };
    let scene = scenes.find((s) => s.fromMs <= p.from && p.from < s.toMs);
    if (!scene && scenes.length) {
      const gap = (s) => (s.toMs <= p.from ? p.from - s.toMs : s.fromMs >= p.to ? s.fromMs - p.to : 0);
      scene = scenes.reduce((best, s) => (gap(s) < gap(best) ? s : best));
    }
    pieces.push({ ...p, candidate: scene ? scene.lane : null });
  }
  return pieces;
}

function resolveLanes(pieces, kept) {
  const ok = (n) => n != null && kept.includes(n);
  const dropped = new Set();
  const lanes = [];
  pieces.forEach((p, i) => {
    if (ok(p.candidate)) return lanes.push(p.candidate);
    if (p.candidate != null) dropped.add(p.candidate);
    lanes.push(i > 0 ? lanes[i - 1] : (pieces.slice(i + 1).find((q) => ok(q.candidate))?.candidate ?? kept[0]));
  });
  return { lanes, dropped: [...dropped].sort((a, b) => a - b) };
}

function activeWindows(steps) {
  const out = [];
  for (const s of steps) {
    if (QUIET.has(s.kind)) continue;
    const [a, b] = [s.t - 700, s.t + 1500];
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function idleStretches(from, to, windows, after) {
  const out = [];
  let cur = from;
  for (const [a, b] of windows) {
    if (b <= cur) continue;
    if (a >= to) break;
    if (a > cur && a - cur > after) out.push([cur, a]);
    cur = Math.max(cur, b);
    if (cur >= to) break;
  }
  if (cur < to && to - cur > after) out.push([cur, to]);
  return out;
}

function applyIdle(pieces, stretches, idle) {
  const out = [];
  for (const p of pieces) {
    let cur = p.from;
    for (const [a, b] of stretches) {
      if (b <= cur || a >= p.to) continue;
      if (a > cur) out.push({ ...p, from: cur, to: a });
      const end = Math.min(b, p.to);
      if (!idle.skip) out.push({ ...p, from: Math.max(a, cur), to: end, speed: Math.max(p.speed, idle.speed) });
      cur = end;
    }
    if (cur < p.to) out.push({ ...p, from: cur });
  }
  return out;
}

const noteMs = (length) => clamp(2500 + 25 * length, 2500, 6000);
const laneList = (lanes) => (lanes.length === 1 ? `lane ${lanes[0]}` : `lanes ${lanes.join(', ')}`);

export function compileEdit(input, timeline, { maxOutputMs = EDIT_LIMITS.maxOutputMs, ending } = {}) {
  const normalized = normalizeEdit(input);
  const edit = normalized.edit;
  const errors = [...normalized.errors];
  const warnings = [];
  const fps = edit?.fps ?? 15;
  const result = (extra = {}) => ({ ok: errors.length === 0, errors, warnings, fps, items: [], lanes: [], captions: [], zoom: [], blur: [], camera: edit?.camera === 'auto' ? 'auto' : 'off', chat: [], frames: 0, durationMs: 0, summary: null, ...extra });
  if (!edit) return result();
  const tl = readTimeline(timeline);
  const recorded = edit.cards?.task;
  const transcript = recorded && timeline.chatInVideo !== false ? asideTranscript(tl.chat) : [];
  if (recorded) {
    edit.segments = recordedOrder(timeline, transcript);
    if (edit.segments.note) warnings.push(edit.segments.note);
  }
  const taskCards = recorded && hasRecordedTask(transcript) && edit.segments.some(s => s.card);
  const dur = tl.durationMs;
  const exists = new Set(tl.lanes.map((l) => l.lane));
  const viewable = tl.lanes.filter((l) => l.viewable).map((l) => l.lane);

  const which = edit.lanes?.keep ? 'keep' : 'drop';
  (edit.lanes?.[which] || []).forEach((n, i) => {
    if (!exists.has(n)) errors.push(`lanes.${which}[${i}] names lane ${n}, which this recording does not have`);
    else if (which === 'keep' && !viewable.includes(n)) warnings.push(`lanes.keep[${i}] names lane ${n}, a screen or app lane, which is never shown`);
  });
  const kept = viewable.filter((n) => (edit.lanes?.keep ? edit.lanes.keep.includes(n) : !(edit.lanes?.drop || []).includes(n)));
  if (!kept.length && !taskCards) errors.push(edit.lanes ? 'lanes leaves no lane that can be shown' : 'edit: this recording has no lane that can be shown');
  const laneRef = (n, path) => {
    if (!exists.has(n)) return errors.push(`${path} names lane ${n}, which this recording does not have`);
    if (!kept.includes(n)) errors.push(`${path} names lane ${n}, which is dropped or cannot be shown`);
  };
  (edit.captions?.items || []).forEach((c, i) => { if (c.lane !== undefined && !exists.has(c.lane)) errors.push(`captions.items[${i}].lane names lane ${c.lane}, which this recording does not have`); });
  for (const key of ['zoom', 'blur']) (edit[key] || []).forEach((z, i) => { if (z.lane !== undefined && !exists.has(z.lane)) errors.push(`${key}[${i}].lane names lane ${z.lane}, which this recording does not have`); });

  const sceneOf = new Map(tl.scenes.map((s) => [s.scene, s]));
  const speed = edit.speed ?? 1;
  const seq = [];
  if (!edit.segments && dur === 0) errors.push('edit: the recording has no length');
  (edit.segments || [{ from: 0, to: dur }]).forEach((s, i) => {
    const path = edit.segments ? `segments[${i}]` : 'edit';
    if (s.card) return seq.push({ seg: i, card: { ...s.card, role: 'chapter', ms: s.card.ms ?? 2000 } });
    let from, to, hint = null;
    if (s.scene !== undefined) {
      const scene = sceneOf.get(s.scene);
      if (!scene) return errors.push(`${path}.scene names scene ${s.scene}, which this recording does not have`);
      [from, to, hint] = [scene.fromMs, scene.toMs, scene.lane];
    } else {
      [from, to] = [clamp(s.from, 0, dur), clamp(s.to, 0, dur)];
      if (to <= from) return errors.push(`${path} is outside the recording, which is ${dur} ms long`);
    }
    if (s.lane !== undefined) laneRef(s.lane, `${path}.lane`);
    seq.push({ seg: i, clip: { from, to, speed: s.speed ?? speed, lane: s.lane ?? null, hint, path } });
  });
  if (errors.length) return result();

  const windows = edit.idle ? activeWindows(tl.steps) : [];
  let src = 0;
  for (const entry of seq) {
    if (!entry.clip) continue;
    const { from, to, speed: v, lane, hint, path } = entry.clip;
    const parts = subtract([{ from, to }], edit.cut || []);
    if (!parts.length && edit.segments) warnings.push(`${path} is removed entirely by cut`);
    const dropped = new Set();
    entry.pieces = parts.flatMap((part) => {
      const id = src++;
      let pieces;
      if (lane !== null) pieces = [{ ...part, lane }];
      else {
        const cands = hint !== null ? [{ ...part, candidate: hint }] : sceneCandidates(part.from, part.to, tl.scenes);
        const res = resolveLanes(cands, kept);
        res.dropped.forEach((n) => dropped.add(n));
        pieces = cands.map((p, i) => ({ from: p.from, to: p.to, lane: res.lanes[i] }));
      }
      pieces = mergeRuns(pieces.map((p) => ({ src: id, from: p.from, to: p.to, speed: v, lane: p.lane })));
      if (edit.idle) pieces = mergeRuns(applyIdle(pieces, idleStretches(part.from, part.to, windows, edit.idle.after ?? 2500), edit.idle));
      return pieces;
    });
    if (dropped.size) warnings.push(`${path} passes through ${laneList([...dropped].sort((a, b) => a - b))}, which ${dropped.size === 1 ? 'is' : 'are'} not kept; a kept lane is shown there instead`);
  }
  const clipCount = seq.reduce((n, e) => n + (e.pieces?.length || 0), 0);
  if (!clipCount && !taskCards) {
    const removedByCut = seq.every((e) => !e.clip || subtract([e.clip], edit.cut || []).length === 0);
    errors.push(removedByCut ? 'cut removes the whole output' : 'idle.skip removes the whole output');
    return result();
  }

  // seg: the segment of the edit an item comes from, when the edit has segments (a title or note card has none)
  const seg = (e) => (edit.segments ? { seg: e.seg } : {});
  let items = seq.flatMap((e) => (e.card ? [{ kind: 'card', ...e.card, ...seg(e) }] : e.pieces.map((p) => ({ kind: 'clip', ...p, ...seg(e) }))));
  if (edit.cards?.notes) {
    for (const note of tl.notes) {
      if (!note.title) continue;
      const i = items.findIndex((it) => it.kind === 'clip' && it.from <= note.t && note.t < it.to);
      if (i < 0) continue;
      const title = clip(note.title, L.maxText), text = clip(note.text, L.maxCardText);
      const card = { kind: 'card', role: 'note', title, ...(text ? { text } : {}), ms: noteMs(title.length + text.length) };
      const it = items[i];
      items.splice(i, 1, ...(note.t > it.from ? [{ ...it, to: note.t }, card, { ...it, from: note.t }] : [card, it]));
    }
  }
  if (edit.title) items.unshift({ kind: 'card', role: 'title', title: edit.title.text, ...(edit.title.subtitle ? { text: edit.title.subtitle } : {}), ms: edit.title.ms ?? 2500 });

  const finalPage = ending?.beforeCards ? items.findLast(it => it.kind === 'clip') : items.at(-1);
  let frames = 0;
  items = items.map((it) => {
    const page = recorded && it.kind === 'clip' ? edit.segments[it.seg] : null;
    const leadMs = page?.leadMs && it.from === page.from ? page.leadMs : 0;
    const holdMs = page?.holdMs && it.to === page.to ? page.holdMs : 0;
    const ms = it.kind === 'card' ? it.ms : (it.to - it.from + leadMs + holdMs) / it.speed;
    let n = Math.max(1, Math.round(ms * fps / 1000));
    const settle = ending && it === finalPage && it.lane === ending.lane && it.from <= ending.t && it.to >= ending.t &&
      (ending.changedAt == null || sourceTime(it, n - 1, fps) < ending.changedAt);
    if (settle) n = Math.max(n, Math.ceil((ending.t - it.from) * fps / (it.speed * 1000)) + Math.ceil(ending.holdMs * fps / 1000));
    const out = it.kind === 'card'
      ? { ...it, outFrame: frames, frames: n }
      : { kind: 'clip', from: it.from, to: it.to, speed: it.speed, lane: it.lane, outFrame: frames, frames: n, ...(it.seg !== undefined ? { seg: it.seg } : {}), ...(page ? { recorded: true, tool: page.tool } : {}), ...(leadMs || holdMs ? { leadMs } : {}) };
    if (settle && it.to === ending.t) out.inclusiveEnd = true;
    if (settle && ending.beforeCards) out.leadMs = 0;
    frames += n;
    return out;
  });
  const durationMs = Math.round(frames * 1000 / fps);
  if (durationMs > maxOutputMs) {
    errors.push(`edit: the output would be ${Math.round(durationMs / 1000)} s long; the limit is ${Math.round(maxOutputMs / 1000)} s. Shorten it with cut, idle (speed or skip) or speed`);
  }

  const activity = tl.steps.filter((s) => !QUIET.has(s.kind));
  const captionLane = lane => lane && (viewable.length !== 1 || viewable[0] !== lane) ? { lane } : {};
  let captions = [
    ...(edit.captions?.items || []).map((c) => ({ at: c.at, ms: c.ms ?? 2500, text: c.text, ...(c.lane !== undefined ? { lane: c.lane } : {}) })),
    ...(edit.captions?.notes ? tl.notes.map((n) => {
      const text = clip(n.title && n.text ? `${n.title}: ${n.text}` : n.title || n.text, L.maxText);
      return text ? { at: n.t, ms: noteMs(text.length), text, ...captionLane(n.lane) } : null;
    }).filter(Boolean) : []),
    ...(edit.captions?.steps ? activity.filter((s) => s.lane && s.text.trim()).map((s) => ({ at: s.t, ms: 2000, text: clip(s.text.trim(), L.maxText), ...captionLane(s.lane) })) : []),
  ].map((c, i) => [c, i]).sort((a, b) => a[0].at - b[0].at || a[1] - b[1]).map(([c]) => c);
  if (captions.length > L.maxCaptions) {
    warnings.push(`captions: ${captions.length} captions; only the first ${L.maxCaptions} are kept`);
    captions = captions.slice(0, L.maxCaptions);
  }
  const copy = (z) => ({ ...z, rect: [...z.rect] });
  const zoom = (edit.zoom || []).map(copy).sort(byFrom);
  const blur = (edit.blur || []).map(copy).sort(byFrom);
  const clips = items.filter((it) => it.kind === 'clip');
  // the conversation a panel shows beside the page clips (text as the timeline gives it: redacted for the caller)
  // up to the last moment a clip shows, each no longer than the panel can draw
  const lastMs = Math.max(0, ...clips.map((it) => it.to));
  const asideAt = Math.max(-1, ...items.map(it => it.asideAt ?? -1));
  const turnRows = tl.chat.some(m => m.task && m.role === 'person') ? asideTranscript : asideTurns;
  const chat = recorded ? transcript : timeline?.chatInVideo === false ? [] : asideAt >= 0 ? turnRows(tl.chat).filter(m => m.t <= asideAt) : edit.conversation === 'panel' ? tl.chat.filter((m) => m.t < lastMs).map((m) => ({ ...m, text: shorten(m.text, PANEL_CHARS) })) : [];
  const summary = {
    durationMs, sourceMs: clips.reduce((n, it) => n + it.to - it.from, 0), clips: clips.length,
    cards: items.filter((it) => it.kind === 'card' && it.role !== 'title').length, cuts: edit.cut?.length ?? 0,
    captions: captions.length, zooms: zoom.length, blurs: blur.length, lanes: kept, lanesDropped: viewable.length - kept.length,
    ...(edit.camera === 'auto' ? { camera: 'auto' } : {}), ...(chat.length ? { conversation: asideAt < 0 ? 'panel' : hasAside(chat) ? 'aside' : 'task' } : {}), title: !!edit.title, idle: edit.idle ? (edit.idle.skip ? 'skip' : 'speed') : 'keep', ...(edit.idle?.speed ? { idleSpeed: edit.idle.speed } : {}),
  };
  return result({ items, lanes: kept, captions, zoom, blur, chat, frames, durationMs, summary });
}

export function sourceTime(clip, k, fps) {
  if (clip.samples) {
    const origin = clip.from - Math.round(clip.outFrame * 1000 / fps);
    return clip.samples[k] ?? Math.min(clip.to - 1, origin + Math.ceil((clip.outFrame + k) * 1000 / fps));
  }
  return Math.max(clip.from, Math.min(Math.round(clip.from + k * clip.speed * 1000 / fps - (clip.leadMs || 0)), clip.inclusiveEnd ? clip.to : clip.to - 1));
}

export function firstFrameAt(clip, fps, t) {
  let lo = 0, hi = clip.frames;
  while (lo < hi) {
    const k = (lo + hi) >> 1;
    if (sourceTime(clip, k, fps) < t) lo = k + 1;
    else hi = k;
  }
  return lo;
}

// Every place recording time t appears in the output: an edit may show the same range more than once, and on
// more than one lane. lane: only clips of that lane.
function locateAll(compiled, t, lane = null) {
  const fps = compiled.fps;
  return (compiled.items || []).filter((x) => x.kind === 'clip' && x.from <= t && t < x.to && (lane == null || x.lane === lane)).map((it) => {
    const endMs = Math.round((it.outFrame + it.frames) * 1000 / fps);
    return { clip: it, outMs: Math.min(Math.round((it.outFrame + (t - it.from + (it.leadMs || 0)) / it.speed * fps / 1000) * 1000 / fps), endMs - 1), endMs };
  });
}

// The first place recording time t appears in the output, in ms, or null.
export function outputTime(compiled, t) {
  return locateAll(compiled, t)[0]?.outMs ?? null;
}

// Captions on the output clock, in order: one entry for every place a caption's time appears. A caption lasts its
// own ms of output whatever the clip's speed, and ends with its clip. The renderer and the sidecar both use this.
export function outputCaptions(compiled) {
  return (compiled.captions || []).flatMap((c) => locateAll(compiled, c.at, c.lane ?? null).map((loc) => ({ outFromMs: loc.outMs, outToMs: Math.min(loc.outMs + c.ms, loc.endMs), text: c.text })))
    .map((c, i) => [c, i]).sort((a, b) => a[0].outFromMs - b[0].outFromMs || a[1] - b[1]).map(([c]) => c);
}

function siteClips(it, fps, lane, at) {
  const clips = [];
  let site = lane?.site ?? null, first = 0, from = it.from;
  const finish = (end, to) => {
    if (end > first) clips.push({ outFromMs: at(it.outFrame + first), outToMs: at(it.outFrame + end), srcFromMs: from, srcToMs: to, speed: it.speed, lane: it.lane, site });
    first = end;
    from = to;
  };
  for (const page of lane?.sites || []) {
    if (page.t >= it.to) break;
    if (page.t > it.from) {
      const k = firstFrameAt(it, fps, page.t);
      if (k === it.frames) break;
      finish(k, page.t);
    }
    site = page.site;
  }
  finish(it.frames, it.to);
  return clips;
}

export function sidecar(compiled, timeline, { recording, edit: version } = {}) {
  const tl = readTimeline(timeline);
  const fps = compiled.fps;
  const at = (frame) => Math.round(frame * 1000 / fps);
  const lanes = new Map(tl.lanes.map(l => [l.lane, l]));
  const items = compiled.items || [];
  const steps = tl.steps.flatMap((s) => locateAll(compiled, s.t, s.lane).map((loc) => ({ outMs: loc.outMs, t: s.t, lane: s.lane, kind: s.kind, text: s.text }))).map((s, i) => [s, i])
    .sort((a, b) => a[0].outMs - b[0].outMs || a[1] - b[1]).map(([s]) => s);
  return {
    format: 'offview-video', version: 1, recording: recording ?? null, edit: version ?? null, fps, frames: compiled.frames, durationMs: compiled.durationMs,
    clips: items.filter((it) => it.kind === 'clip').flatMap(it => siteClips(it, fps, lanes.get(it.lane), at)),
    cards: items.filter((it) => it.kind === 'card').map((it) => ({ outFromMs: at(it.outFrame), outToMs: at(it.outFrame + it.frames), title: it.title, ...(it.text ? { text: it.text } : {}) })),
    steps,
    captions: outputCaptions(compiled),
    omitted: [],
    ...(timeline?.gaps?.length ? { gaps: timeline.gaps } : {}),
  };
}

// recordingMs: the recording's length. With it the line opens as Studio's export dialog does, recording → video,
// and says how much of the recording the clips show; without it, "video from material used" as agents read it.
export function summarizeEdit(summary, { recordingMs = null } = {}) {
  if (!summary) return 'Not valid';
  const parts = recordingMs != null
    ? [`${fmtTime(recordingMs)} → ${fmtTime(summary.durationMs)}`, `${fmtTime(summary.sourceMs)} of the recording shown`, plural(summary.clips, 'clip')]
    : [`${fmtTime(summary.durationMs)} from ${fmtTime(summary.sourceMs)}`, plural(summary.clips, 'clip')];
  if (summary.cards) parts.push(plural(summary.cards, 'card'));
  if (summary.captions) parts.push(plural(summary.captions, 'caption'));
  if (summary.cuts) parts.push(plural(summary.cuts, 'cut'));
  if (summary.zooms) parts.push(plural(summary.zooms, 'zoom'));
  if (summary.blurs) parts.push(plural(summary.blurs, 'blur box', 'blur boxes'));
  if (summary.conversation === 'panel') parts.push('conversation panel');
  if (summary.idle === 'skip') parts.push('idle skipped');
  else if (summary.idle === 'speed') parts.push(summary.idleSpeed ? `idle ×${summary.idleSpeed}` : 'idle sped up');
  if (summary.lanesDropped) parts.push(`${plural(summary.lanesDropped, 'lane')} dropped`);
  return parts.join(' · ');
}
