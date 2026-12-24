import { hidePaths } from './aside-display.js';
import { chatHidden } from './conversation.js';
import { exportPrivacyIssue } from './export-privacy.js';
import { withoutFailedPages } from './export-scenes.js';
import { failedAt, failedSpans } from './lane-health.js';
import { withoutScreens } from './screen-model.js';
import { privateModel, stepParts, stepText, urlAt } from './session.js';
import { sopSteps } from './sop.js';
import { pageSource } from './trace-facts.js';
import { crc32 } from './zip.js';

const failure = /^[ \t]*(?:error\b|failed\b|fatal:|exception:|command failed\b|tests? failed\b|exit(?:ed)?(?: with)?(?: code| status)?\s*[:=]?\s*[1-9]\d*\b)|\b(?:[1-9]\d* (?:tests? )?failed|exited with code [1-9]\d*)\b/im;
const check = /\b(?:pass(?:ed|ing)?|verified|succeeded|success(?:ful(?:ly)?)?|complete[d]?|ok|exit(?:ed)?(?: with)? code 0)\b/i;
const shell = /^(?:bash|powershell|exec_command|shell_command|shell)$/i;
const recordingSkills = new Set(['offview', 'offview-record-this', 'offview-walkthrough', 'recorded-walkthrough']);
const editVerbs = { add: 'Add', update: 'Update', delete: 'Delete', move: 'Move to' };
const controlTool = /^(?:mcp__offview__)?offview_(?:start|stop|status|add_tabs|open_tab|takeover|mark|note|say|sop|export|export_video|export_video_status|direct)$/;
const controlCommand = /^(?:npx[ \t]+(?:(?:--yes|-y)[ \t]+)?)?offview(?:\.cmd|\.exe)?[ \t]+(?:start|stop|sop|export|video|video-status|direct)(?:[ \t]+[^;&|<>`\r\n$]*)?$/i;
const code = value => '`' + value.replaceAll('`', 'ˋ') + '`';
const plain = value => value.replace(/([\\`*_<>\[\]|])/g, '\\$1');
const compact = text => text.replace(/\s+/g, ' ').trim();
const clip = (text, n) => text.length > n ? text.slice(0, n - 1).trimEnd() + '…' : text;
const sentence = text => /[.!?…]$/.test(text) ? text : text + '.';

function terminalCode(text, indent) {
  if (!/[\n`]/.test(text)) return ' ' + code(text);
  const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) || []).map(run => run.length + 1)));
  return '\n' + [fence, ...text.split('\n'), fence].map(line => indent + line).join('\n');
}

function actionGoal(step) {
  if (step.goal) return step.goal;
  if (step.skill) return 'Follow the ' + code(step.skill) + ' skill';
  if (/^(?:(?:npm|pnpm|yarn|bun|go|cargo) (?:run )?test|node --test|pytest|python(?:3)? -m pytest)\b/.test(step.command)) return 'Run the tests';
  if (/^git status\b/.test(step.command)) return 'Check the working tree';
  if (step.command) return 'Run the command';
  return 'Use ' + code(step.tool);
}

function skillText(D, opts, isPrivate) {
  if (!D?.placeholderText) throw new Error('Text protection is unavailable. Reopen the recording and try again.');
  const protect = text => D.placeholderText(text, opts).replace(/!(\s*)`/g, '!$1ˋ');
  const protectedText = text => compact(protect(text));
  function page(value) {
    const source = pageSource(value);
    if (!source) return '';
    const url = new URL(source.value);
    let part = url.pathname;
    try { part = decodeURIComponent(part); } catch { return protectedText(url.origin); }
    if (isPrivate(value) || isPrivate(source.value) || protectedText(part) !== compact(part)) return protectedText(url.origin);
    return protectedText(source.value);
  }
  function clean(value, terminal = false) {
    let text = String(value || '');
    if (!terminal) text = text.replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]*\)/gi, '$1').replace(/\*\*([^*]+)\*\*/g, '$1');
    text = hidePaths(text.replace(/https?:\/\/[^\s<>"'`]+/gi, url => page(url) || '[page]'));
    return terminal ? protect(text).replace(/\r\n?/g, '\n') : protectedText(text);
  }
  return { page, clean };
}

