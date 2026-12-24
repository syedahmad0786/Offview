// A "Record this" recording belongs to one Aside task, which must Stop it before its turn ends (the installed skill's
// last step). When the task's turn has ended and no new turn started for TASK_END_GRACE_MS, the agent forgot: Offview
// stops the recording itself (stop reason task_ended). turn: { state, at } from the bridge (agent/aside-record.mjs
// readTurnState); only a turn that ended after the recording started counts.
export const TASK_END_GRACE_MS = 60000;
// An agent's Stop while a helper of its task still works, or may still work because no answer came in time, does not
// end the recording: it ends when the last helper is known to be done, when it turns out that this can never be known
// (turn is null), or after this long.
export const HELPER_WAIT_MS = 10 * 60000;
export const mustWait = turn => !!(turn?.helpers || turn?.unsure);
export const helpersDone = (turn, asked, now = Date.now()) => now >= asked.until ? 'waited' : turn?.state !== 'none' && !mustWait(turn) ? 'done' : null;
// A linked task whose chat is recorded has no tab yet when the two minutes for one are over: does the recording go on?
// 'working': its turn runs, or ended just now, which taskEnded sees to. 'unsure': no answer came, which counts once in a
// row. null: it ends.
export function worksWithoutTab(turn, state) {
  if (turn?.unsure && turn.state === 'unknown') return state.workUnsure ? null : 'unsure';
  return turn?.state === 'running' || (turn?.state === 'ended' && turn.at > state.startedAt) ? 'working' : null;
}
export const TASK_END_NOTE = 'The Aside task finished its turn without stopping the recording, so Offview stopped it.';

export function taskEnded(turn, startedAt, now = Date.now(), grace = TASK_END_GRACE_MS) {
  return turn?.state === 'ended' && Number.isFinite(turn.at) && Number.isFinite(startedAt) && turn.at > startedAt && now - turn.at >= grace;
}
