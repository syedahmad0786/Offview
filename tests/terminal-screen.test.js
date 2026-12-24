import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { Lines, Output } from '../extension/core/terminal-screen.js';
import { buildReplayOverview } from '../extension/core/session.js';
import { TERM_BYTES, commandEvents, cutTerminal, isTerminalTab, outputOf, ownCommand, terminalLanes, terminalSpan, terminalTab, terminalsOf, termInRange, termRow } from '../extension/core/terminal.js';

const text = l => l.tail(99).map(r => r.text);
const draw = (...parts) => { const l = new Lines(); for (const p of parts) l.write(p); return l; };
export const z = parts => gzipSync(JSON.stringify(parts)).toString('base64');
const run = 'a'.repeat(24), other = 'b'.repeat(24);

test('a progress bar is one line that is written over', () => {
  assert.deepEqual(text(draw('go\r\n', '\r[#...] 25%', '\r[##..] 50%', '\r\x1b[2Kdone\nnext')), ['go', 'done', 'next']);
  assert.deepEqual(text(draw('abcdef\rXY\n')), ['XYcdef']);
  assert.deepEqual(text(draw('one\ntwo\n\x1b[2A\x1b[Kuno\n\x1b[1Bthree')), ['uno', 'two', 'three']);
  assert.deepEqual(text(draw('a\tb\n12\b3')), ['a       b', '13']);
});

test('colours, also cut inside a code, and characters of two units', () => {
  const l = draw('\x1b[1;3', '1mred\x1b[0m \x1b[38;5;208mo\x1b[48;2;1;2;3mx\x1b[m 😀é');
  assert.deepEqual(l.tail(1), [{ text: 'red ox 😀é', runs: [[3, 'B f1'], [1, ''], [1, 'f#ff8700'], [1, 'b#010203 f#ff8700'], [4, '']] }]);
  assert.deepEqual(text(draw('\x1b]0;title\x07a\x1b[?25l\x1b(Bb\x07')), ['ab']);
});

test('a long output keeps its last lines', () => {
  const l = draw(Array.from({ length: 5000 }, (_, i) => 'line ' + i).join('\n'));
  assert.ok(l.lines.length <= 500);
  assert.deepEqual(text(l).slice(-2), ['line 4998', 'line 4999']);
});

test('any moment can be asked for, forwards and backwards', async () => {
  const rows = Array.from({ length: 40 }, (_, n) => ({ ts: 1000 + n * 1000, n, z: z([[0, `\rstep ${n} ${'.'.repeat(9000)}`], [500, `\nhalf ${n}`]]) }));
  const out = await new Output({ rows }).load();
  const at = T => out.tail(T, 1)[0]?.text.slice(0, 9).trimEnd();
  assert.equal(at(999), undefined);
  const want = T => { const n = Math.floor((T - 1000) / 1000); return (T % 1000 >= 500 ? `half ${n}` : `step ${n} ${n < 10 ? '..' : '.'}`); };
  for (const T of [40400, 5600, 39900, 1000, 1499, 1500, 22222, 22221, 40999]) assert.equal(at(T), want(T), String(T));
  assert.equal(out.next(1000), 1500);
  assert.equal(out.next(1e9), null);
});

test('text that came only at the end is shown where it belongs, and never spread over the time', async () => {
  const out = await new Output({ rows: [{ ts: 2000, n: 0, z: z([[0, 'b\n'], [900, 'c\n']]) }, { ts: 2000, n: 1, before: true, late: { from: 1000, to: 2000 }, z: z([[0, 'a\n']]) }, { ts: 3000, n: 2, late: { from: 2900, to: 3000 }, z: z([[0, 'd\n']]) }] }).load();
  assert.deepEqual(out.tail(1999, 9), []);
  assert.deepEqual(out.tail(2000, 9).map(r => r.text), ['a', 'b']);
  assert.deepEqual(out.tail(3000, 9).map(r => r.text), ['a', 'b', 'c', 'd']);
});

const row = more => termRow({ op: 'open', run, ts: 10, agent: 'claude', ...more });
test('only known fields of a row are stored', () => {
  assert.deepEqual(row({ call: 'c'.repeat(24), cmd: 'ls', path: '/home/me', sessionId: 'x', actor: { id: 3, parentId: 2, kind: 'claude', call: 'd'.repeat(24), name: 'secret' } }),
    { tabId: 0, ts: 10, kind: 'term', op: 'open', run, agent: 'claude', call: 'c'.repeat(24), actor: { id: 3, parentId: 2, kind: 'claude', call: 'd'.repeat(24) }, cmd: 'ls' });
  for (const bad of [{ op: 'x' }, { run: 'zz' }, { ts: NaN }, { agent: 'other' }]) assert.equal(row(bad), null);
  assert.equal(termRow({ op: 'out', run, ts: 1, n: 0, z: 'x'.repeat(300000) }), null);
  assert.equal(termRow({ op: 'gap', ts: 1, reason: 'made up' }), null);
  assert.ok(TERM_BYTES > 0);
});