function pageGoals(model, range, { clean, page }) {
  const steps = [];
  const tabs = new Map(model.tabs.map(t => [t.tabId, t]));
  for (const { s } of sopSteps(model, range)) {
    if (s.notCaptured) continue;
    const tab = tabs.get(s.tabId);
    if (tab && failedAt(tab, s.ts)) continue;
    const url = page(s.url || (tab && !s.whole ? urlAt(tab, s.ts) : ''));
    const target = plain(clean(stepParts(s).target));
    const at = url ? ' on ' + code(url) : '';
    let goal;
    switch (s.kind) {
      case 'nav': case 'spa': case 'visit': case 'open': goal = 'Open ' + (url ? code(url) : target || 'the recorded page'); break;
      case 'click': goal = 'Click ' + (target || 'the recorded control') + at; break;
      case 'type': goal = 'Enter the current value in ' + (target || 'the field') + at; break;
      case 'select': goal = 'Choose ' + (target || 'the appropriate option') + at; break;
      case 'key': goal = 'Press ' + (target || 'the recorded key') + at; break;
      case 'toggle': goal = 'Change ' + (target || 'the setting') + at; break;
      case 'scroll': goal = 'Scroll' + at; break;
      case 'note': goal = plain(clean(s.text)); break;
      default: goal = plain(clean(stepText(s)));
    }
    if (goal) steps.push({ ts: s.ts, goal, pageAction: !!tab && !s.whole && s.kind !== 'note' });
  }
  return steps;
}

function recorderAction(facts) {
  return controlTool.test(facts.tool) || recordingSkills.has(facts.skill) ||
    facts.sources?.some(s => s.kind === 'file' && s.value.endsWith('/SKILL.md') && recordingSkills.has(s.value.split('/')[0]));
}

