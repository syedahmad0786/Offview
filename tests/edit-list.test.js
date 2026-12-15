import test from 'node:test';
import assert from 'node:assert/strict';
import { EDIT_EXAMPLE, EDIT_LIMITS, EDIT_SCHEMA, compileEdit, defaultEdit, normalizeEdit, outputCaptions, outputTime, shorten, sidecar, sourceTime, summarizeEdit } from '../extension/core/edit-list.js';

const lane = (n, site, viewable = true) => ({ lane: n, kind: viewable ? 'page' : 'screen', site, viewable, fromMs: 0, toMs: 30000 });
const tl = {
  durationMs: 30000,
  lanes: [lane(1, 'a.test'), lane(2, 'b.test'), lane(3, null, false)],
  scenes: [{ scene: 1, lane: 1, fromMs: 0, toMs: 10000 }, { scene: 2, lane: 2, fromMs: 10000, toMs: 20000 }, { scene: 3, lane: 1, fromMs: 20000, toMs: 30000 }],
  steps: [], notes: [],
};
const clips = (c) => c.items.filter((i) => i.kind === 'clip').map(({ from, to, speed, lane }) => ({ from, to, speed, lane }));
const errs = (input) => normalizeEdit(input).errors;
const edit = (o) => ({ offviewEdit: 1, ...o });

test('limits, schema and example agree with the normalizer', () => {
  assert.ok(Object.isFrozen(EDIT_LIMITS) && Object.isFrozen(EDIT_SCHEMA) && Object.isFrozen(EDIT_EXAMPLE));
  assert.equal(EDIT_LIMITS.maxOutputMs, 1800000);
  assert.deepEqual(Object.keys(EDIT_SCHEMA.properties), ['offviewEdit', 'title', 'lanes', 'segments', 'cut', 'idle', 'speed', 'captions', 'cards', 'zoom', 'camera', 'conversation', 'blur', 'fps']);
  assert.equal(EDIT_SCHEMA.properties.segments.maxItems, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(EDIT_SCHEMA)), EDIT_SCHEMA);
  assert.deepEqual(errs(EDIT_EXAMPLE), []);
  for (const key of Object.keys(EDIT_EXAMPLE)) assert.ok(EDIT_SCHEMA.properties[key], key);
  assert.deepEqual(defaultEdit(), { offviewEdit: 1 });
  assert.notEqual(defaultEdit(), defaultEdit());
});

test('default edit over a 2-lane, 3-scene timeline follows the scenes and skips the screen lane', () => {
  const c = compileEdit(defaultEdit(), tl);
  assert.equal(c.ok, true);
  assert.deepEqual(c.errors, []);
  assert.deepEqual(c.warnings, []);
  assert.deepEqual(c.items, [
    { kind: 'clip', from: 0, to: 10000, speed: 1, lane: 1, outFrame: 0, frames: 150 },
    { kind: 'clip', from: 10000, to: 20000, speed: 1, lane: 2, outFrame: 150, frames: 150 },
    { kind: 'clip', from: 20000, to: 30000, speed: 1, lane: 1, outFrame: 300, frames: 150 },
  ]);
  assert.equal(c.fps, 15);
  assert.equal(c.frames, 450);
  assert.equal(c.durationMs, 30000);
  assert.deepEqual(c.lanes, [1, 2]);
  assert.deepEqual(c.summary, { durationMs: 30000, sourceMs: 30000, clips: 3, cards: 0, cuts: 0, captions: 0, zooms: 0, blurs: 0, lanes: [1, 2], lanesDropped: 0, title: false, idle: 'keep' });
});

test('segments reorder the output, clamp to the recording and split at scene boundaries', () => {
  const c = compileEdit(edit({ segments: [{ from: 25000, to: 99999 }, { from: 5000, to: 12000, speed: 2 }, { from: 0, to: 1000, lane: 2 }] }), tl);
  assert.deepEqual(clips(c), [
    { from: 25000, to: 30000, speed: 1, lane: 1 },
    { from: 5000, to: 10000, speed: 2, lane: 1 },
    { from: 10000, to: 12000, speed: 2, lane: 2 },
    { from: 0, to: 1000, speed: 1, lane: 2 },
  ]);
  assert.deepEqual(compileEdit(edit({ speed: 4, segments: [{ from: 0, to: 4000 }, { from: 0, to: 4000, speed: 1 }] }), tl).items.map((i) => i.speed), [4, 1]);
  assert.deepEqual(compileEdit(edit({ segments: [{ from: 40000, to: 50000 }] }), tl).errors, ['segments[0] is outside the recording, which is 30000 ms long']);
});

