// The agent page's addresses for an Aside task that takes every step by hand (docs/AGENT-CONTROL.md, "Every step by
// hand"), and the installed skill's own two steps (agent/skills/offview/aside.md), run as Aside's repl runs them.
import fs from 'node:fs';

const read = file => fs.readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
export function byHand(cmd) {
  const found = read('docs/AGENT-CONTROL.md').match(new RegExp('chrome-extension://\\w+/agent\\.html\\?cmd=' + cmd + '[^\\s`]*'));
  if (!found) throw new Error('docs/AGENT-CONTROL.md has no address with cmd=' + cmd);
  return found[0];
}
// The whole of those steps, as the documentation hands them to an agent.
export const stepsByHand = read('docs/AGENT-CONTROL.md').match(/\*\*Every step by hand\.\*\*[^]*?```\n([^]*?)\n```/)[1];

const steps = [...read('agent/skills/offview/aside.md').matchAll(/```js\n([\s\S]*?)```/g)].map(m => m[1]);
if (steps.length !== 2) throw new Error('The Aside skill has its code for Start and for Stop.');
// What one step declares is there in the next one, so both run in one function; what a step prints is its own.
// openTab(address): the tab it gives has goto, waitForFunction and evaluate. session: what Aside says of the task's own.
// work(started): what the task does in between. -> what each step printed
export async function runSkill({ session, openTab, work = async () => {} }) {
  const printed = [], own = () => { const said = []; printed.push(said); return { log: line => said.push(JSON.parse(line)) }; };
  const both = new (async () => {}).constructor('aside', 'openTab', 'console', 'own', 'work', `${steps[0]}\nawait work();\n{ const console = own();\n${steps[1]}\n}`);
  await both({ sessions: { current: async () => session } }, openTab, own(), own, () => work(printed[0][0]));
  if (printed.some(said => said.length !== 1)) throw new Error('Each step of the Aside skill prints one answer: ' + printed.map(said => said.length));
  return printed.flat();
}

// The addresses the skill's code opens when Aside calls the task's own session this.
export async function opened(session) {
  const addresses = [];
  const tab = { goto: async url => { addresses.push(url); }, waitForFunction: async () => {}, evaluate: async () => '{}' };
  await runSkill({ session, openTab: async url => { addresses.push(url); return tab; } });
  return addresses;
}
const addresses = await opened({ id: 'TASK' });
// The two addresses, with KEY and TASK where the task's own come.
export const inSkill = cmd => addresses[['start', 'stop'].indexOf(cmd)].replace(/key=[a-z0-9]{32}\b/, 'key=KEY');
