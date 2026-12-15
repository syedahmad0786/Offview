import { openDB } from './db.js';
import { liveSession, readLiveIndex } from './core/live-session.js';
import { asideHtml } from './core/aside-display.js';
import { hasAside, studioOnly } from './core/conversation.js';
import { stepText, upperBound } from './core/session.js';
import { fmtTime } from './core/format.js';
import { blurOptions, sessionSelfTerms, sessionSiteWords } from './core/studio-sop.js';
import { TracePanel } from './viewer-trace.js';
import { BRAND_MARK } from './ui/brand.js';
import { icon } from './ui/icons.js';
import { redactHtml } from './ui/mask.js';
import { liveTimeline } from './live-timeline.js';

const $ = id => document.getElementById(id);
const id = new URLSearchParams(location.search).get('session');
const P = ABX.privacy;
const feed = $('feed'), chat = $('chat'), panel = $('trace');
const text = value => redactHtml(value, options);
const trace = new TracePanel(panel, text, row => seek(row.ts));
const timeline = liveTimeline($('timeline'), $('lanes'), seek);
const batch = 80;
let db, index, model, options, stamp, signature, selected = null, agent;
let turns = [], preview = [], limit = batch, timer, loading = false, stopped = false, truncated = false;
const atEnd = () => feed.scrollHeight - feed.scrollTop - feed.clientHeight < 24;
const time = ts => fmtTime(ts - model.start);

$('brand').insertAdjacentHTML('afterbegin', BRAND_MARK);
$('stop').insertAdjacentHTML('afterbegin', icon('square', 14));
$('follow').insertAdjacentHTML('beforeend', icon('chevron-down', 14));