test('scene references take the scene range and lane, unless a lane is given', () => {
  const c = compileEdit(edit({ segments: [{ scene: 2 }, { scene: 3, lane: 2, speed: 2 }] }), tl);
  assert.deepEqual(clips(c), [{ from: 10000, to: 20000, speed: 1, lane: 2 }, { from: 20000, to: 30000, speed: 2, lane: 2 }]);
  const bad = compileEdit(edit({ segments: [{ scene: 9 }, { from: 0, to: 10, lane: 7 }] }), tl);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.items, []);
  assert.deepEqual(bad.errors, ['segments[0].scene names scene 9, which this recording does not have', 'segments[1].lane names lane 7, which this recording does not have']);
  const dropped = compileEdit(edit({ lanes: { drop: [2] }, segments: [{ scene: 2 }] }), tl);
  assert.deepEqual(clips(dropped), [{ from: 10000, to: 20000, speed: 1, lane: 1 }]);
  assert.equal(dropped.warnings.length, 1);
  assert.deepEqual(compileEdit(edit({ lanes: { drop: [2] }, segments: [{ scene: 1, lane: 2 }] }), tl).errors, ['segments[0].lane names lane 2, which is dropped or cannot be shown']);
});

test('cuts split clips, can remove a clip with a warning, and cannot remove everything', () => {
  assert.deepEqual(clips(compileEdit(edit({ cut: [{ from: 5000, to: 6000 }, { from: 19000, to: 21000 }] }), tl)), [
    { from: 0, to: 5000, speed: 1, lane: 1 },
    { from: 6000, to: 10000, speed: 1, lane: 1 },
    { from: 10000, to: 19000, speed: 1, lane: 2 },
    { from: 21000, to: 30000, speed: 1, lane: 1 },
  ]);
  const gone = compileEdit(edit({ segments: [{ from: 0, to: 1000 }, { from: 5000, to: 6000 }], cut: [{ from: 0, to: 2000 }] }), tl);
  assert.deepEqual(clips(gone), [{ from: 5000, to: 6000, speed: 1, lane: 1 }]);
  assert.deepEqual(gone.warnings, ['segments[0] is removed entirely by cut']);
  const all = compileEdit(edit({ cut: [{ from: 0, to: 30000 }] }), tl);
  assert.equal(all.ok, false);
  assert.deepEqual(all.errors, ['cut removes the whole output']);
});

test('lanes.drop reassigns scene pieces to a kept lane with one warning per clip', () => {
  const three = { ...tl, lanes: [lane(1, 'a.test'), lane(2, 'b.test'), lane(3, 'c.test')],
    scenes: [{ scene: 1, lane: 1, fromMs: 0, toMs: 10000 }, { scene: 2, lane: 2, fromMs: 10000, toMs: 20000 }, { scene: 3, lane: 3, fromMs: 20000, toMs: 30000 }] };
  const c = compileEdit(edit({ lanes: { drop: [2] } }), three);
  assert.deepEqual(clips(c), [{ from: 0, to: 20000, speed: 1, lane: 1 }, { from: 20000, to: 30000, speed: 1, lane: 3 }]);
  assert.deepEqual(c.warnings, ['edit passes through lane 2, which is not kept; a kept lane is shown there instead']);
  assert.deepEqual(c.summary.lanes, [1, 3]);
  assert.equal(c.summary.lanesDropped, 1);
  const first = compileEdit(edit({ lanes: { drop: [2] }, segments: [{ from: 12000, to: 25000 }, { from: 15000, to: 16000 }] }), three);
  assert.deepEqual(clips(first), [{ from: 12000, to: 25000, speed: 1, lane: 3 }, { from: 15000, to: 16000, speed: 1, lane: 1 }]);
  assert.equal(first.warnings.length, 2);
  const keep = compileEdit(edit({ lanes: { keep: [3] } }), three);
  assert.deepEqual(clips(keep), [{ from: 0, to: 30000, speed: 1, lane: 3 }]);
  assert.deepEqual(compileEdit(edit({ lanes: { keep: [3] } }), tl).errors, ['lanes leaves no lane that can be shown']);
  assert.deepEqual(compileEdit(edit({ lanes: { keep: [3] } }), tl).warnings, ['lanes.keep[0] names lane 3, a screen or app lane, which is never shown']);
  assert.deepEqual(compileEdit(edit({ lanes: { drop: [5] } }), tl).errors, ['lanes.drop[0] names lane 5, which this recording does not have']);
});

test('pieces outside every scene take the nearest scene lane; no scenes means the first kept lane', () => {
  const sparse = { ...tl, scenes: [{ scene: 1, lane: 2, fromMs: 10000, toMs: 12000 }] };
  assert.deepEqual(clips(compileEdit(defaultEdit(), sparse)), [{ from: 0, to: 30000, speed: 1, lane: 2 }]);
  assert.deepEqual(clips(compileEdit(defaultEdit(), { ...tl, scenes: [] })), [{ from: 0, to: 30000, speed: 1, lane: 1 }]);
});