const steps = [
  { kind: 'term', op: 'open', run, ts: 100, agent: 'claude', cmd: 'make' }, { kind: 'term', op: 'out', run, ts: 150, n: 0, z: z([[0, 'x']]) }, { kind: 'term', op: 'out', run, ts: 150, n: 0, z: z([[0, 'x']]) },
  { kind: 'term', op: 'end', run, ts: 900, code: 2 },
  { kind: 'term', op: 'open', run: other, ts: 500, agent: 'claude', actor: { id: 2, parentId: 1, call: 'e'.repeat(24) } }, { kind: 'term', op: 'call', run: other, ts: 510, cmd: 'ls' },
  { kind: 'click', ts: 200, tabId: 1 },
];
test('commands, their lanes and the helper numbers of the conversation', () => {
  const chat = [{ actor: { id: 4, call: 'e'.repeat(24) } }];
  const t = terminalsOf(steps, { chat });
  assert.deepEqual(t.list.map(c => [c.cmd, c.actor, c.start, c.end, c.code, c.rows.length]), [['make', 1, 100, 900, 2, 1], ['ls', 4, 500, null, undefined, 0]]);
  assert.deepEqual(terminalLanes(t).map(l => [l.actor, l.end, l.runs.length]), [[1, 900, 1], [4, null, 1]]);
  assert.deepEqual(terminalSpan(t, { startedAt: 120, endedAt: 800 }), { from: 120, to: 800 });
  assert.ok(isTerminalTab(terminalTab(1)) && !isTerminalTab(1) && !isTerminalTab(-3) && !isTerminalTab(0));
});

test('a cut keeps what was printed inside it and the names of those commands', () => {
  const kept = range => steps.filter(s => s.kind === 'term').filter(termInRange(steps, range)).map(s => s.op + (s.run === run ? 1 : 2));
  assert.deepEqual(kept({ from: 0, to: 120 }), ['open1', 'end1']);
  assert.deepEqual(kept({ from: 950, to: 990 }), ['open2', 'call2']);
  assert.deepEqual(kept({ from: 140, to: 160 }), ['open1', 'out1', 'out1', 'end1']);
});

test("Offview's own commands are known, and only when nothing else runs with them", () => {
  for (const [cmd, own] of [
    ["offview start 'Fix it' --agent-browser", 'offview start'],
    ['cd /work/x && node agent/offview.mjs stop --dir /work/a', 'offview stop'],
    ["export OFFVIEW_TASK_TOKEN=$(node -p 'read(\"a;b\")') && offview stop", 'offview stop'],
    ['OFFVIEW_TASK_TOKEN=abc offview status; offview stop s1 2>&1 | tee out.json', 'offview status, stop'],
    ['& "C:\\Program Files\\offview\\offview.cmd" start x', 'offview start'],
    ["$env:OFFVIEW_TASK_TOKEN = 'x'; C:\\tools\\offview.cmd export s1 --as file", 'offview export'],
    ["npx -y offview@1.1.0 say 'npm test && done'", 'offview say'],
    ['offview start \\\n  "a b"', 'offview start'],
    ["OFFVIEW_TASK_TOKEN=$(cat t) offview say 'costs $(5)'", 'offview say'], ['offview say `\n  done', 'offview say'],
    ['X=$(npm test) offview say hi', null], ['cd $(npm test) && offview say hi', null], ['export X=$(npm test) && offview say hi', null], ['offview say <(npm test)', null], ['offview say (npm test)', null],
    ["$env:OFFVIEW_TASK_TOKEN = (Get-Content t.json | ConvertFrom-Json).token; offview stop", null], ["offview start 'Fix (this)'", 'offview start'],
    ['offview say $(npm test)', null], ['offview say "done: $(npm test)"', null], ['offview say `npm test`', null],
    ['offview stop && npm test', null], ['npm test | offview say x', null], ['offview install --yes', null], ['echo offview start', null],
    ['cat <<E\noffview start\nE', null], ["offview start 'not closed", null], ['cd x', null], ['', null], [undefined, null],
  ]) assert.equal(ownCommand(cmd), own, String(cmd));
});

test('a cut goes through a row at the moment something was printed', async () => {
  const rows = [{ kind: 'term', op: 'open', run, ts: 900, agent: 'claude', cmd: 'make' }, { kind: 'term', op: 'out', run, ts: 1000, n: 0, sessionId: 's1', z: z([[0, 'early '], [800, 'late ']]) },
    { kind: 'term', op: 'out', run, ts: 2000, n: 1, z: z([[0, 'next']]) }, { kind: 'term', op: 'end', run, ts: 2500, code: 0 }];
  const cut = async range => {
    const { keep, add } = await cutTerminal(rows, range), left = [...rows.filter(keep), ...add];
    return [(await outputOf(terminalsOf(left).list[0])).map(o => [o.t, o.text]), add.map(r => [r.ts, r.n, r.sessionId])];
  };
  assert.deepEqual(await cut({ from: 1500, to: Infinity }), [[[1800, 'late '], [2000, 'next']], [[1800, 0, 's1']]]);
  assert.deepEqual(await cut({ from: 0, to: 1500 }), [[[1000, 'early ']], [[1000, 0, 's1']]]);
  assert.deepEqual(await cut({ from: 0, to: 3000 }), [[[1000, 'early '], [1800, 'late '], [2000, 'next']], []]);
});

