// Names a recording's pages mark as people, learned from the recorded DOM itself (no live page needed), with the
// same rules Studio's Blur applies while replaying (stage/blur.js person, avatar and profile-link rules plus the
// detectors' name matches in text). Shared by Studio's Copy SOP and SOP export and by the agent's step log and
// SOP, so both hide the same names. Pure: takes the detector module as an argument.
import { inlineContext } from './inline-text.js';

const PERSON_TEXT_MAX = 120;
const ACCOUNT = /account|signed in|logged in|profile/i;
const ACCOUNT_LABEL = /(?:^|\s)(?:account|profile|(?:signed|logged) in(?: as)?)(?:\s*:\s*|\s+)/i;
const PERSON_ATTRS = ['email', 'data-hovercard-id', 'data-hovercard-owner-id', 'data-name'];
const AVATAR_CLASS = /avatar|profile-photo|profile-pic|user-photo/i;
const SKIP = new Set(['style', 'script', 'noscript', 'template', 'title', 'textarea', 'head']);
const cache = new WeakMap();

export function accountDisplayNames(label, D) {
  if (typeof label !== 'string' || !label.includes('@')) return [];
  const prefix = ACCOUNT_LABEL.exec(label);
  if (!prefix) return [];
  const identity = label.slice(prefix.index + prefix[0].length).replace(/\s+/g, ' ');
  return D.namesNearEmails(identity).map(m => m.name);
}

// model: buildSession output. Returns { knownNames: Set, self: Set }.
export function learnedNames(model, D, { site = null } = {}) {
  if (!model || !D || !D.cleanName) return { knownNames: new Set(), self: new Set() };
  const hit = cache.get(model);
  const blurNodes = model.session?.blurNodes;
  if (hit && hit.blurNodes === blurNodes) return hit.out;
  const scan = createNameScan(D, site);
  for (const tab of model.tabs || []) {
    const page = scan.page();
    for (const e of tab.events || []) page.event(e);
    page.finish();
  }
  const out = scan.result(model.session);
  cache.set(model, { blurNodes, out });
  return out;
}

export function markedContact(D, site, text, adjacent) {
  const name = D.cleanName(text);
  if (!name || !D.nameOk(name, site)) return false;
  for (const direction of [-1, 1]) {
    const detail = adjacent(direction)?.trim();
    if (!detail || detail.length > PERSON_TEXT_MAX) continue;
    const matches = D.findSensitive(`${name} ${detail}`, { persons: false });
    if (matches.some(m => m.kind === 'name' && m.start === 0 && m.end === name.length)) return true;
  }
  return false;
}

export function priorPageNames(tabs, time, D, site) {
  const scan = createNameScan(D, site, true);
  for (const { events } of tabs) {
    if (!events) continue;
    const end = events.findLastIndex(e => e.type === 2 && e.timestamp <= time);
    const start = events.findIndex(e => e.type === 2);
    if (end <= start) continue;
    const page = scan.page();
    for (let i = start; i < end; i++) page.event(events[i]);
    page.finish();
  }
  return scan.result().knownNames;
}