const quiet = {
  durationMs: 20000, lanes: [lane(1, 'a.test')], scenes: [{ scene: 1, lane: 1, fromMs: 0, toMs: 20000 }], notes: [],
  steps: [{ t: 1000, lane: 1, kind: 'click', text: 'Clicked "Go"' }, { t: 5000, lane: 1, kind: 'focus', text: 'Focus' }, { t: 12000, lane: 1, kind: 'type', text: 'Typed' }],
};

test('idle speed plays stretches without activity faster', () => {
  const c = compileEdit(edit({ idle: { speed: 8 } }), quiet);
  assert.deepEqual(clips(c), [
    { from: 0, to: 2500, speed: 1, lane: 1 },
    { from: 2500, to: 11300, speed: 8, lane: 1 },
    { from: 11300, to: 13500, speed: 1, lane: 1 },
    { from: 13500, to: 20000, speed: 8, lane: 1 },
  ]);
  assert.deepEqual(c.items.map((i) => i.frames), [38, 17, 33, 12]);
  assert.equal(c.summary.idle, 'speed');
  assert.deepEqual(clips(compileEdit(edit({ idle: { after: 7000, speed: 8 } }), quiet)).map((x) => x.speed), [1, 8, 1]);
  assert.deepEqual(clips(compileEdit(edit({ speed: 16, idle: { speed: 8 } }), quiet)), [{ from: 0, to: 20000, speed: 16, lane: 1 }]);
  assert.deepEqual(clips(compileEdit(defaultEdit(), quiet)), [{ from: 0, to: 20000, speed: 1, lane: 1 }]);
});

test('idle skip removes stretches without activity', () => {
  const c = compileEdit(edit({ idle: { skip: true } }), quiet);
  assert.deepEqual(clips(c), [{ from: 0, to: 2500, speed: 1, lane: 1 }, { from: 11300, to: 13500, speed: 1, lane: 1 }]);
  assert.equal(c.summary.idle, 'skip');
  assert.equal(c.summary.sourceMs, 4700);
  const none = compileEdit(edit({ idle: { skip: true } }), { ...quiet, steps: [] });
  assert.deepEqual(none.errors, ['idle.skip removes the whole output']);
});

test('note cards split the clip at the note and size by text', () => {
  const notes = [{ t: 5000, lane: 1, title: 'Plan', text: 'Do it' }, { t: 15000, lane: 1, title: '', text: 'untitled' }, { t: 0, lane: 1, title: 'Start', text: '' }];
  const c = compileEdit(edit({ cards: { notes: true } }), { ...quiet, notes });
  assert.deepEqual(c.items.map(({ outFrame, frames, ...i }) => i), [
    { kind: 'card', role: 'note', title: 'Start', ms: 2625 },
    { kind: 'clip', from: 0, to: 5000, speed: 1, lane: 1 },
    { kind: 'card', role: 'note', title: 'Plan', text: 'Do it', ms: 2725 },
    { kind: 'clip', from: 5000, to: 20000, speed: 1, lane: 1 },
  ]);
  const long = compileEdit(edit({ cards: { notes: true } }), { ...quiet, notes: [{ t: 100, lane: 1, title: 'T', text: 'x'.repeat(900) }] });
  assert.deepEqual(long.items.map((i) => i.kind), ['clip', 'card', 'clip']);
  assert.equal(long.items[1].text.length, 400);
  assert.ok(long.items[1].text.endsWith('…'));
  assert.equal(long.items[1].ms, 6000);
  assert.equal(compileEdit(defaultEdit(), { ...quiet, notes }).items.length, 1);
});

test('title card first, chapter cards keep their position', () => {
  const c = compileEdit(edit({ title: { text: 'Hello', subtitle: 'World' }, segments: [{ from: 0, to: 1000 }, { card: { title: 'Two', text: 'Next' } }, { from: 2000, to: 3000 }] }), quiet);
  assert.deepEqual(c.items.map(({ outFrame, frames, ...i }) => i), [
    { kind: 'card', role: 'title', title: 'Hello', text: 'World', ms: 2500 },
    { kind: 'clip', from: 0, to: 1000, speed: 1, lane: 1, seg: 0 },
    { kind: 'card', role: 'chapter', title: 'Two', text: 'Next', ms: 2000, seg: 1 },
    { kind: 'clip', from: 2000, to: 3000, speed: 1, lane: 1, seg: 2 },
  ]);
  // seg names the segment of the edit an item comes from; an edit without segments has none
  assert.equal(compileEdit(edit({}), quiet).items.every((i) => i.seg === undefined), true);
  assert.equal(c.summary.title, true);
  assert.equal(c.summary.cards, 1);
});

