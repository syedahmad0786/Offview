import { AgentError, validateRequest } from './protocol.js';
import { inBaseline, owns } from '../core/session-membership.js';

const lifetime = 30 * 60 * 1000;
// a page task: no screen, or “Record this” with video of its own window (helpers add pages to either, never video)
const eligible = s => !s.restartedAt && s.startedBy.agent === 'aside' && s.startedBy.via === 'page' &&
  (s.startedBy.screen === 'off' || (s.startedBy.screen === 'window' && s.startedBy.workspace === true)) && s.scope.mode === 'tabs';
const invalid = () => new AgentError('forbidden', 'This browser handoff is unavailable. Do not open the work site. Report the block to the recording task.');

const waiting = new Map();
export function cancelHelperWait(id) {
  if (id) waiting.get(id)?.(false);
  else for (const finish of waiting.values()) finish(false);
}

function waitForRelease(id) {
  if (waiting.has(id)) throw new AgentError('conflict', 'A helper completion check is already running.');
  return new Promise(resolve => {
    const finish = active => {
      clearTimeout(timer);
      waiting.delete(id);
      resolve(active);
    };
    const timer = setTimeout(() => finish(true), 15000);
    waiting.set(id, finish);
  });
}

export function helperCompletion(grants = []) {
  const finished = grants.filter(g => g.finished).length;
  return { issued: grants.length, finished, unfinished: grants.length - finished };
}

export function delegationSummary(grants, pages) {
  const full = new Set(pages.filter(p => Number.isFinite(p.firstFull)).map(p => p.tabId));
  const result = { issued: grants.length, claimed: 0, captured: 0, pending: 0, pages: 0, pendingPages: 0 };
  for (const { tabs } of grants) {
    if (!tabs.length) continue;
    result.claimed++;
    result.pages += tabs.length;
    result.pendingPages += tabs.filter(id => !full.has(id)).length;
    if (tabs.some(id => full.has(id))) result.captured++;
    else result.pending++;
  }
  return result;
}

export function joinDelegate(state, digest, id) {
  const grant = state.delegations?.find(g => g.digest === digest);
  if (!grant || grant.finished || !eligible(state) || grant.expires <= Date.now() || grant.tabs.length >= 200 ||
      inBaseline(state.scope, id) || state.scope.removed.includes(id) || owns(state.scope, id)) throw invalid();
  if (grant.offer && (!grant.approved || !grant.waiting.some(p => p.id === id))) throw invalid();
  return state.delegations.map(g => g === grant ? { ...g, tabs: [...g.tabs, id],
    ...(g.offer && { waiting: g.waiting.filter(p => p.id !== id) }) } : g);
}

async function finish(owner, grant, edit) {
  if (!grant.tabs.length || grant.waiting?.length || grant.expires <= Date.now()) throw invalid();
  const updated = await edit(owner.sessionId, s => ({
    ...s, delegations: s.delegations.map(g => g.digest === grant.digest ? { ...g, finished: true } : g),
  }));
  if (!updated) throw invalid();
  if (updated.delegations.every(g => g.finished)) waiting.get(owner.sessionId)?.(true);
  return { finished: true };
}

async function pairedPage(req, sender, { live, edit, open }) {
  const { cmd, args } = req;
  const allowed = cmd === 'helper-approve' ? ['offer', 'request', 'sessionKey'] :
    cmd === 'helper-open' ? ['offer', 'pageCode', 'url'] : ['offer'];
  if (!allowed.every(k => typeof args[k] === 'string' && args[k]) || Object.keys(args).length !== allowed.length) throw invalid();
  const owners = live().filter(s => eligible(s) && s.delegations?.some(g => g.offer === args.offer));
  if (owners.length !== 1) throw invalid();
  const owner = owners[0], grant = owner.delegations.find(g => g.offer === args.offer);
  if (grant.finished || grant.expires <= Date.now()) throw invalid();
  const change = async patch => {
    const updated = await edit(owner.sessionId, s => ({
      ...s, delegations: s.delegations.map(g => g.offer === args.offer ? { ...g, ...patch } : g),
    }));
    if (!updated) throw invalid();
  };
  const { documentId, tab } = sender;
  if (cmd === 'helper-request' || cmd === 'helper-page') {
    if (tab.active || tab.discarded || inBaseline(owner.scope, tab.id) || owns(owner.scope, tab.id) ||
        owner.scope.removed.includes(tab.id) || live().some(s => s.delegations?.some(g =>
          g.receiver?.documentId === documentId || g.waiting?.some(p => p.documentId === documentId)))) throw invalid();
    const page = { id: tab.id, documentId };
    if (cmd === 'helper-request') {
      if (grant.receiver) throw invalid();
      await change({ receiver: page });
      return { request: documentId, approved: false };
    }
    if (!grant.approved || grant.waiting.length + grant.tabs.length >= 200) throw invalid();
    await change({ waiting: [...grant.waiting, page] });
    return { pageCode: documentId, claimed: false };
  }
  const receiver = grant.receiver;
  if (!receiver || !(await chrome.runtime.getContexts({ contextTypes: ['TAB'], tabIds: [receiver.id],
    frameIds: [0], documentIds: [receiver.documentId] })).length) throw invalid();
  if (cmd === 'helper-approve') {
    if (owner.startedBy.callerKey !== args.sessionKey || args.request !== receiver.documentId || tab.id === receiver.id) throw invalid();
    await change({ approved: true });
    return { approved: true };
  }
  if (!grant.approved || receiver.documentId !== documentId || receiver.id !== tab.id) throw invalid();
  if (cmd === 'helper-done') return finish(owner, grant, edit);
  const target = grant.waiting.find(p => p.documentId === args.pageCode);
  if (!target || !validateRequest({ ...req, cmd: 'open', args: { url: args.url } }).ok) throw invalid();
  const result = await open({ sessionId: owner.sessionId, callerKey: owner.startedBy.callerKey, callerTab: target,
    url: args.url, delegation: { digest: grant.digest, documentId: target.documentId } });
  if (!result.ok) throw invalid();
  return { tabId: result.tabId, claimed: true };
}