function createNameScan(D, site, replay = false) {
  const knownNames = new Set(), places = new Set();
  const seePlaces = (text, title) => { if (D.placesUsed && typeof text === 'string') for (const p of D.placesUsed(text, title)) places.add(p); };
  const selfTexts = [];
  const learn = (raw) => {
    if (!raw) return;
    const name = D.cleanName(String(raw));
    if (!name || knownNames.has(name)) return;
    knownNames.add(name);
    const words = name.split(' ');
    if (words.length >= 2 && words.length <= 3 && !D.isPlaceName?.(name)) for (const w of words) if (D.isNameLike(w) && D.wordOk(w, site)) knownNames.add(w);
  };
  const eff = { names: true, amounts: false, terms: [] };
  function page() {
    const nodes = new Map();
    const dirty = new Set();
    const rememberField = r => {
      const parent = nodes.get(r.parentId);
      if (parent && /(?:^|\s)name(?:\s|$)/i.test(r.attrs.itemprop)) (parent.nameFields ??= new Set()).add(r.id);
      else parent?.nameFields?.delete(r.id);
    };
    const unread = new Set();
    const nav = {
      parent: r => nodes.get(r.parentId), tag: r => r.type === 3 ? '#text' : r.type === 2 ? r.tag : '', text: r => r.type === 3 ? r.text : textOf(r),
      sibling: (r, dir) => { const kids = nodes.get(r.parentId)?.kids; return kids && nodes.get(kids[kids.indexOf(r.id) + dir]); },
    };
    const readPlaces = () => {
      for (const id of unread) {
        const rec = nodes.get(id), parent = nodes.get(rec?.parentId), tag = parent?.tag;
        if (!rec || (tag !== 'title' && SKIP.has(tag)) || !D.mentionsPlace?.(rec.text)) continue;
        let title = tag === 'title';
        for (let p = parent, i = 0; p && i < 4 && !title; p = nodes.get(p.parentId), i++) title = p.tag === 'h1';
        const { lead, text, tail } = inlineContext(rec, nav);
        seePlaces(lead + text + tail, title);
      }
      unread.clear();
    };
    const put = (n, parentId, nextId) => {
      if (!n || !Number.isInteger(n.id)) return;
      const rec = { id: n.id, type: n.type, tag: String(n.tagName || '').toLowerCase(), attrs: Object.assign({}, n.attributes || {}), parentId, kids: [], text: n.type === 3 ? String(n.textContent || '') : '' };
      nodes.set(n.id, rec);
      const p = nodes.get(parentId);
      const index = replay && p && nextId != null ? p.kids.indexOf(nextId) : -1;
      if (index >= 0) p.kids.splice(index, 0, n.id);
      else if (p) p.kids.push(n.id);
      if (replay && rec.attrs.itemprop) rememberField(rec);
      if (rec.type === 3) unread.add(rec.id);
      if (!replay || rec.type === 2) dirty.add(n.id);
      for (const c of Array.isArray(n.childNodes) ? n.childNodes : []) put(c, n.id);
    };
    const textOf = (rec, budget = PERSON_TEXT_MAX * 2) => {
      let out = '';
      const walk = (r) => {
        if (!r || out.length > budget) return;
        if (r.type === 3) out += r.text;
        else if (r.type === 2 && !SKIP.has(r.tag)) for (const k of r.kids) walk(nodes.get(k));
      };
      walk(rec);
      return out;
    };
    const ancestor = (rec, test) => { for (let p = nodes.get(rec.parentId), i = 0; p && i < 200; p = nodes.get(p.parentId), i++) if (p.type === 2 && test(p)) return true; return false; };
    const before = (rec) => {
      const parent = nodes.get(rec?.parentId);
      if (!parent) return null;
      for (let i = parent.kids.indexOf(rec.id) - 1; i >= 0; i--) {
        const n = nodes.get(parent.kids[i]);
        if (!n || n.type === 5 || n.tag === 'br' || (n.type === 3 && !n.text.trim())) continue;
        return n;
      }
      return null;
    };
    const elementKids = (rec) => rec.kids.map((k) => nodes.get(k)).filter((n) => n?.type === 2);
    // the label a text node is shown with: the node before it, the element before its parent, or its table header
    const labelsOf = (rec) => {
      for (let p = nodes.get(rec.parentId), i = 0; p && i < 4; p = nodes.get(p.parentId), i++) {
        if (p.tag === 'thead') return [];
        if (p.tag !== 'th' || /^row/i.test(String(p.attrs.scope || ''))) continue;
        // a th scoped to its column or in a table's first row is a column heading; a th lower down holds a value
        const row = nodes.get(p.parentId), section = row && nodes.get(row.parentId);
        const first = (r) => r && !before(r);
        if (/^col/i.test(String(p.attrs.scope || '')) || (first(row) && (section?.tag === 'table' || first(section)))) return [];
      }
      const prev = before(rec);
      if (prev) return [textOf(prev)];
      const parent = nodes.get(rec.parentId), out = [];
      const prior = parent && before(parent);
      if (prior) out.push(textOf(prior));
      let cell = parent;
      for (let i = 0; cell && i < 4 && cell.tag !== 'td' && cell.tag !== 'th'; i++) cell = nodes.get(cell.parentId);
      const row = cell && nodes.get(cell.parentId);
      let table = row;
      for (let i = 0; table && i < 3 && table.tag !== 'table'; i++) table = nodes.get(table.parentId);
      const head = table && elementKids(table).find((n) => n.tag === 'thead');
      // the heading row: the thead's first row, else a first row made only of th cells (with or without a tbody)
      const firstRow = table && (elementKids(table).find((n) => n.tag === 'tr') || elementKids(elementKids(table).find((n) => n.tag === 'tbody') || { kids: [] }).find((n) => n.tag === 'tr'));
      const bare = !head && firstRow && firstRow !== row && elementKids(firstRow).length && elementKids(firstRow).every((n) => n.tag === 'th') ? firstRow : null;
      const top = head ? elementKids(head).find((n) => n.tag === 'tr') : bare;
      if (top && row) out.push(textOf(elementKids(top)[elementKids(row).indexOf(cell)]));
      return out;
    };
    const excluded = r => r.attrs.itemtype != null || r.tag === 'button' || r.tag === 'select' || r.attrs.role === 'button' || SKIP.has(r.tag);
    function contacts(parent) {
      for (const id of parent.nameFields) {
        const field = nodes.get(id);
        if (!field || excluded(field) || ancestor(field, excluded)) continue;
        const i = parent.kids.indexOf(id);
        const text = textOf(field);
        if (text.length <= PERSON_TEXT_MAX && markedContact(D, site, text, direction => {
          for (let n = 1; n <= 5; n++) {
            const next = nodes.get(parent.kids[i + n * direction]);
            if (!next) break;
            if (next.type === 5 || next.tag === 'br' || (next.type === 3 && !next.text.trim())) continue;
            return textOf(next);
          }
        })) learn(text);
      }
    }
    const evaluate = () => {
      for (const id of dirty) {
        const r = nodes.get(id);
        if (!r) continue;
        if (r.type === 3) {
          if (replay) continue;
          const parent = nodes.get(r.parentId);
          if (parent && SKIP.has(parent.tag)) continue;
          const text = r.text;
          if (!text || text.length < 3) continue;
          const matches = D.findSensitive(text.slice(0, D.MAX_SCAN || 10000), eff);
          for (const m of matches) if (m.kind === 'name') learn(text.slice(m.start, m.end));
          if (!matches.some((m) => m.kind === 'name') && D.labelledName && text.length <= 80) {
            for (const label of labelsOf(r)) { const name = D.labelledName(label, text); if (name) { learn(name); break; } }
          }
          if (matches.some((m) => m.kind === 'email') && /(?:signed|logged) in as/i.test(text)) selfTexts.push(text);
          continue;
        }
        if (r.type !== 2) continue;
        if (r.nameFields?.size) contacts(r);
        const a = r.attrs;
        if (D.avatarLabelName) for (const label of [a['aria-label'], a.title, a.alt]) learn(D.avatarLabelName(label));
        if (D.PERSON_CLASS && typeof a.class === 'string' && D.PERSON_CLASS.test(a.class) && !r.kids.some((k) => nodes.get(k)?.type === 2) &&
          !excluded(r) && !ancestor(r, excluded)) {
          const text = textOf(r).trim();
          if (text.length <= 60 && D.studioName(text)) learn(text);
        }
        for (const label of [a['aria-label'], a.title]) {
          if (typeof label === 'string' && label.indexOf('@') > 0 && ACCOUNT.test(label)) selfTexts.push(label);
        }
        if (r.tag === 'img') {
          const own = String(a.class || ''), alt = String(a.alt || '');
          const avatar = /avatar|profile|photo/i.test(own) || /profile|avatar/i.test(alt) ||
            ancestor(r, (p) => AVATAR_CLASS.test(String(p.attrs.class || '')) || /avatar/i.test(String(p.attrs.role || '')));
          if (avatar) { learn(a.alt); learn(a.title); learn(a['aria-label']); }
          continue;
        }
        const person = PERSON_ATTRS.some((k) => a[k] != null) || /^From:/i.test(String(a['aria-label'] || '')) ||
          (a.itemprop === 'name' && ancestor(r, (p) => /Person/.test(String(p.attrs.itemtype || ''))));
        if (person) {
          const text = textOf(r);
          learn(a.name);
          if (text.length <= PERSON_TEXT_MAX) learn(text);
          if (/^From:/i.test(String(a['aria-label'] || ''))) learn(a['aria-label']);
        } else if (r.tag === 'a' && a.href && D.profileHandle && D.profileHandle(a.href)) {
          learn(textOf(r));
        }
      }
      dirty.clear();
    };
    // Studio learns a name whenever its page shows it, even if the label later changes or disappears. So before a
    // mutation changes or removes nodes, every person element they belong to is evaluated with its current text
    // and attributes; the new state is evaluated at the next change, snapshot or the end of the tab.
    const touch = (id) => { for (let r = nodes.get(id), i = 0; r && i < 8; r = nodes.get(r.parentId), i++) dirty.add(r.id); };
    const drop = (id) => {
      const r = nodes.get(id);
      if (!r) return;
      for (const k of r.kids) drop(k);
      nodes.delete(id);
    };
    function event(e) {
      const d = e && e.data;
      if (!d) return;
      if (e.type === 2) { evaluate(); nodes.clear(); put(d.node, null); readPlaces(); }
      else if (e.type === 3 && d.source === 0) {
        for (const t of d.texts || []) touch(t.id);
        for (const at of d.attributes || []) touch(at.id);
        for (const rm of d.removes || []) touch(rm.id);
        evaluate();
        for (const rm of d.removes || []) {
          const r = nodes.get(rm.id);
          if (!r) continue;
          const p = nodes.get(r.parentId);
          if (p) { p.kids = p.kids.filter((k) => k !== rm.id); p.nameFields?.delete(rm.id); dirty.add(p.id); }
          drop(rm.id);
        }
        for (const add of d.adds || []) { put(add.node, add.parentId, add.nextId); touch(add.parentId); }
        for (const t of d.texts || []) { const r = nodes.get(t.id); if (r) { r.text = String(t.value || ''); unread.add(r.id); touch(t.id); } }
        for (const at of d.attributes || []) {
          const r = nodes.get(at.id);
          if (!r) continue;
          for (const [k, v] of Object.entries(at.attributes || {})) { if (v === null) delete r.attrs[k]; else if (typeof v === 'string') r.attrs[k] = v; }
          if (replay && 'itemprop' in (at.attributes || {})) rememberField(r);
          touch(at.id);
        }
        readPlaces();
      }
    }
    return { event, finish: evaluate };
  }
  function result(session) {
    for (const label of new Set(selfTexts)) for (const name of accountDisplayNames(label, D)) knownNames.add(name);
    // click-to-blur text the person picked in Studio (session.blurNodes), as Studio adds it
    for (const b of session?.blurNodes || []) { const t = String((b && b.text) || '').trim(); if (t && t.length <= 60) knownNames.add(t); }
    if (D.placeMarks) for (const mark of D.placeMarks(places, knownNames)) knownNames.add(mark);
    const self = new Set(D.selfIdentifiers ? D.selfIdentifiers(selfTexts) : []);
    return { knownNames, self };
  }
  return { page, result };
}