test('frame math at 15 and 30 fps', () => {
  const e = { title: 'T', segments: [{ from: 0, to: 1000, speed: 3 }, { card: { title: 'C', ms: 1000 } }, { from: 1000, to: 1100 }] };
  const at15 = compileEdit(edit(e), quiet);
  assert.deepEqual(at15.items.map((i) => [i.outFrame, i.frames]), [[0, 38], [38, 5], [43, 15], [58, 2]]);
  assert.equal(at15.frames, 60);
  assert.equal(at15.durationMs, 4000);
  const at30 = compileEdit(edit({ ...e, fps: 30 }), quiet);
  assert.equal(at30.fps, 30);
  assert.deepEqual(at30.items.map((i) => [i.outFrame, i.frames]), [[0, 75], [75, 10], [85, 30], [115, 3]]);
  assert.equal(at30.frames, 118);
  assert.equal(at30.durationMs, 3933);
  assert.equal(compileEdit(edit({ segments: [{ from: 0, to: 1, speed: 16 }] }), quiet).frames, 1);
});

test('an output longer than maxOutputMs is an error naming both lengths', () => {
  const c = compileEdit(defaultEdit(), tl, { maxOutputMs: 10000 });
  assert.equal(c.ok, false);
  assert.equal(c.errors.length, 1);
  assert.match(c.errors[0], /^edit: the output would be 30 s long; the limit is 10 s\. .*cut.*idle.*speed/);
  assert.equal(compileEdit(edit({ speed: 4 }), tl, { maxOutputMs: 10000 }).ok, true);
  const hour = { ...tl, durationMs: 3600000, scenes: [] };
  assert.match(compileEdit(defaultEdit(), hour).errors[0], /3600 s long; the limit is 1800 s/);
});

test('validation: required version, unknown keys at every level, wrong types', () => {
  assert.deepEqual(errs({}), ['offviewEdit is required and must be 1']);
  assert.deepEqual(errs({ offviewEdit: 2 }), ['offviewEdit must be 1']);
  assert.deepEqual(errs(null), ['edit must be an object']);
  assert.deepEqual(errs([]), ['edit must be an object']);
  assert.deepEqual(errs(edit({ colour: 'red' })), ['colour is not a known field']);
  assert.deepEqual(errs(edit({ title: { text: 'a', font: 'x' } })), ['title.font is not a known field']);
  assert.deepEqual(errs(edit({ segments: [{ from: 0, to: 5 }, { from: 0, to: 5, fade: 1 }] })), ['segments[1].fade is not a known field']);
  assert.deepEqual(errs(edit({ segments: [{ card: { title: 'a', colour: 1 } }] })), ['segments[0].card.colour is not a known field']);
  assert.deepEqual(errs(edit({ captions: { items: [{ at: 0, text: 'a', size: 2 }] } })), ['captions.items[0].size is not a known field']);
  assert.deepEqual(errs(edit({ idle: { speed: 2, mode: 1 } })), ['idle.mode is not a known field']);
  assert.deepEqual(errs(edit({ zoom: [{ from: 0, to: 1, rect: [0, 0, 1, 1], ease: 1 }] })), ['zoom[0].ease is not a known field']);
  assert.deepEqual(errs(edit({ speed: '2' })), ['speed must be a number']);
  assert.deepEqual(errs(edit({ speed: 21 })), ['speed must be at most 20']);
  assert.deepEqual(errs(edit({ speed: 20 })), [], 'the walkthrough rule plays a long wait at 20x');
  assert.deepEqual(errs(edit({ fps: 24 })), ['fps must be 15 or 30']);
  assert.deepEqual(errs(edit({ segments: 'all' })), ['segments must be an array']);
  assert.deepEqual(errs(edit({ segments: [] })), ['segments must not be empty']);
  assert.deepEqual(errs(edit({ segments: [{ from: 1.5, to: 5 }] })), ['segments[0].from must be an integer']);
  assert.deepEqual(errs(edit({ segments: [{ from: 0, to: 5 }, { from: 0, to: 5 }, { from: 10, to: 10 }] })), ['segments[2].to must be greater than from']);
  assert.deepEqual(errs(edit({ segments: [{ from: 0, to: 5, scene: 1 }] })), ['segments[0] must be exactly one of a clip { from, to }, a clip { scene } or { card }']);
  assert.deepEqual(errs(edit({ segments: [{ scene: 0 }] })), ['segments[0].scene must be at least 1']);
  assert.deepEqual(errs(edit({ segments: [{ card: { title: '  ' } }] })), ['segments[0].card.title must not be empty']);
  assert.deepEqual(errs(edit({ segments: [{ card: { title: 'a', ms: 100 } }] })), ['segments[0].card.ms must be at least 500']);
  assert.deepEqual(errs(edit({ title: { text: 'a', ms: 9000 } })), ['title.ms must be at most 8000']);
  assert.deepEqual(errs(edit({ title: 5 })), ['title must be a string or an object']);
  assert.deepEqual(errs(edit({ title: 'x'.repeat(201) })), ['title must be at most 200 characters']);
  assert.deepEqual(errs(edit({ captions: { notes: 'yes' } })), ['captions.notes must be true or false']);
  assert.deepEqual(errs(edit({ captions: { items: [{ at: -1, ms: 20000 }] } })), ['captions.items[0].at must be at least 0', 'captions.items[0].ms must be at most 15000', 'captions.items[0].text is required']);
  assert.deepEqual(errs(edit({ cards: { notes: 1 } })), ['cards.notes must be true or false']);
  assert.deepEqual(errs(edit({ cut: [{ from: 5 }] })), ['cut[0].to is required']);
});

