// A tab's real pictures over its rebuilt page, and the words that say which of the two is on screen. The page keeps
// running underneath, so a gap in the pictures shows it at once. shown(tabId) is false while blur is on or the tab has something the person hid by hand: only a rebuilt
// page can be blurred, so no picture is drawn, read or kept then.
import { partAt, partLabel } from '../core/tab-video.js';
import { ScreenLanePlayer } from '../screen/player.js';
import { screenDB } from '../screen/replayer.js';

export function dropTabPicture(tile) {
  tile.picture?.destroy();
  tile.picture = null;
}

export function renderTabPicture(tile, T, { sessionId, shown, video = tile.tab.video, alone = false, unnamed = false, barred = () => false, db = screenDB }) {
  if (!video) return;
  const part = partAt(video, T);
  const picture = !!part && part.kind !== 'gap';
  const real = shown(tile.tab.tabId);
  // unnamed: a film whose maker says beside it which shots are real (agent/jobs.mjs)
  const label = unnamed ? '' : picture && !real ? 'Rebuilt page (with blur)' : partLabel(part);
  if (label && !tile.source) {
    tile.source = document.createElement('span');
    tile.source.className = 'tile-source';
    tile.screen.appendChild(tile.source);
  }
  if (label && tile.source.textContent !== label) {
    tile.source.textContent = label;
    tile.source.dataset.kind = picture && !real ? 'rebuilt' : part?.kind || 'rebuilt';
  }
  if (!real) return dropTabPicture(tile);
  if (!picture) {
    if (tile.picture) tile.picture.canvas.style.visibility = 'hidden';
    return;
  }
  if (tile.picture && tile.picture.lane !== video) dropTabPicture(tile); // the person excluded a page, or no longer does
  if (!tile.picture) {
    tile.picture = new ScreenLanePlayer({ db: db(), sessionId, lane: video, root: tile.cam });
    tile.picture.canvas.classList.add('tab-picture');
  }
  const p = tile.picture, { style } = p.canvas;
  if (p.want !== T) p.show(T);
  style.width = tile.vw + 'px';
  style.height = tile.vh + 'px';
  // the picture of the moment before stays until this one is drawn, unless there was a gap between the two
  const [a, b] = [Math.min(T, p.drawnFor ?? -Infinity), Math.max(T, p.drawnFor ?? Infinity)];
  // barred: a page that must not be shown. Just after a page change the newest picture can still be of the page before.
  // alone: the rebuilt page under it is hidden, with everything in that place that does not say otherwise.
  style.visibility = p.drawnT != null && !video.gaps.some((g) => g.from < b && g.to > a) && !barred(p.drawnT) ? alone ? 'visible' : '' : 'hidden';
}