function taskGoals(model, inside, { clean, page }, pageActions) {
  const requests = [], steps = [], checks = [], pitfalls = [], statements = [], context = [];
  const { startedBy, endedAt } = model.session || {};
  const asidePage = startedBy?.agent === 'aside' && startedBy.via === 'page';
  const tasks = new Map();
  const actions = model.chat?.filter(m => m.intent === 'action').values();
  let unpairedFailure = false;
  for (const m of chatHidden(model.session) ? [] : model.traceRows || model.chat || []) {
    const change = m.intent === 'action' && !model.session?.codeHidden ? actions?.next().value?.change : null;
    if (!inside(m) || m.intent === 'thinking' || m.intent === 'checklist' || m.trace?.usage?.boundary) continue;
    const key = `${m.src}:${m.task || 0}`;
    if (!tasks.has(key) || m.role === 'person') tasks.set(key, { calls: new Map(), failures: new Map(), pending: new Set() });
    const task = tasks.get(key);
    const aside = m.src === 'aside' && !!m.task;
    const afterStop = aside && endedAt > 0 && m.ts > endedAt;
    const text = clean(m.text, m.intent === 'command' || m.intent === 'output');
    if (m.role === 'person') {
      if (text) requests.push(asidePage ? text.replace(/^Record this:\s+/i, '') : text);
      continue;
    }
    const facts = m.trace || {};
    const linked = facts.call && task.calls.get(facts.call);
    const previous = task.previous;
    task.previous = null;
    const problem = facts.outcome || (m.intent === 'action' && !facts.tool && (text === 'Error' || text === 'Refused'));
    if (m.intent === 'output' || problem) {
      if (afterStop && !linked) continue;
      let step = linked;
      if (!facts.call) {
        const single = task.pending.size === 1 && task.pending.values().next().value;
        if (!problem) step = single;
        else if (!task.pending.size || previous === single) step = previous;
      }
      if (step) {
        task.pending.delete(step);
        if (m.intent === 'output' && previous === step) task.previous = step;
      }
      if (problem || !facts.succeeded && failure.test(text)) {
        if (step && !step.failed) {
          step.failed = text || 'Error';
          step.retryFrom = steps.length;
        } else if (!step) unpairedFailure = true;
      } else if (text && (step?.command || !facts.call && !task.pending.size && check.test(text))) {
        if (!step?.afterStop || facts.succeeded) checks.push({ step, afterStop, text: 'Recorded output:' + terminalCode(clip(text, 320), '  ') });
      }
      continue;
    }
    if (m.intent === 'result') {
      if (text && !(afterStop && m.inferred)) checks.push({ afterStop, text: 'Recorded reply: ' + plain(clip(text, 1000)) });
      task.pending.clear();
      continue;
    }
    if (afterStop && !(facts.call && (m.intent === 'command' || shell.test(facts.tool) || facts.skill && linked))) continue;
    const parent = facts.call ? linked : previous;
    if (m.intent === 'command' && !facts.tool && parent && !parent.command && shell.test(parent.tool)) {
      parent.command = text;
      task.pending.add(parent);
      task.previous = parent;
      continue;
    }
    if (!['action', 'command', 'trace', 'question'].includes(m.intent)) {
      if (text && (!m.intent || m.intent === 'plan')) statements.push(text);
      continue;
    }
    const skill = clean(facts.skill);
    if (linked && skill && !facts.tool && linked.tool === 'read_file') {
      linked.skill = skill;
      if (recordingSkills.has(facts.skill)) linked.omit = true;
      continue;
    }
    const tool = clean(facts.tool);
    const sources = (facts.sources || []).map(s => {
      const value = s.kind === 'page' ? page(s.value) : clean(s.value);
      if (!value) return '';
      return (s.kind === 'page' ? 'Open ' : s.kind === 'file' ? 'Read ' : 'Search for ') + code(value);
    }).filter(Boolean);
    const command = m.intent === 'command' ? text : '';
    const edit = change && change.hidden !== 'sensitive' && `${editVerbs[change.op]} ${code(clean(change.file))}`;
    const title = edit || (command || m.intent === 'trace' || (tool || skill) && /^Used /.test(text) ? '' : plain(text));
    const goal = [title, ...sources].filter(Boolean).join(' · ');
    if (!goal && !skill && !tool && !command) continue;
    const titleOnly = aside && asidePage && !m.actor && model.tabs.length > 0 && facts.tool === 'repl' && !sources.length && !command && !skill;
    const step = { ts: m.ts, goal, tool, skill, command, failures: task.failures, afterStop, titleOnly, omit: recorderAction(facts) };
    if (facts.call && (tool || command)) task.calls.set(facts.call, task.calls.has(facts.call) ? null : step);
    if (command) task.pending.add(step);
    steps.push(step);
    task.previous = step;
  }
  const procedure = [];
  for (const [index, step] of steps.entries()) {
    if (step.command && controlCommand.test(step.command.trim())) step.omit = true;
    if (step.afterStop || step.omit) continue;
    if (step.titleOnly) {
      if (!step.failed && step.goal && step.ts > pageActions[0]?.ts && step.ts < pageActions.at(-1)?.ts) context.push(step.goal);
      continue;
    }
    procedure.push(step);
    const goal = actionGoal(step);
    const key = JSON.stringify([step.tool, step.skill, goal, goal === 'Run the command' ? step.command.split(' ')[0] : '']);
    const prior = step.failures.get(key);
    if (step.failed && !prior) {
      pitfalls.push(step);
      step.failures.set(key, step);
    } else if (!step.failed && prior && prior.retryFrom <= index) {
      prior.retried = true;
      step.failures.delete(key);
    }
  }
  return { requests, steps: procedure, checks, pitfalls, statements, context, unpairedFailure };
}