// Detector options for SOP text: the caller's options plus the recording's learned names and self identifiers.
// Studio's Copy SOP / SOP export and the agent's recording.sop both call this, then core/sop.js buildSopMarkdown.
export function sopOptions(opts, model, D) {
  const o = Object.assign({}, opts || {});
  if (o.names === false) return o;
  return mergeTerms(o, learnedNames(model, D, { site: o.site || null }));
}

function mergeTerms(o, L) {
  o.knownNames = [...new Set([...(o.knownNames || []), ...L.knownNames])];
  o.self = [...new Set([...(o.self || []), ...L.self])];
  return o;
}

export async function indexedSopOptions(opts, model, D, chunks) {
  const o = { ...opts };
  if (o.names === false) return o;
  if (!D?.cleanName) throw new Error('The name privacy detector is unavailable.');
  const scan = createNameScan(D, o.site);
  let current, page;
  for await (const chunk of chunks) {
    if (!page || current !== chunk.pageId) {
      page?.finish();
      page = scan.page();
      current = chunk.pageId;
    }
    for (const event of chunk.events) page.event(event);
  }
  page?.finish();
  return mergeTerms(o, scan.result(model.session));
}

export async function studioSopOptions(state, opts, D) {
  if (!state.replay && !state.rangeSource) return sopOptions(opts, state.model, D);
  const { sopChunks, openDB } = state.dbm || await import('../db.js');
  const db = state.db || await openDB();
  const scan = () => indexedSopOptions(opts, state.model, D, sopChunks(db, state.model.session));
  try {
    return await scan().catch(error => {
      if (error.code !== 'sop_layout_changed') throw error;
      return scan();
    });
  } finally { if (!state.db) db.close(); }
}