export async function delegatePage(req, sender, { live, edit, pages, sign, open }) {
  const { cmd, args } = req;
  if (req.agent !== 'aside' || !sender.tab || sender.frameId !== 0 || !sender.documentId || !args) throw invalid();
  if (['helper-request', 'helper-page', 'helper-approve', 'helper-open'].includes(cmd) || cmd === 'helper-done' && args.offer) {
    return pairedPage(req, sender, { live, edit, open });
  }
  if (cmd === 'open' || cmd === 'helper-done') {
    if (typeof args.join !== 'string' || !/^ovj-[a-f0-9]{32}$/.test(args.join)) throw invalid();
    if (cmd === 'open' && (Object.keys(args).some(k => !['join', 'url'].includes(k)) ||
        !validateRequest({ ...req, args: { url: args.url } }).ok || args.url.includes(args.join))) throw invalid();
    const digest = await sign('aside-join\0' + args.join);
    const owners = live().filter(s => eligible(s) && s.delegations?.some(g => g.digest === digest));
    if (owners.length !== 1) throw invalid();
    const owner = owners[0];
    if (cmd === 'helper-done') {
      if (Object.keys(args).length !== 1) throw invalid();
      return finish(owner, owner.delegations.find(g => g.digest === digest), edit);
    }
    const result = await open({ sessionId: owner.sessionId, callerKey: owner.startedBy.callerKey, callerTab: sender.tab,
      url: args.url, delegation: { digest, documentId: sender.documentId } });
    if (!result.ok) throw new AgentError('conflict', 'The page was not claimed. Use a new inactive helper tab and a valid web destination.');
    return { tabId: result.tabId, claimed: true };
  }
  const progress = cmd === 'delegations' && args.completion === true;
  const pair = cmd === 'delegate' && (args.pair === true || args.pair === 'true');
  if (!['delegate', 'delegations', 'helper-status'].includes(cmd) ||
      Object.keys(args).some(k => k !== 'sessionKey' && !(progress && k === 'completion') && !(pair && k === 'pair')) ||
      !validateRequest({ ...req, cmd: 'status', args: { sessionKey: args.sessionKey } }).ok || !args.sessionKey) throw invalid();
  const owner = live().find(s => eligible(s) && s.startedBy.callerKey === args.sessionKey);
  if (!owner) throw new AgentError('conflict', 'Start the parent’s keyed Aside page recording before delegating browser work.');
  if (cmd === 'delegations') {
    const counts = delegationSummary(owner.delegations || [], await pages(owner.sessionId));
    return progress ? { ...counts, ...helperCompletion(owner.delegations) } : counts;
  }
  if (cmd === 'helper-status') {
    if (owner.delegations?.some(g => !g.finished) && !await waitForRelease(owner.sessionId)) throw invalid();
    const current = live().find(s => s.sessionId === owner.sessionId && eligible(s));
    if (!current) throw invalid();
    const completion = helperCompletion(current.delegations);
    return { ...completion, allFinished: completion.issued > 0 && completion.unfinished === 0 };
  }
  if ((owner.delegations?.length || 0) >= 49) throw new AgentError('conflict', 'This recording has reached its browser helper limit.');
  // one form for every code, so none enters a recording even when it is sent alone (shared/sanitize.js hideAccess)
  const code = () => 'ovj-' + crypto.randomUUID().replaceAll('-', ''), token = code();
  const grant = { digest: await sign('aside-join\0' + token), expires: Date.now() + lifetime, tabs: [] };
  if (pair) Object.assign(grant, { offer: code(), waiting: [] });
  const state = await edit(owner.sessionId, s => ({ ...s, delegations: [...(s.delegations || []), grant] }));
  if (!state) throw invalid();
  if (pair) return { issued: state.delegations.length, expiresAt: grant.expires, offer: grant.offer };
  const openPrefix = chrome.runtime.getURL('agent.html') + `?cmd=open&agent=aside&join=${token}&url=`;
  const finishUrl = chrome.runtime.getURL('agent.html') + `?cmd=helper-done&agent=aside&join=${token}`;
  return { issued: state.delegations.length, expiresAt: grant.expires, openPrefix, finishUrl };
}
