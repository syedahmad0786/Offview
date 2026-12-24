// Where a recording's conversation begins when Start came in a turn that only answers the agent's own question: "yes" to
// "May I install Offview?". The request that question belongs to is then the task. Never more than that: no earlier
// task, nothing behind a recording that ran before, and in doubt nothing at all.
const MAX_ANSWERS = 3;     // questions answered between the request and Start
const words = text => String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const brief = text => text.length <= 160 && words(text).length <= 12;
const NAMED = /\boff[\s-]?view\b/i;
const asks = text => /[?？؟]/.test(text.slice(-1500));

// Whether a person's message speaks of this recording: it names Offview, or most of the task's name.
function about(text, name) {
  if (NAMED.test(text)) return true;
  const task = [...new Set(words(name || '').filter(w => w.length > 3))], said = new Set(words(text));
  return task.length > 1 && task.filter(w => said.has(w)).length >= Math.max(2, task.length * .6);
}

// back(): the turn before, as { text, question, used, closed }: what the person said in it, the agent's last words in it,
// whether it ran an Offview command, and whether something ends the way back (a recording, a cleared conversation).
// null: there is none. -> the messages before the answer, oldest first: [{ role, text }]
export function askedBefore(answer, back, name) {
  if (!brief(answer) || about(answer, name) && !/^\W*(?:yes|yeah|yep|ok|okay|sure|ja|oui|s[ií])\b/i.test(answer)) return [];
  const said = [];
  for (let n = 0; n < MAX_ANSWERS; n++) {
    const turn = back();
    // where the agent asked nothing, a short message is no answer
    if (!turn || turn.closed || !asks(turn.question)) return [];
    said.unshift({ role: 'person', text: turn.text }, { role: 'agent', text: turn.question });
    if (about(turn.text, name)) return said;
    if (!brief(turn.text)) return turn.used && NAMED.test(turn.question) ? said : [];
  }
  return [];
}