function notice(message = '') {
  if ($('notice').textContent === message) return;
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

function renderChat(follow) {
  const first = Math.max(0, turns.length - limit);
  const current = selected == null ? -1 : upperBound(turns, selected) - 1;
  $('more').hidden = first === 0;
  $('count').textContent = turns.length === 1 ? '1 message' : `${turns.length} messages`;
  const names = { action: 'Action', command: 'Command', output: 'Output', question: 'Question' };
  chat.innerHTML = turns.slice(first).map((m, i) => {
    const person = m.role === 'person';
    const name = person ? 'You' : names[m.intent] || agent;
    const symbol = person ? 'user' : m.intent === 'action' ? 'layers' : 'cpu';
    return `<li class="turn ${person ? 'person' : m.intent || ''}"${current === i + first ? ' aria-current="time"' : ''}>
      <div class="who">${icon(symbol)}${name}<time>${time(m.ts)}</time></div>
      <p>${asideHtml(m, text)}</p></li>`;
  }).join('');
  if (follow) feed.scrollTop = feed.scrollHeight;
}

function renderTabs() {
  const latest = new Map(model.steps.map(s => [s.tabId, s]));
  $('pages').hidden = !model.tabs.length;
  $('pages-heading').textContent = `Recorded tabs · ${model.tabs.length}`;
  $('tabs').innerHTML = model.tabs.map(tab => {
    const last = latest.get(tab.tabId);
    return `<li><time>${time(last?.ts ?? tab.start)}</time><b>${text(tab.title || tab.name || 'Tab ' + (tab.idx + 1))}</b>
      <p>${last ? text(stepText(last)) : 'Page recorded'}</p></li>`;
  }).join('');
}

function renderTrace() {
  const old = panel.querySelector('.tr-body');
  const scroll = old?.scrollTop;
  const focus = panel.contains(document.activeElement) ? document.activeElement : null;
  const open = [...panel.querySelectorAll('details')].map(d => d.open);
  const anchor = scroll && old.querySelector('[data-step]')?.dataset.step;
  trace.setModel(model);
  const body = panel.querySelector('.tr-body');
  if (!body) return;
  panel.querySelectorAll('details').forEach((d, i) => { if (open[i]) d.open = true; });
  if (scroll) {
    const head = anchor && body.querySelector(`[data-step="${anchor}"]`);
    body.scrollTop = scroll + (head ? head.getBoundingClientRect().top - body.querySelector('[data-step]').getBoundingClientRect().top : 0);
  }
  if (focus) {
    const target = [...panel.querySelectorAll('button, summary')].find(el =>
      el.tagName === focus.tagName && JSON.stringify(el.dataset) === JSON.stringify(focus.dataset) &&
      (el.tagName !== 'SUMMARY' || el.textContent === focus.textContent));
    target?.focus({ preventScroll: true });
  }
}

function tick() {
  if (!model) return;
  const now = Date.now();
  $('elapsed').textContent = fmtTime(now - model.session.startedAt);
  $('follow').hidden = selected == null && atEnd();
  trace.setTime(selected ?? now);
  timeline.tick(now, selected);
}

function seek(ts) {
  if (!model) return;
  selected = ts;
  if (ts == null) {
    limit = batch;
    if (trace.view === 'activity') panel.querySelector('.tr-body')?.scrollTo(0, 0);
  } else limit = Math.max(limit, turns.length - upperBound(turns, ts) + 1);
  renderChat(ts == null);
  chat.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
  tick();
}

$('follow').onclick = () => seek(null);
$('more').onclick = () => {
  const height = feed.scrollHeight;
  limit += batch;
  renderChat(false);
  feed.scrollTop += feed.scrollHeight - height;
};
feed.onscroll = () => { $('follow').hidden = selected == null && atEnd(); };

function finish(status) {
  stopped = true;
  clearTimeout(timer);
  $('stop').disabled = true;
  $('status').classList.remove('live');
  $('status').textContent = 'Stopped';
  db?.close();
  if (status === 'saved') {
    location.replace('viewer.html?session=' + encodeURIComponent(id));
    return;
  }
  notice(status === 'discarded' ? 'This short, empty recording was discarded. Use Undo in the panel to restore it.' : 'This recording is no longer available.');
}

async function refresh() {
  if (loading || stopped || document.hidden) return;
  loading = true;
  clearTimeout(timer);
  try {
    const reply = await chrome.runtime.sendMessage({ cmd: 'watch.read', sessionId: id, stamp });
    if (stopped) return;
    if (!reply?.status) throw new Error();
    if (reply.status === 'saving') return;
    if (reply.status !== 'live') return finish(reply.status);
    $('stop').disabled = false;
    db ??= await openDB();
    const next = await readLiveIndex(db, id, index);
    if (!next || stopped) return;
    const settings = P.withDefaults((await chrome.storage.local.get(P.SETTINGS_KEY))[P.SETTINGS_KEY]);
    if (stopped) return;
    const { session, key } = next;
    const prior = preview;
    if (!reply.unchanged) {
      preview = reply.rows || [];
      stamp = reply.stamp;
      truncated = !!reply.truncated;
    }
    const knownNames = (session.blurNodes || []).map(n => n.text);
    const sig = JSON.stringify([stamp, reply.aside, settings.blur, settings.privateSites, settings.privateSuggested, knownNames, session.chatHidden,
      session.codeHidden, session.typed?.h?.length, next.pages.map(p => p.pageId),
      next.tabs.map(t => [t.tabId, t.status, t.title, t.url])]);
    const changed = signature !== sig || index?.rows !== next.rows || (!reply.unchanged && (prior.length || preview.length));
    index = next;
    if (changed) {
      const follow = selected == null && atEnd();
      model = liveSession(index, { aside: reply.aside, preview }, url => P.privateFor(url, settings), Date.now());
      options = blurOptions(settings, { typed: key ? { key, h: new Set(session.typed?.h || []) } : null,
        self: sessionSelfTerms(model, ABX.detect), site: sessionSiteWords(model, ABX.detect), knownNames });
      agent = reply.kind === 'claude' ? 'Claude Code' : reply.kind === 'codex' ? 'Codex' : hasAside(model.chat) ? 'Aside' : 'Agent';
      $('task').textContent = `${agent === 'Agent' ? 'Recording' : agent} · ${new Date(model.session.startedAt).toLocaleTimeString()}`;
      const count = turns.length;
      turns = model.chat.filter(m => !studioOnly(m));
      if (!follow && count < turns.length) limit += turns.length - count;
      $('waiting').hidden = !!turns.length;
      $('waiting').textContent = session.chatHidden ? 'Conversation text is hidden.' : 'Waiting for recorded messages. Only activity included in this recording appears here.';
      renderTabs();
      renderChat(follow);
      renderTrace();
      timeline.set(model.start, turns, trace);
      signature = sig;
    }
    if (!$('status').classList.contains('live')) {
      $('status').textContent = 'Live';
      $('status').classList.add('live');
    }
    notice(reply.code === 'truncated' ? 'The local log exceeds the preview limit. Recorded tab activity is still available.' :
      reply.code ? 'Waiting for a matching session log. Recorded tab activity is still available.' :
      truncated ? 'Only the most recent task details fit in the preview.' : '');
    tick();
  } catch {
    if (stopped) return;
    signature = null;
    stamp = null;
    $('status').textContent = 'Reconnecting';
    $('status').classList.remove('live');
    notice('Live updates paused. Retrying automatically.');
  } finally {
    loading = false;
    if (!stopped && !document.hidden) timer = setTimeout(refresh, 1000);
  }
}

$('stop').onclick = async () => {
  stopped = true;
  $('stop').disabled = true;
  $('status').textContent = 'Saving';
  $('status').classList.remove('live');
  try {
    const reply = await chrome.runtime.sendMessage({ cmd: 'watch.stop', sessionId: id });
    if (!reply?.status) throw new Error();
    finish(reply.status);
  } catch {
    stopped = false;
    notice('Could not confirm Stop. Checking the recording again.');
    refresh();
  }
};
document.addEventListener('visibilitychange', refresh);
refresh();
