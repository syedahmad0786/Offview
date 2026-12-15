// Studio: the edits saved for this recording (regression, regression). Lists every saved edit version, shows what one
// outputs (clips with the reason each is there, cards, captions and protected preview pictures), and lets the person
// change a cut Offview's director made: show another tab for a clip, leave a clip out, put back what was left out,
// choose the part to export, save that as a new version and export it as a video. It also removes a version with
// Undo and holds the person's "Share with agents" switch. Edits never change the recording; they live in the
// abxMedia database (core/media-db.js), which this page reads directly. Changes and exports are asked of the worker
// ({ cmd: 'agent.media', op }), which checks them against the recording with the same rules agents get.
import { esc, fmtTime, fmtDate } from './core/format.js';
import { icon } from './ui/icons.js';
import { openMediaDB, listEdits, putEdit, removeEdit, isShared, setShared } from './core/media-db.js';
import { chatHidden } from './core/conversation.js';
import { installAIEdit } from './viewer-ai-edit.js';

const WAIT = { idle: 'nothing happening', load: 'a page loading', gap: 'no capture' };
const RUNNING = ['queued', 'rendering', 'paused', 'delivering'];

// h: { state, seek(t), pin(tabId), toast(text, icon), showHistory(), closeHistory() }
export async function installEdits(h) {
  const id = h.state.sessionId;
  if (!id || !(globalThis.chrome && chrome.runtime && chrome.runtime.id) || document.getElementById('edits')) return;
  let db;
  try { db = await openMediaDB(); } catch { return; }
  // While the conversation text is hidden, no version is listed by its name (an agent may have named one with what
  // was said; the rows are read directly here, so the worker's reads do not apply): it is "Edit 3".
  const hidden = chatHidden(h.state.model?.session);
  const nameOf = (row) => (row.label && !hidden ? row.label : 'Edit ' + row.version);

  const button = document.createElement('button');
  button.id = 'edits';
  button.className = 'btn btn-ghost';
  button.setAttribute('aria-controls', 'insHistory');
  button.setAttribute('aria-label', 'Agent edits and sharing');
  button.dataset.tip = 'Edits saved by agents, and sharing';

  const inspector = document.getElementById('inspector');
  const pane = document.createElement('div');
  pane.id = 'insHistory';
  pane.className = 'ins-pane';
  pane.dataset.pane = 'history';
  pane.hidden = true;
  pane.setAttribute('role', 'tabpanel');
  pane.setAttribute('aria-labelledby', 'insTabHistory');
  const dialog = document.createElement('dialog');
  dialog.id = 'editsDialog';
  dialog.className = 've';
  dialog.setAttribute('aria-labelledby', 'editsTitle');
  dialog.innerHTML = '<header class="dlg-head"><h2 id="editsTitle">History</h2><form method="dialog"><button class="btn btn-sm">Close</button></form></header>' +
    '<div class="dlg-body">' +
      '<p class="ve-note">An edit is a saved list of cuts, captions and blur boxes. It never changes the recording, and removing it here is safe.</p>' +
      '<div id="editsList" class="ve-list" role="list"></div>' +
      '<p id="editsStatus" class="ve-status" role="status"></p>' +
      '<label class="ve-access"><span class="switch"><input type="checkbox" id="editsAccess"><span class="track"></span></span>' +
        '<span><b>Share with agents</b><small>Agents you allowed in Settings can view pictures of this recording and save edits for it. They can never delete it. Agents always reach the recordings they made themselves.</small></span></label>' +
      '<div class="ve-make"><button class="btn btn-sm" id="editsDirect">' + icon('clapperboard', 14) + 'Cut a walkthrough</button>' +
        '<small>Offview puts every tab that was worked in into one story and saves it as a new edit.</small></div>' +
      '<div id="editsAI"></div>' +
    '</div>';
  pane.appendChild(dialog);
  const list = dialog.querySelector('#editsList'), status = dialog.querySelector('#editsStatus'), share = dialog.querySelector('#editsAccess'), make = dialog.querySelector('#editsDirect');
  const removed = new Map();   // version -> row, until the dialog closes
  let rows = [], shown = null;
  let described = null;        // { version, view }: what the worker said the shown version outputs
  let draft = null;            // { version, direction, view }: the shown version with changes that are not saved yet
  let job = null;              // { version, jobId, status, progress, video, error }: the last export started here

  const paintButton = () => { button.innerHTML = icon('scissors', 16) + '<span class="lbl">Edits' + (rows.length ? ' <span class="ve-count num">' + rows.length + '</span>' : '') + '</span>'; };
  const who = (row) => (row.by?.person ? (row.by.director ? 'Offview, for you' : 'you') : (row.by?.agent || 'an agent') + (row.by?.director ? ' · Offview\'s cut' : ''));
  const ask = (op, version, more = {}) => chrome.runtime.sendMessage({ cmd: 'agent.media', op, id, ...(version == null ? {} : { version }), ...more }).catch(() => ({ error: 'Offview did not answer.' }));
  const num = (beat) => Number(String(beat).slice(1));
  // The beats the part to export can run between, in the cut's order, as { beat, label }: the clips shown, and (when
  // the cut has no order of its own) the ones outside the chosen part, which are left out only by that choice.
  function partChoices(view, dir) {
    const shown = view.track.items.filter((c) => c.kind === 'clip'), dropped = new Set(dir?.drop || []);
    const inside = shown.filter((c) => c.beat).map((c) => ({ beat: c.beat, label: 'Clip ' + (shown.indexOf(c) + 1) + ' · ' + (c.site || '') }));
    if (!dir?.range || dir.sequence) return inside;
    const outside = view.track.leftOut.beats.filter((b) => !dropped.has(b.beat)).map((b) => ({ beat: b.beat, label: fmtTime(b.fromMs) + ' · ' + (b.site || '') + ', not in the part' }));
    return [...inside, ...outside].sort((a, b) => num(a.beat) - num(b.beat));
  }
  const problem = (r, lead) => r?.error || lead + (r?.errors || []).join('; ');
  const detail = () => list.querySelector('#editsDetail');

  async function refresh() {
    rows = await listEdits(db, id).catch(() => []);
    paintButton();
    if (!dialog.open) return;
    paintRows();
    if (shown != null && rows.some((r) => r.version === shown)) describe(shown);
  }

  function paintRows() {
    const all = [...rows, ...[...removed.values()].filter((r) => !rows.some((x) => x.version === r.version))].sort((a, b) => b.version - a.version);
    status.textContent = all.length ? '' : 'No edit is saved for this recording yet.';
    list.replaceChildren(...all.map((row) => {
      const gone = !rows.includes(row);
      const el = document.createElement('div');
      el.className = 've-row' + (gone ? ' gone' : '');
      el.setAttribute('role', 'listitem');
      el.dataset.version = row.version;
      const name = esc(nameOf(row));
      el.innerHTML = gone
        ? '<div class="ve-main"><b>' + name + '</b><small>Removed.</small></div><button class="btn btn-sm" data-act="undo">Undo</button>'
        : '<div class="ve-main"><b>' + name + (row.draft ? '<span class="ve-draft">Draft</span>' : '') + '</b><small>Version ' + row.version + ' · saved by ' + esc(who(row)) + ' · ' + esc(fmtDate(row.at)) + '</small></div>' +
          '<button class="btn btn-sm" data-act="show" aria-expanded="' + (shown === row.version) + '">' + (shown === row.version ? 'Hide' : 'Show') + '</button>' +
          '<button class="btn btn-sm btn-icon" data-act="remove" aria-label="Remove ' + name + '" data-tip="Remove">' + icon('trash-2', 14) + '</button>' +
          (shown === row.version ? '<div class="ve-detail" id="editsDetail"><p role="status">Reading the edit…</p></div>' : '');
      return el;
    }));
  }

  async function describe(version) {
    const r = draft?.version === version ? draft.view : await ask('describe', version);
    if (shown !== version || !detail()) return;
    if (draft?.version !== version) described = { version, view: r };
    paint(version, r);
  }

  // The shown version (or its unsaved change) as a list: clips with their reason and their controls, cards, what the
  // cut leaves out, the part to export, and the actions.
  function paint(version, r, focus = null) {
    const box = shown === version ? detail() : null;
    if (!box) return;
    if (!r || r.error || !r.ok) {
      box.innerHTML = '<p class="ve-bad">' + esc(problem(r, 'This edit no longer fits the recording: ')) + '</p>';
      return;
    }
    const row = rows.find((x) => x.version === version);
    const changed = draft?.version === version;
    const dir = changed ? draft.direction : row?.direction || null;
    const can = r.changeable === true && !!dir;
    const items = r.track ? r.track.items : [...r.clips.map((c) => ({ kind: 'clip', ...c })), ...r.cards.map((c) => ({ kind: 'card', ...c }))].sort((a, b) => a.outFromMs - b.outFromMs);
    const beats = items.filter((c) => c.kind === 'clip' && c.beat);
    let n = 0;
    const clip = (c) => {
      const i = ++n;
      const tools = can && c.beat ? '<span class="ve-tools">' +
        (c.tabs.length > 1 ? '<select class="select ve-tab" data-beat="' + c.beat + '" data-own="' + c.ownLane + '" aria-label="Tab shown in clip ' + i + '">' +
          c.tabs.map((t) => '<option value="' + t.lane + '"' + (t.lane === c.lane ? ' selected' : '') + '>Tab ' + t.lane + ' · ' + esc(t.site) + '</option>').join('') + '</select>' : '') +
        (beats.length > 1 ? '<button class="btn btn-sm btn-icon" data-act="drop" data-beat="' + c.beat + '" data-own="' + c.ownLane + '" aria-label="Leave out clip ' + i + '" data-tip="Leave out">' + icon('x', 14) + '</button>' : '') + '</span>' : '';
      const gap = c.gapAfter?.cut ? '<p class="ve-gap">' + fmtTime(c.gapAfter.toMs - c.gapAfter.fromMs) + ' with ' + WAIT[c.gapAfter.wait] + ', cut</p>' : '';
      return '<li class="ve-item"><button class="ve-clip" data-src="' + c.srcFromMs + '" data-lane="' + c.lane + '"><span class="num mono">' + fmtTime(c.outFromMs) + '</span><span>Clip ' + i + ' · ' + esc(c.site || 'Lane ' + c.lane) + (c.what ? ' · ' + esc(c.what) : '') +
        '</span><span class="num">' + fmtTime(c.srcFromMs) + ' to ' + fmtTime(c.srcToMs) + (c.speed && c.speed !== 1 ? ' · ' + c.speed + '×' : '') + '</span></button>' + tools +
        (c.why ? '<p class="ve-why">' + esc(c.why.text) + '</p>' : '') + gap + '</li>';
    };
    const card = (c) => '<li class="ve-card"><span class="num mono">' + fmtTime(c.outFromMs) + '</span><span>Card · ' + esc(c.title) + '</span><span></span></li>';
    const out = r.track?.leftOut || { lanes: [], beats: [] };
    const dropped = new Set(dir?.drop || []);
    const back = (act, key, value, label) => (can ? '<button class="btn btn-sm" data-act="' + act + '" data-' + key + '="' + value + '" aria-label="Put back ' + esc(label) + '">' + icon('rotate-ccw', 14) + 'Put back</button>' : '');
    const leftOut = [
      ...out.beats.map((b) => '<li><span><b>Tab ' + b.lane + ' · ' + esc(b.site || '') + (b.what ? ' · ' + esc(b.what) : '') + '</b><small>' + fmtTime(b.fromMs) + ' to ' + fmtTime(b.toMs) + '. ' +
        (dropped.has(b.beat) ? 'Left out of this cut.' : dir?.range ? 'Outside the part chosen for export.' : 'Not in this cut.') + '</small></span>' +
        (dropped.has(b.beat) || (dir?.range && !dir.sequence) ? back('restore-beat', 'beat', b.beat, 'tab ' + b.lane + ' at ' + fmtTime(b.fromMs)) : '') + '</li>'),
      ...out.lanes.map((l) => '<li><span><b>Tab ' + l.lane + ' · ' + esc(l.site || '') + '</b><small>' + esc(l.text || '') + '</small></span>' +
        (l.restorable && !dir?.sequence ? back('restore-lane', 'lane', l.lane, 'tab ' + l.lane) : '') + '</li>'),
    ];
    const choices = can ? partChoices(r, dir) : [];
    const pick = (which, at) => '<select class="select" data-range="' + which + '" aria-label="' + (which === 'from' ? 'First clip of the export' : 'Last clip of the export') + '">' +
      choices.map((c) => '<option value="' + c.beat + '"' + (c.beat === at ? ' selected' : '') + '>' + esc(c.label) + '</option>').join('') + '</select>';
    box.innerHTML = '<p>' + esc(r.description) + (changed ? ' <b class="ve-draft">Not saved yet</b>' : '') + '</p>' +
      (r.warnings.length ? '<p class="ve-bad">' + r.warnings.map(esc).join('<br>') + '</p>' : '') +
      (row?.why && !can && !changed ? '<p>This cut was made for another state of the recording or written by hand, so it is shown and exported as it is.</p>' : '') +
      '<ol class="ve-items">' + items.map((x) => (x.kind === 'clip' ? clip(x) : card(x))).join('') + '</ol>' +
      (leftOut.length ? '<h3 class="ve-h">Left out</h3><ul class="ve-out">' + leftOut.join('') + '</ul>' : '') +
      (choices.length > 1 ? '<p class="ve-range"><span>Export from</span>' + pick('from', beats[0]?.beat) + '<span>to</span>' + pick('to', beats.at(-1)?.beat) + '</p>' : '') +
      (r.captions.length ? '<p>' + r.captions.length + (r.captions.length === 1 ? ' caption' : ' captions') + ', the first: “' + esc(r.captions[0].text) + '”</p>' : '') +
      '<div class="ve-acts">' + (changed
        ? '<button class="btn btn-sm btn-primary" data-act="save">Save as a new edit</button><button class="btn btn-sm" data-act="export">' + icon('download', 14) + 'Save and export video</button><button class="btn btn-sm" data-act="discard">Discard changes</button>'
        : '<button class="btn btn-sm btn-primary" data-act="export">' + icon('download', 14) + 'Export video</button>') + '<span class="ve-job" role="status"></span></div>' +
      (changed ? '' : '<div class="ve-pics"><button class="btn btn-sm" data-act="pictures">Preview pictures</button><span role="status"></span></div>');
    paintJob();
    if (focus) box.querySelector(focus)?.focus();
  }

  // One change to the shown cut: the worker checks it against the recording and says what the cut is then. Nothing
  // is saved until the person says so.
  async function change(version, mutate, focus) {
    const row = rows.find((r) => r.version === version);
    const from = draft?.version === version ? draft.direction : row?.direction;
    const before = draft?.version === version ? draft.view : described?.version === version ? described.view : null;
    if (!from || !before) return;
    const direction = structuredClone(from);
    mutate(direction, { shown: before.track.items.filter((c) => c.kind === 'clip' && c.beat).map((c) => c.beat), part: partChoices(before, from).map((c) => c.beat) });
    for (const k of ['drop', 'restore', 'show']) if (direction[k] && !direction[k].length) delete direction[k];
    detail()?.setAttribute('aria-busy', 'true');
    const r = await ask('direct', version, { direction });
    if (shown !== version || !detail()) return;
    detail().removeAttribute('aria-busy');
    if (!r || r.error || !r.ok) {
      paint(version, before);
      say(problem(r, 'That change does not fit this recording: '), true);
      return;
    }
    draft = JSON.stringify(direction) === JSON.stringify(row.direction) ? null : { version, direction, view: r };
    paint(version, draft ? r : described?.view || r, focus);
  }
  const say = (text, bad = false) => { const el = detail()?.querySelector('.ve-job'); if (el) { el.textContent = text; el.classList.toggle('ve-bad', bad); } };

  async function save(version) {
    if (draft?.version !== version) return version;
    say('Saving…');
    const r = await ask('direct', version, { direction: draft.direction, save: true });
    if (!r || r.error || !r.ok || !r.version) { say(problem(r, 'The edit could not be saved: '), true); return null; }
    draft = null;
    shown = r.version;
    h.toast('Saved as version ' + r.version + '. The edit it came from is unchanged.', 'check');
    await refresh();
    return r.version;
  }

  function paintJob() {
    const el = detail()?.querySelector('.ve-job');
    if (!el || !job || job.version !== shown) return;
    el.classList.toggle('ve-bad', job.status === 'failed');
    if (RUNNING.includes(job.status)) {
      el.innerHTML = esc(job.status === 'queued' ? 'Waiting to start…' : 'Making the video… ' + Math.round((job.progress || 0) * 100) + '%') + ' <button class="btn btn-sm" data-act="cancel-export">Cancel</button>';
    } else if (job.status === 'done') el.textContent = job.video?.path ? 'The video is at ' + job.video.path + '.' : 'The video is in your downloads as ' + (job.video?.name || 'an Offview video') + '.';
    else el.textContent = job.status === 'cancelled' ? 'The export was cancelled. No video was made.' : job.error?.message || 'The video could not be made.';
    for (const b of detail().querySelectorAll('[data-act=export]')) b.disabled = RUNNING.includes(job.status);
  }
  async function exportVideo(version) {
    const v = await save(version);
    if (v == null) return;
    const r = await ask('export', v);
    if (!r || r.error || !r.ok) { say(problem(r, 'This edit no longer fits the recording: '), true); return; }
    job = { version: v, ...r };
    paintJob();
    while (job && job.jobId === r.jobId && RUNNING.includes(job.status)) {
      await new Promise((done) => setTimeout(done, 700));
      const next = await ask('job', null, { jobId: r.jobId });
      if (!job || job.jobId !== r.jobId) return;
      job = next && next.ok ? { version: v, ...next } : { version: v, jobId: r.jobId, status: 'failed', error: { message: next?.error || 'Offview lost track of this export.' } };
      paintJob();
    }
    if (job?.jobId === r.jobId && job.status === 'done') h.toast('Video exported: ' + (job.video?.name || job.video?.path || 'done'), 'check');
  }

  async function pictures(version, host) {
    const note = host.querySelector('[role=status]'), btn = host.querySelector('button');
    btn.disabled = true;
    note.textContent = 'Drawing…';
    const r = await ask('sheet', version);
    if (shown !== version || !host.isConnected) return;
    btn.disabled = false;
    if (!r || r.error || !r.sheet) { note.textContent = r?.error || 'The pictures could not be drawn.'; return; }
    note.textContent = '';
    const img = new Image();
    img.alt = 'Preview pictures of this edit, drawn with sensitive text covered';
    img.src = 'data:' + r.sheet.mime + ';base64,' + r.sheet.data;
    host.querySelector('img')?.remove();
    host.appendChild(img);
  }

  const without = (listed, x) => (listed || []).filter((y) => y !== x);
  list.addEventListener('click', async (e) => {
    const clip = e.target.closest('.ve-clip');
    if (clip) {
      const m = h.state.model;
      const lane = m && [...m.tabs].sort((a, b) => a.start - b.start)[Number(clip.dataset.lane) - 1];
      dialog.close();
      if (m) h.seek(m.start + Number(clip.dataset.src));
      if (lane && h.state.pinned !== lane.tabId) h.pin(lane.tabId);
      return;
    }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    const version = Number(act.closest('.ve-row').dataset.version);
    const what = act.dataset.act, beat = act.dataset.beat, lane = Number(act.dataset.lane), own = Number(act.dataset.own);
    if (what === 'show') { shown = shown === version ? null : version; draft = null; await refresh(); }
    else if (what === 'pictures') await pictures(version, act.parentElement);
    else if (what === 'drop') {
      await change(version, (d, { shown }) => {
        // a cut with its own order loses the clip from that order. A tab that was put back goes out again as a tab
        // (its one clip is all it has); anything else is one clip left out.
        if (d.sequence) d.sequence = d.sequence.filter((x) => (typeof x === 'string' ? x : x.beat) !== beat);
        if (d.restore?.includes(own)) d.restore = without(d.restore, own);
        else if (!d.sequence) d.drop = [...(d.drop || []), beat];
        d.show = (d.show || []).filter((x) => x.beat !== beat);
        if (d.range) {
          const i = shown.indexOf(beat);
          if (d.range.from === beat) d.range.from = shown[i + 1];
          if (d.range.to === beat) d.range.to = shown[i - 1];
          if (!d.range.from || !d.range.to) delete d.range;
        }
      }, '[data-act="restore-beat"][data-beat="' + beat + '"], [data-act="restore-lane"][data-lane="' + own + '"]');
    } else if (what === 'restore-beat') {
      // left out by hand: back in. Outside the chosen part: the part grows to it, and no further (the part of a long
      // recording is all one video holds, so it is never dropped as a whole).
      await change(version, (d, { part }) => {
        if (d.drop?.includes(beat)) d.drop = without(d.drop, beat);
        else if (d.range && part.indexOf(beat) < part.indexOf(d.range.from)) d.range.from = beat;
        else if (d.range) d.range.to = beat;
      }, '[data-act="drop"][data-beat="' + beat + '"]');
    } else if (what === 'restore-lane') {
      await change(version, (d) => { if (d.drop?.includes(lane)) d.drop = without(d.drop, lane); else d.restore = [...new Set([...(d.restore || []), lane])]; }, '[data-act="drop"][data-own="' + lane + '"]');
    } else if (what === 'discard') { draft = null; paint(version, described?.view, '[data-act="export"]'); }
    else if (what === 'save') await save(version);
    else if (what === 'export') await exportVideo(version);
    else if (what === 'cancel-export') { if (job) await ask('cancel', null, { jobId: job.jobId }); }
    else if (what === 'remove') {
      const row = rows.find((r) => r.version === version);
      if (!row) return;
      await removeEdit(db, id, version);
      removed.set(version, row);
      if (shown === version) { shown = null; draft = null; }
      await refresh();
      list.querySelector('.ve-row[data-version="' + version + '"] [data-act=undo]')?.focus();
    } else if (what === 'undo') {
      const row = removed.get(version);
      if (!row) return;
      const back = await putEdit(db, row).catch(() => false);
      removed.delete(version);
      if (!back) h.toast('This edit could not be put back.', 'triangle-alert');
      await refresh();
    }
  });
  list.addEventListener('change', async (e) => {
    const el = e.target.closest('select');
    if (!el || shown == null) return;
    if (el.classList.contains('ve-tab')) {
      const beat = el.dataset.beat, lane = Number(el.value), own = Number(el.dataset.own);
      await change(shown, (d) => { d.show = [...(d.show || []).filter((x) => x.beat !== beat), ...(lane !== own ? [{ beat, lane }] : [])]; }, '.ve-tab[data-beat="' + beat + '"]');
    } else if (el.dataset.range) {
      const which = el.dataset.range, picked = el.value;
      await change(shown, (d, { part }) => {
        const range = { from: d.range?.from || part[0], to: d.range?.to || part.at(-1), [which]: picked };
        // the part runs forward: an end before the start moves the other end to the same clip
        if (part.indexOf(range.to) < part.indexOf(range.from)) range[which === 'from' ? 'to' : 'from'] = picked;
        d.range = range;
      }, '[data-range="' + which + '"]');
    }
  });
  make.addEventListener('click', async () => {
    make.disabled = true;
    status.textContent = 'Cutting the walkthrough…';
    const r = await ask('direct', null, { save: true });
    make.disabled = false;
    if (!r || r.error || !r.ok || !r.version) { status.textContent = problem(r, 'Offview could not cut this recording: '); return; }
    shown = r.version;
    draft = null;
    await refresh();
    list.querySelector('.ve-row[data-version="' + r.version + '"] [data-act=show]')?.focus();
  });
  share.addEventListener('change', async () => {
    try { await setShared(db, id, share.checked); h.toast(share.checked ? 'Shared with agents. Turn this off at any time.' : 'No longer shared with agents.', share.checked ? 'check' : 'eye-off'); }
    catch { share.checked = !share.checked; }
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    h.closeHistory();
    removed.clear(); shown = null; draft = null; described = null; list.replaceChildren(); refresh();
  });
  async function open(version = null) {
    h.showHistory();
    if (!dialog.open) { paintRows(); dialog.show(); }
    document.getElementById('insTabHistory').focus({ preventScroll: true });
    if (version == null && draft) return;
    if (version != null) { shown = version; draft = null; }
    share.disabled = true;
    share.checked = await isShared(db, id, h.state.model?.session).catch(() => false);
    share.disabled = false;
    await refresh();
    if (version != null && shown === version && !pane.hidden) list.querySelector('[aria-expanded="true"]')?.scrollIntoView({ block: 'nearest' });
  }
  button.addEventListener('click', () => open());
  installAIEdit(dialog, h.state.model.session, refresh);
  await refresh();
  document.getElementById('export').before(button);
  inspector.appendChild(pane);
  inspector.querySelector('.ins-tabs').insertAdjacentHTML('beforeend',
    '<button type="button" role="tab" id="insTabHistory" data-ins="history" aria-selected="false" aria-controls="insHistory" tabindex="-1">History</button>');
  const wanted = new URLSearchParams(location.search).get('edit');
  if (wanted != null) open(/^\d+$/.test(wanted) ? Number(wanted) : null);
  return { open, refresh };
}