test('validation: idle, lanes, rect, blur and limits', () => {
  assert.deepEqual(errs(edit({ idle: { speed: 2, skip: true } })), ['idle must have speed or skip, not both']);
  assert.deepEqual(errs(edit({ idle: {} })), ['idle needs speed or "skip": true']);
  assert.deepEqual(errs(edit({ idle: { speed: 1 } })), ['idle.speed must be greater than 1']);
  assert.deepEqual(errs(edit({ idle: { skip: false } })), ['idle.skip must be true']);
  assert.deepEqual(errs(edit({ idle: { after: 100, speed: 2 } })), ['idle.after must be at least 500']);
  assert.deepEqual(errs(edit({ lanes: { keep: [1], drop: [2] } })), ['lanes must have keep or drop, not both']);
  assert.deepEqual(errs(edit({ lanes: {} })), ['lanes needs keep or drop']);
  assert.deepEqual(errs(edit({ lanes: { keep: [] } })), ['lanes.keep must not be empty']);
  assert.deepEqual(errs(edit({ lanes: { drop: [1, 2, 1] } })), ['lanes.drop[2] repeats lane 1']);
  assert.deepEqual(errs(edit({ lanes: { keep: [0] } })), ['lanes.keep[0] must be at least 1']);
  const z = (rect) => errs(edit({ zoom: [{ from: 0, to: 10, rect }] }));
  assert.deepEqual(z([0.5, 0, 0.6, 0.1]), ['zoom[0].rect must fit the frame: x + width must be at most 1']);
  assert.deepEqual(z([0, 0.95, 0.5, 0.1]), ['zoom[0].rect must fit the frame: y + height must be at most 1']);
  assert.deepEqual(z([-0.1, 0, 0.5, 0.01]), ['zoom[0].rect[0] must be at least 0', 'zoom[0].rect[3] must be at least 0.02']);
  assert.deepEqual(z([0, 0, 1]), ['zoom[0].rect must be [x, y, width, height]']);
  assert.deepEqual(z([0, 0, '1', 1]), ['zoom[0].rect[2] must be a number']);
  assert.deepEqual(z([0.7, 0.6, 0.3, 0.4]), []);
  assert.deepEqual(errs(edit({ blur: [{ rect: [0, 0, 0.5, 0.5], from: 10 }] })), ['blur[0] needs both from and to, or neither']);
  assert.deepEqual(errs(edit({ blur: [{ rect: [0, 0, 0.5, 0.5], from: 10, to: 5 }] })), ['blur[0].to must be greater than from']);
  const seg = { from: 0, to: 10 };
  assert.deepEqual(errs(edit({ segments: Array(200).fill(seg) })), []);
  assert.deepEqual(errs(edit({ segments: Array(201).fill(seg) })), ['segments must have at most 200 items']);
  assert.deepEqual(errs(edit({ zoom: Array(51).fill({ from: 0, to: 1, rect: [0, 0, 1, 1] }) })), ['zoom must have at most 50 items']);
  assert.deepEqual(errs(edit({ blur: Array(51).fill({ rect: [0, 0, 1, 1] }) })), ['blur must have at most 50 items']);
  assert.deepEqual(errs(edit({ cut: Array(201).fill(seg) })), ['cut must have at most 200 items']);
  assert.deepEqual(errs(edit({ captions: { items: Array(201).fill({ at: 0, text: 'a' }) } })), ['captions.items must have at most 200 items']);
  const big = edit({ captions: { items: Array(160).fill({ at: 0, text: 'é'.repeat(200) }) } });
  assert.deepEqual(errs(big), [`edit is ${new TextEncoder().encode(JSON.stringify(big)).length} bytes; the limit is 65536`]);
  const many = errs(edit({ segments: Array(80).fill({ from: 'x', to: 1 }) }));
  assert.equal(many.length, 51);
  assert.equal(many[50], 'edit has 30 more errors');
  const cyclic = edit({}); cyclic.self = cyclic;
  assert.deepEqual(errs(cyclic), ['edit must be plain JSON data']);
});