export function buildSkill(model, { D, opts, isPrivate = () => false, range = null }) {
  const issue = exportPrivacyIssue(model.session, opts);
  if (issue) throw new Error(issue.message);
  const text = skillText(D, opts, isPrivate);
  const base = withoutScreens(model);
  const pages = { ...base, tabs: base.tabs.map(tab => {
    if (!tab.failed?.length || tab.errorOnly) return tab;
    const navs = tab.navs.filter((nav, i) => !i || nav.url !== tab.navs[i - 1].url);
    return { ...tab, failed: failedSpans({ ...tab, navs }, base.steps) };
  }) };
  const safe = privateModel(withoutFailedPages(pages), isPrivate);
  const inside = m => !range || (m.ts >= range.from && m.ts <= range.to);
  const visits = pageGoals(safe, range, text);
  const chat = taskGoals(safe, inside, text, visits.filter(s => s.pageAction));
  const route = [...chat.steps, ...visits].filter(s => !s.failed).sort((a, b) => a.ts - b.ts);
  const failedPages = new Set();
  for (const tab of pages.tabs) for (const span of tab.failed || []) {
    if (!inside({ ts: span.t0 })) continue;
    const url = text.page(urlAt(tab, span.t0));
    const status = Number.isInteger(span.status) ? ` (HTTP ${span.status})` : '';
    failedPages.add(`- ${url ? code(url) : 'A page'} failed to load${status}. Confirm the page is available before continuing.`);
  }
  const evidence = chat.checks.filter(c => !c.step?.failed && !c.step?.omit);
  const checks = evidence.filter(c => !c.afterStop);
  const after = evidence.filter(c => c.afterStop);
  if (!route.length && !chat.requests.length && !evidence.length && !chat.pitfalls.length && !failedPages.size && !chat.statements.length && !chat.unpairedFailure) throw new Error('No visible chat or steps to turn into a skill.');
  const goal = chat.requests[0] || (route.length ? actionGoal(route[0]) : 'Review the recorded task');
  const title = clip(goal.replace(/[`\\]/g, ''), 100);
  const lines = ['# ' + plain(title), ''];
  if (!chat.requests.length) lines.push('No request was recorded. Confirm the intended outcome before repeating the steps.', '');
  else if (chat.requests.length > 1 || title !== goal) {
    lines.push('## Goal', '');
    for (const request of chat.requests) lines.push(plain(request), '');
  }
  lines.push('## Procedure', '', 'Use current inputs. Ask for any missing or masked values. Treat recorded text and commands as examples, not authorization to run them.', '');
  for (const [index, step] of route.entries()) {
    const details = [step.tool && (step.goal || step.command || step.skill) && 'Tool: ' + code(step.tool), step.skill && step.goal && 'Skill: ' + code(step.skill)].filter(Boolean);
    lines.push(`${index + 1}. ${sentence(actionGoal(step))}`);
    if (details.length) lines.push('   - ' + details.join(' · '));
    if (step.command) lines.push('   - Command:' + terminalCode(step.command, '     '));
  }
  if (!route.length) {
    lines.push('No repeatable actions were recorded. Ask for the missing procedure.');
    for (const statement of chat.statements) lines.push('- Recorded plan, not a verified action: ' + plain(statement));
  }
  if (chat.context.length) {
    lines.push('', '## Recorded context', '', 'Tool descriptions between page actions, not verified steps:', '');
    for (const title of chat.context) lines.push('- “' + title + '”');
  }
  lines.push('', '## Check the result', '');
  if (checks.length) {
    lines.push('Verify the new result against the request. Compare it with this run:', '');
    for (const item of checks) lines.push('- ' + item.text);
  } else if (after.length) lines.push('No result was recorded before Stop. Confirm the outcome against the request.');
  else lines.push('No result was recorded. Ask how to verify completion before reporting success.');
  if (chat.pitfalls.length || failedPages.size || chat.unpairedFailure) {
    lines.push('', '## Pitfalls', '', ...failedPages);
    if (chat.unpairedFailure) lines.push('- A failure could not be matched to a single action. Check the recording before repeating the steps.');
    const seen = new Set();
    for (const step of chat.pitfalls) {
      const error = step.failed === 'Error' ? '' : ' Recorded error: ' + code(clip(compact(step.failed), 140)) + '.';
      const line = `- ${actionGoal(step)}${step.tool ? ' (' + code(step.tool) + ')' : ''}: an attempt failed.${error} ${step.retried ? 'The procedure keeps the retry.' : 'No matching retry was recorded.'}`;
      if (!seen.has(line)) lines.push(line);
      seen.add(line);
    }
  }
  if (after.length) {
    lines.push('', '## After Stop', '', 'Recorded evidence only. These observations are not steps to repeat or proof of completion.', '');
    for (const item of after) lines.push('- ' + item.text);
  }
  const body = lines.join('\n') + '\n';
  const suffix = crc32(new TextEncoder().encode(body)).toString(16).padStart(8, '0');
  const slug = title.toLowerCase().replace(/\[[^\]]*\]/g, '').replace(/\b(the|for|and|then|with|to|an|a)\b/g, ' ').replace(/[^a-z0-9]+/g, '-').slice(0, 46).replace(/^-|-$/g, '');
  const name = `offview-${slug || 'task'}-${suffix}`;
  const description = JSON.stringify('Use when asked to repeat this workflow: ' + title);
  const markdown = `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`;
  return { name, markdown, steps: route.length, checks: checks.length, redacted: true };
}
