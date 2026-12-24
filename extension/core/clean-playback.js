const invalid = 'Choose an extracted Clean folder with its original index.json and page videos.';

export async function readCleanFolder(files) {
  const root = new Map();
  for (const file of files) {
    if (file.webkitRelativePath.split('/').length !== 2) continue;
    if (root.has(file.name)) throw new Error(invalid);
    root.set(file.name, file);
  }
  const index = root.get('index.json');
  if (!index || index.size > 1024 * 1024) throw new Error(invalid);
  let data;
  try { data = JSON.parse(await index.text()); } catch { throw new Error(invalid); }
  if (data?.format !== 'offview-clean' || ![1, 2].includes(data.version) || !Array.isArray(data.lanes) ||
      typeof data.recording !== 'string' || !data.recording.trim() || ![15, 30].includes(data.fps) ||
      data.width !== 1920 || data.height !== 1080) throw new Error(invalid);
  if (data.pageBlur !== 'on') throw new Error('Use a Clean export with page blur on.');
  const tabs = new Set(), pages = [];
  let origin;
  for (const [i, lane] of data.lanes.entries()) {
    if (lane?.kind === 'window') continue;
    const file = root.get(lane?.file);
    if (lane?.kind !== 'page' || lane.lane !== i + 1 || !Number.isInteger(lane.tabId) || tabs.has(lane.tabId) ||
        !file?.size || !/^lane-\d+-[a-z0-9-]+\.mp4$/.test(file.name) ||
        !file.name.startsWith(`lane-${String(i + 1).padStart(2, '0')}-`)) throw new Error(invalid);
    tabs.add(lane.tabId);
    const start = Date.parse(lane.start), end = Date.parse(lane.end);
    origin ??= start - lane.startMs;
    if (!Number.isFinite(start) || !Number.isFinite(end) || new Date(start).toISOString() !== lane.start ||
        !Number.isSafeInteger(lane.startMs) || !Number.isSafeInteger(lane.endMs) ||
        Math.abs(start - lane.startMs - origin) > 1 || Math.abs(end - lane.endMs - origin) > 1 ||
        new Date(end).toISOString() !== lane.end || end <= start || Math.abs(end - start - lane.durationMs) > 1 ||
        !Number.isSafeInteger(lane.durationMs) || !Number.isSafeInteger(lane.frames) || lane.frames < 1 ||
        lane.videoMs !== Math.round(lane.frames * 1000 / data.fps) ||
        Math.abs(lane.videoMs - lane.durationMs) > 500 / data.fps + 1) throw new Error(invalid);
    pages.push({ file, start, end, videoMs: lane.videoMs, lane: lane.lane });
  }
  if (!pages.length) throw new Error('Each folder needs at least one page video.');
  return { recording: data.recording, pages, fps: data.fps };
}

export function sharedPlayback(a, b) {
  if (a.recording === b.recording) throw new Error('Choose two different recordings.');
  const pages = [a, b].flatMap((folder, i) => folder.pages.map(p => ({ ...p, label: `${i ? 'B' : 'A'}${p.lane}` })));
  if (pages.length < 15 || pages.length > 20) throw new Error('Choose 15–20 page videos in total.');
  const start = Math.max(...pages.map(p => p.start));
  const end = Math.min(...pages.map(p => Math.min(p.end, p.start + p.videoMs)));
  if (end - start < 1000) throw new Error('All pages must overlap for at least one second.');
  return { duration: end - start, pages: pages.map(p => ({ ...p, offset: start - p.start })) };
}
