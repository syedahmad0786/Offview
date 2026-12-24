// Stands in for extension/screen/store.js in tests/tab-stream.test.js: a video database whose disk is full for a while.
export const state = { full: false, lanes: [], gops: [], calls: [] };
const full = () => Object.assign(new Error('The disk is full.'), { name: 'QuotaExceededError' });
export async function openScreenDB() { if (state.full) throw full(); return {}; }
export async function getLanes(db, sessionId) { state.calls.push('getLanes'); if (state.full) throw full(); return state.lanes.filter((l) => l.sessionId === sessionId); }
export async function putLane(db, lane) { state.calls.push('putLane'); if (state.full) throw full(); state.lanes.push({ ...lane }); }
export async function updateLane(db, sessionId, laneId, patch) { if (state.full) throw full(); const lane = state.lanes.find((l) => l.laneId === laneId); if (lane) Object.assign(lane, patch(lane)); }
export async function putGop(db, gop) { state.calls.push('putGop'); if (state.full) throw full(); if (gop.laneId === undefined) throw new Error('A group of pictures without its lane.'); state.gops.push(gop); }
