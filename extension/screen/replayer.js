// Screen lanes on the replay stage: a createReplayer for Stage that plays a lane (tab.kind 'screen') from its
// recorded video in IndexedDB and leaves every page tab to the page replayer. Local data only: IndexedDB, WebCodecs
// and a canvas, no blob: or remote URL, so it works under the offline replay content security policy.
import { ScreenLanePlayer } from './player.js';
import { openScreenDB } from './store.js';

let dbP = null;
export function screenDB() {
  if (!dbP) { dbP = openScreenDB(() => { dbP = null; }); dbP.catch(() => { dbP = null; }); }
  return dbP;
}

// sessionId: the recording's id; boxes(): the session's manual blur boxes (drawn into the lane's pixels);
// onUnreadable(error): frames could not be read from disk.
export function withScreenLanes(create, { sessionId, boxes, onUnreadable }) {
  return (tab, root, opts) => {
    if (tab.kind !== 'screen') return create(tab, root, opts);
    const p = new ScreenLanePlayer({ db: screenDB(), sessionId, lane: tab.screen, root, boxes, start: tab.start, onUnreadable });
    if (opts && opts.speed) p.speed = opts.speed;
    return p;
  };
}