test('output without exact times goes as a whole when a cut goes through its time, and a gap says so', async () => {
  const late = (n, from, to) => ({ kind: 'term', op: 'out', run, ts: to, n, sessionId: 's1', tabId: 0, late: { from, to }, z: z([[0, 'before the edge after the edge']]) });
  const rows = [{ kind: 'term', op: 'open', run, ts: 900, agent: 'codex', cmd: 'make', tabId: 0 }, late(0, 1000, 2000), late(1, 2100, 2200), { kind: 'term', op: 'end', run, ts: 2500 }];
  for (const [range, numbers, gap] of [[{ from: 1500, to: Infinity }, [1], 2000], [{ from: 0, to: 1500 }, [], 1500], [{ from: 1200, to: 1700 }, [], 1700], [{ from: 0, to: 9000 }, [0, 1], null], [{ from: 2050, to: 9000 }, [1], null]]) {
    const { keep, add } = await cutTerminal(rows, range);
    assert.deepEqual(rows.filter(r => r.op === 'out' && keep(r)).map(r => r.n), numbers, JSON.stringify(range));
    assert.deepEqual(add.map(r => [r.op, r.ts, r.reason, r.agent, r.sessionId, r.tabId, 'z' in r]), gap ? [['gap', gap, 'cut', 'codex', 's1', 0, false]] : []);
    assert.ok(add.every(r => termRow(r)));
  }
});

test('a hidden conversation hides the commands in the overview of a long recording too', () => {
  const overview = hidden => {
    const session = { id: 's1', startedAt: 0, endedAt: 1000, ...(hidden && { chatHidden: true }) };
    return buildReplayOverview({ session, start: 0, end: 1000, pages: [{ pageId: 'p', tabId: 1, t0: 0, t1: 1000 }] }, [{ tabId: 1 }], steps.map(s => ({ ...s, sessionId: 's1' })));
  };
  assert.equal(overview(false).terminals.list.length, 2);
  assert.equal(overview(true).terminals?.list.length ?? 0, 0);
});

test('when each command began and ended, in the order of time', () => {
  const list = [{ cmd: 'npm test\nmore', actor: 1, start: 100, end: 900, code: 2 }, { cmd: 'cd /work && offview status', actor: 2, start: 200, end: 300, code: 0 }, { cmd: '', actor: 1, start: 250, end: 400 },
    { cmd: 'serve', actor: 1, start: 50, end: 500, begun: true, code: 0 }, { cmd: 'watch', actor: 1, start: 600, end: null }];
  const events = commandEvents({ list }, { from: 100, to: 950, text: s => s.toUpperCase() });
  assert.deepEqual(events.map(e => [e.at, e.command, e.agent, e.state, e.code, e.text]), [
    [100, 1, 1, 'start', undefined, 'NPM TEST'], [200, 2, 2, 'start', undefined, 'OFFVIEW STATUS'], [250, 3, 1, 'start', undefined, undefined], [300, 2, 2, 'done', 0, 'OFFVIEW STATUS'],
    [400, 3, 1, 'ended', undefined, undefined], [500, 4, 1, 'done', 0, 'SERVE'], [600, 5, 1, 'start', undefined, 'WATCH'], [900, 1, 1, 'failed', 2, 'NPM TEST']]);
  assert.deepEqual(commandEvents({ list }, { from: 550, to: 700 }).map(e => e.command), [5]);
  assert.deepEqual(commandEvents(undefined), []);
});

test('long lines cost memory once, and a step back is still the same picture', async () => {
  const line = i => (i + ' ').repeat(700).slice(0, 2000) + '\n';
  const rows = Array.from({ length: 60 }, (_, i) => ({ op: 'out', run, ts: 1000 + i, n: i, z: z([[0, Array.from({ length: 30 }, (_, k) => line(i * 30 + k)).join('') + (i % 7 ? '' : '\x1b[5A\x1b[2Kwritten over\n\n\n\n\n')]]) }));
  const out = await new Output({ rows }).load(), at = {};
  for (let T = 1000; T < 1060; T += 9) at[T] = JSON.stringify(out.tail(T, 120));
  out.tail(1059, 120);
  assert.ok(out.snaps.length > 3 && out.snaps.length <= 16, String(out.snaps.length));
  for (const T of Object.keys(at).reverse()) assert.equal(JSON.stringify(out.tail(Number(T), 120)), at[T], T);
  const kept = new Set(out.snaps.flatMap(s => s.lines.lines));
  assert.ok(kept.size < out.snaps.length * 400 * .8, 'places share their lines: ' + kept.size);
});
