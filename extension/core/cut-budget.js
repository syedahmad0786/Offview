// A walkthrough is not longer than what it shows. It shows one tab at a time, so tabs that were worked in at the same
// time come one after the other and would make it many times longer. Then the shots that matter most are kept, as many
// as fit: the same rule for the director's cut (core/story.js) and the cut as recorded (core/recorded-order.js). Pure.

const SHORT_MS = 45000; // a shorter recording may have a walkthrough of this length: its words have to be read
export const LEFT_MS = 2500;
const LONG_MS = 30 * 60 * 1000 - 10000;  // one video holds 30 minutes (core/edit-list.js EDIT_LIMITS)
export const mostMs = durationMs => Math.min(LONG_MS, Math.max(durationMs, SHORT_MS));
export const framesMs = ms => Math.ceil(ms * 15 / 1000) * 1000 / 15; // every clip and card has whole frames

// shots: [{ lane }] in time order. worked: the lanes in which something was clicked or typed. The order in which they
// matter: of every tab its last state, its first look, then the middle of the longest stretch not shown yet. Tabs
// that were worked in come first: some tabs seen well say more than all of them for a moment.
// must: lanes the person ticked by hand, before all others.
export function byWeight(shots, worked, must = []) {
  const tabs = new Map();
  for (const s of shots) tabs.set(s.lane, [...(tabs.get(s.lane) || []), s]);
  const queues = [...tabs].map(([lane, list]) => {
    const out = [list.at(-1), list[0]], open = [[0, list.length - 1]];
    for (let i = 0; i < open.length; i++) {
      const [a, b] = open[i], at = (a + b) >> 1;
      if (b - a > 1) { out.push(list[at]); open.push([a, at], [at, b]); }
    }
    return { must: must.includes(lane), worked: worked.has(lane), shots: [...new Set(out)] };
  });
  const out = new Set(), rounds = (of, from, to) => { for (let i = from; i < to; i++) for (const q of of) if (q.shots[i]) out.add(q.shots[i]); };
  rounds(queues.filter(q => q.must), 0, 1);
  rounds(queues.filter(q => q.worked), 0, 2);
  rounds(queues, 0, shots.length);
  return [...out];
}

// The most of `count` for which fits(n) holds; fits is true up to some number and false after it.
export function mostThatFit(count, fits) {
  let lo = 0, hi = count;
  while (lo < hi) { const n = (lo + hi + 1) >> 1; if (fits(n)) lo = n; else hi = n - 1; }
  return lo;
}

// What the picture and the answer say of the tabs that are not shown.
export function leftCard(lanes) {
  const sites = [...new Set(lanes.map(l => l.site).filter(Boolean))], more = sites.length - 4;
  return { title: lanes.length === 1 ? '1 more tab' : lanes.length + ' more tabs', text: sites.slice(0, 4).join(', ') + (more > 0 ? ' and ' + more + ' more' : ''), ms: LEFT_MS };
}
// talk: the cut also holds a conversation, whose messages may share cards.
export function leftNote(lanes, shown, all, tabs, talk = false) {
  return 'Shown one after the other, everything would take longer than the recording itself.' +
    (shown < all ? ' This walkthrough has ' + shown + ' of ' + all + ' moments.' : talk ? '' : ' This walkthrough has the start, the actions and the end of each tab.') +
    (talk ? ' Some messages in a row share a card; none is left out.' : '') +
    (lanes.length ? ' Not shown: ' + lanes.map(l => 'lane ' + l.lane + ' (' + (l.site || 'page') + ')').join(', ') + '.' : '') +
    (tabs > 1 ? ' The task video shows the tabs together.' : '');
}