test('equivalent inputs normalize to the same canonical document, defaults omitted', () => {
  const a = normalizeEdit({ fps: 15, speed: 1, title: ' Hi ', segments: [{ to: 5000, from: 0 }, { card: { ms: 2000, text: '', title: 'C' } }], offviewEdit: 1,
    captions: { notes: false, items: [] }, cards: { notes: false }, lanes: { keep: [2, 1] }, idle: { after: 2500, skip: true }, cut: [{ from: 9, to: 10 }, { from: 1, to: 2 }], zoom: [], blur: [] });
  const b = normalizeEdit({ offviewEdit: 1, lanes: { keep: [1, 2] }, idle: { skip: true }, title: { text: 'Hi', ms: 2500, subtitle: '' }, cut: [{ to: 2, from: 1 }, { from: 9, to: 10 }],
    segments: [{ from: 0, to: 5000 }, { card: { title: 'C' } }] });
  assert.deepEqual(a.errors, []);
  assert.equal(JSON.stringify(a.edit), JSON.stringify(b.edit));
  assert.equal(JSON.stringify(a.edit), '{"offviewEdit":1,"title":{"text":"Hi"},"lanes":{"keep":[1,2]},"segments":[{"from":0,"to":5000},{"card":{"title":"C"}}],"cut":[{"from":1,"to":2},{"from":9,"to":10}],"idle":{"skip":true}}');
  assert.deepEqual(normalizeEdit(a.edit).edit, a.edit);
  const ex = normalizeEdit(EDIT_EXAMPLE).edit;
  assert.deepEqual(normalizeEdit(ex).edit, ex);
  ex.blur[0].rect[0] = 0.9;
  assert.equal(EDIT_EXAMPLE.blur[0].rect[0], 0.6);
  assert.deepEqual(compileEdit(EDIT_EXAMPLE, tl), compileEdit(EDIT_EXAMPLE, tl));
});

test('captions, zoom and blur are on the recording clock and sorted', () => {
  const t = { ...quiet, notes: [{ t: 4000, lane: 1, title: 'Plan', text: 'Check totals' }, { t: 9000, lane: 1, title: '', text: 'just text' }] };
  const c = compileEdit(edit({ captions: { notes: true, steps: true, items: [{ at: 4000, ms: 1000, text: 'Mine' }] },
    zoom: [{ from: 5000, to: 6000, rect: [0, 0, 0.5, 0.5] }, { from: 1000, to: 2000, rect: [0.5, 0.5, 0.5, 0.5], lane: 1 }],
    blur: [{ rect: [0, 0, 0.1, 0.1], from: 3000, to: 4000 }, { rect: [0.2, 0.2, 0.1, 0.1] }] }), t);
  assert.deepEqual(c.captions, [
    { at: 1000, ms: 2000, text: 'Clicked "Go"' },
    { at: 4000, ms: 1000, text: 'Mine' },
    { at: 4000, ms: 2950, text: 'Plan: Check totals' },
    { at: 9000, ms: 2725, text: 'just text' },
    { at: 12000, ms: 2000, text: 'Typed' },
  ]);
  assert.deepEqual(c.zoom.map((z) => z.from), [1000, 5000]);
  assert.deepEqual(c.blur, [{ rect: [0.2, 0.2, 0.1, 0.1] }, { rect: [0, 0, 0.1, 0.1], from: 3000, to: 4000 }]);
  const bad = compileEdit(edit({ zoom: [{ from: 0, to: 1, rect: [0, 0, 1, 1], lane: 4 }], blur: [{ rect: [0, 0, 1, 1], lane: 9 }] }), quiet);
  assert.deepEqual(bad.errors, ['zoom[0].lane names lane 4, which this recording does not have', 'blur[0].lane names lane 9, which this recording does not have']);
  const scoped = compileEdit(edit({ segments: [{ from: 0, to: 10000, lane: 1 }, { from: 0, to: 10000, lane: 2 }], captions: { items: [{ at: 4000, lane: 2, text: 'Only on lane 2' }, { at: 5000, text: 'Everywhere' }] } }), { ...quiet, lanes: [lane(1, 'a.test'), lane(2, 'b.test')] });
  assert.deepEqual(outputCaptions(scoped).map((x) => [x.outFromMs, x.text]), [[5000, 'Everywhere'], [14000, 'Only on lane 2'], [15000, 'Everywhere']], 'a caption with a lane shows only on clips of that lane');
  assert.deepEqual(compileEdit(edit({ captions: { items: [{ at: 0, lane: 7, text: 'x' }] } }), quiet).errors, ['captions.items[0].lane names lane 7, which this recording does not have']);
  const flood = compileEdit(edit({ captions: { steps: true, items: Array(200).fill({ at: 0, text: 'a' }) } }), quiet);
  assert.equal(flood.captions.length, 200);
  assert.deepEqual(flood.warnings, ['captions: 202 captions; only the first 200 are kept']);
});

test('sourceTime and outputTime round trip', () => {
  const c = compileEdit(edit({ segments: [{ from: 0, to: 4000 }, { card: { title: 'Next' } }, { from: 10000, to: 14000, speed: 2 }] }), quiet);
  const fast = c.items[2];
  assert.deepEqual([fast.outFrame, fast.frames], [90, 30]);
  for (let k = 0; k < fast.frames; k++) {
    const t = sourceTime(fast, k, 15);
    assert.ok(t >= 10000 && t < 14000);
    assert.ok(Math.abs(outputTime(c, t) - Math.round((90 + k) * 1000 / 15)) <= 1, `k=${k}`);
  }
  assert.equal(sourceTime(fast, 1000, 15), 13999);
  assert.equal(sourceTime(c.items[0], 15, 15), 1000);
  assert.equal(outputTime(c, 1000), 1000);
  assert.equal(outputTime(c, 5000), null);
  assert.equal(outputTime(c, 14000), null);
  assert.equal(outputTime(c, 12000), 7000);
  const odd = compileEdit(edit({ segments: [{ from: 0, to: 1030 }, { from: 2000, to: 3000 }] }), quiet);
  assert.equal(outputTime(odd, 1020), 999);
});

test('sidecar maps clips, cards, steps and captions onto the output clock', () => {
  const t = { ...quiet, lanes: [lane(1, 'a.test'), lane(2, 'b.test')],
    steps: [{ t: 1320, lane: 1, kind: 'click', text: 'Clicked "Go"' }, { t: 2000, lane: 2, kind: 'click', text: 'Other lane' }, { t: 6000, lane: 1, kind: 'click', text: 'Cut away' }, { t: 12000, lane: 1, kind: 'type', text: 'Typed' }] };
  const c = compileEdit(edit({ segments: [{ from: 0, to: 4000 }, { card: { title: 'Next', text: 'Faster' } }, { from: 10000, to: 14000, speed: 2 }],
    captions: { items: [{ at: 1000, text: 'A' }, { at: 11000, ms: 5000, text: 'B' }, { at: 6000, text: 'gone' }] } }), t);
  assert.equal(c.ok, true);
  assert.deepEqual(sidecar(c, t, { recording: 'rec-1', edit: 3 }), {
    format: 'offview-video', version: 1, recording: 'rec-1', edit: 3, fps: 15, frames: 120, durationMs: 8000,
    clips: [
      { outFromMs: 0, outToMs: 4000, srcFromMs: 0, srcToMs: 4000, speed: 1, lane: 1, site: 'a.test' },
      { outFromMs: 6000, outToMs: 8000, srcFromMs: 10000, srcToMs: 14000, speed: 2, lane: 1, site: 'a.test' },
    ],
    cards: [{ outFromMs: 4000, outToMs: 6000, title: 'Next', text: 'Faster' }],
    steps: [
      { outMs: 1320, t: 1320, lane: 1, kind: 'click', text: 'Clicked "Go"' },
      { outMs: 7000, t: 12000, lane: 1, kind: 'type', text: 'Typed' },
    ],
    captions: [{ outFromMs: 1000, outToMs: 3500, text: 'A' }, { outFromMs: 6500, outToMs: 8000, text: 'B' }],
    omitted: [],
  });
  assert.equal(sidecar(c, t, {}).edit, null);
});

test('summarizeEdit writes one short line', () => {
  assert.equal(summarizeEdit({ durationMs: 94000, sourceMs: 612000, clips: 4, cards: 2, captions: 3, cuts: 0, zooms: 0, blurs: 0, lanes: [1], lanesDropped: 1, title: true, idle: 'speed', idleSpeed: 8 }),
    '1:34 from 10:12 · 4 clips · 2 cards · 3 captions · idle ×8 · 1 lane dropped');
  assert.equal(summarizeEdit(compileEdit(defaultEdit(), tl).summary), '0:30 from 0:30 · 3 clips');
  assert.equal(summarizeEdit(compileEdit(edit({ idle: { skip: true }, cut: [{ from: 0, to: 100 }], blur: [{ rect: [0, 0, 1, 1] }], zoom: [{ from: 0, to: 9, rect: [0, 0, 1, 1] }], segments: [{ from: 0, to: 20000 }] }), quiet).summary),
    '0:04 from 0:04 · 2 clips · 1 cut · 1 zoom · 1 blur box · idle skipped');
  assert.equal(summarizeEdit(null), 'Not valid');
  // for the person, as the export dialog's line reads: the recording, the video, and how much of the recording is shown
  assert.equal(summarizeEdit({ durationMs: 28000, sourceMs: 14000, clips: 5, cards: 3 }, { recordingMs: 89000 }), '1:29 → 0:28 · 0:14 of the recording shown · 5 clips · 3 cards');
});

test('shorten: text made to fit is never cut inside a word or a sentence', () => {
  assert.equal(shorten('Short enough.', 40), 'Short enough.');
  assert.equal(shorten('  spaces around  ', 40), 'spaces around');
  // the live run: a request that ended "so keep worki…"
  const ask = 'Find the capital of Australia on Britannica and tell me its population. I will be away from the desk for a while, so keep working until it is done.';
  const cut = shorten(ask, 100);
  assert.equal(cut, 'Find the capital of Australia on Britannica and tell me its population.');
  assert.ok(ask.startsWith(cut) && cut.length <= 100);
  // no sentence ends in the first half of the room: whole words, then the mark
  assert.equal(shorten('Reconcile the March invoices against the bank statement and email the summary to finance', 40), 'Reconcile the March invoices against…');
  assert.equal(shorten('One. ' + 'word '.repeat(30), 60), 'One. word word word word word word word word word word word…');
  assert.equal(shorten('Compare the price, the delivery time and the warranty', 30), 'Compare the price, the…');
  assert.equal(shorten('Exactly forty characters are in this one', 40), 'Exactly forty characters are in this one');
  assert.equal(shorten('Is it done? Yes it is and here is more text', 14), 'Is it done?');
  assert.equal(shorten('He said "stop." Then he left the room for good', 20), 'He said "stop."');
  assert.equal(shorten('Version 2.5 is out and it is much better', 14), 'Version 2.5…', 'a point inside a number does not end a sentence');
  // only a single word longer than the room is cut inside: there is no other place
  assert.equal(shorten('https://example.com/a/very/long/path/that/never/ends', 20), 'https://example.com…');
  assert.equal(shorten('ab 😀😀😀😀😀😀😀😀😀😀 cd', 2), 'a…');
  for (const n of [5, 17, 33, 64, 99, 140]) {
    const out = shorten(ask, n);
    assert.ok(out.length <= n, n + ': ' + out);
    const body = out.replace(/…$/, '');
    assert.ok(ask.startsWith(body) && (body.length === ask.length || /\s/.test(ask[body.length]) || /[,;:]/.test(ask[body.length])), n + ': "' + out + '" ends inside a word');
  }
  // the cards and captions an edit makes from notes use it
  const t = { ...tl, notes: [{ t: 500, lane: 1, title: 'Request', text: (ask + ' ').repeat(4) }] };
  const c = compileEdit(edit({ cards: { notes: true }, captions: { notes: true } }), t);
  assert.equal(c.ok, true, c.errors.join('; '));
  const card = c.items.find((i) => i.kind === 'card');
  assert.match(card.text, /(its population|until it is done)\.$/, 'the card ends where a sentence ends');
  assert.ok(card.text.length <= EDIT_LIMITS.maxCardText);
});

test('conversation: "panel" carries the conversation to the renderer; off, or a recording without one, carries nothing', () => {
  const chat = [
    { t: 100, lane: 4, role: 'person', kind: 'instruction', text: 'Approve the March order' },
    { t: 2500, lane: 4, role: 'agent', kind: 'plan', text: 'Filter the list, then approve' },
    { t: 12000, lane: 4, role: 'agent', text: 'x'.repeat(50) + ' ' + 'long words '.repeat(120) },
    { t: 29000, lane: 4, role: 'agent', kind: 'result', text: 'Approved' },
    { t: 500, lane: 4, role: 'robot', text: '' },
  ];
  const t = { ...tl, conversation: chat };
  const on = compileEdit(edit({ conversation: 'panel', segments: [{ from: 0, to: 20000 }] }), t);
  assert.equal(on.ok, true, on.errors.join('; '));
  assert.deepEqual(on.chat.map((m) => [m.t, m.role, m.intent]), [[100, 'person', 'instruction'], [2500, 'agent', 'plan'], [12000, 'agent', '']], 'in time order, up to the last moment a clip shows');
  assert.ok(on.chat[2].text.length <= 1000 && /long( words)?…$/.test(on.chat[2].text), on.chat[2].text.slice(-30));
  assert.equal(on.summary.conversation, 'panel');
  assert.match(summarizeEdit(on.summary), / · conversation panel/);
  assert.deepEqual(on.items, compileEdit(edit({ segments: [{ from: 0, to: 20000 }] }), t).items, 'the panel changes no clip');
  for (const e of [edit({ segments: [{ from: 0, to: 20000 }] }), edit({ conversation: 'off' })]) {
    const off = compileEdit(e, t);
    assert.deepEqual([off.ok, off.chat, off.summary.conversation], [true, [], undefined]);
  }
  const none = compileEdit(edit({ conversation: 'panel' }), tl);
  assert.deepEqual([none.ok, none.chat, none.summary.conversation], [true, [], undefined], 'no conversation: nothing is drawn and the summary does not claim a panel');
  assert.deepEqual(normalizeEdit(edit({ conversation: 'panel' })).edit.conversation, 'panel');
  assert.equal(normalizeEdit(edit({ conversation: 'off' })).edit.conversation, undefined);
  assert.deepEqual(errs(edit({ conversation: 'rail' })), ['conversation must be "panel" or "off"']);
  assert.deepEqual(EDIT_SCHEMA.properties.conversation.enum, ['panel', 'off']);
});
