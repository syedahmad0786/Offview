// Paste in the Studio DevTools console for the dedicated Example Domain + clock recording only.
// Returns timings and fixture checks, not pixels, thumbnails, page text, or URLs.
(async () => {
  const s = globalThis.__abx;
  if (location.protocol !== 'chrome-extension:' || location.pathname !== '/viewer.html' || !s?.stage) {
    return { status: 'open-studio' };
  }
  const tabs = s.model?.tabs || [];
  const lane = tabs.find(t => t.kind === 'screen' && t.screen?.surface === 'window');
  const page = tabs.find(t => t.kind !== 'screen' && t.host === 'example.com');
  if (tabs.length !== 2 || !lane || !page) return { status: 'not-the-two-source-fixture' };
  if (s.playing) return { status: 'pause-first' };

  const T = s.T;
  const stop = performance.now() + 5000;
  const ms = (t) => Number.isFinite(t) ? Math.round(t - s.model.start) : null;
  const state = (t) => ({ tier: t?.tier || null, visible: !!t?.visible, card: !!t?.el?.classList.contains('is-card') });
  let videoTile, pageTile, r, web, doc, headingSeen;
  do {
    if (s.playing || s.T !== T) return { status: 'playhead-changed' };
    videoTile = s.stage.tiles.get(lane.tabId);
    pageTile = s.stage.tiles.get(page.tabId);
    r = videoTile?.r;
    web = pageTile?.r;
    doc = web?.iframe?.contentDocument;
    headingSeen = [...(doc?.querySelectorAll('h1') || [])].some(el => el.textContent.trim() === 'Example Domain');
    if (!s.replay?.pending && r?.settled() && Math.abs(r.drawnFor - T) < 1 && headingSeen &&
        pageTile.state === 'paused' && !pageTile.catchUp &&
        videoTile.visible && pageTile.visible && !state(videoTile).card && !state(pageTile).card) break;
    await new Promise(requestAnimationFrame);
  } while (performance.now() < stop);

  if (s.playing || s.T !== T) return { status: 'playhead-changed' };
  const videoReady = !!r?.settled() && Math.abs(r.drawnFor - T) < 1;
  let yellowPermille = null;
  if (videoReady && Number.isFinite(r.drawnT) && r.canvas.isConnected) {
    const { width, height } = r.canvas;
    const pixels = r.ctx.getImageData(0, 0, width, height).data;
    let yellow = 0, total = 0;
    for (let y = 2; y < height; y += 4) for (let x = 2; x < width; x += 4) {
      const i = 4 * (y * width + x);
      if (pixels[i] > 210 && pixels[i + 1] > 145 && pixels[i + 2] < 95) yellow++;
      total++;
    }
    yellowPermille = total ? Math.round(1000 * yellow / total) : 0;
  }

  return {
    status: 'sampled',
    mode: s.mode,
    playheadMs: ms(T),
    stageMs: ms(s.stage.T),
    screen: {
      ...state(videoTile), ready: videoReady, firstKeyframeMs: ms(r?.t0s?.[0]), laneEndMs: ms(lane.end),
      drawnForMs: ms(r?.drawnFor), frameMs: ms(r?.drawnT), masks: r?.boxesDrawn || 0,
      yellowPermille, yellowTarget: yellowPermille != null && yellowPermille >= 10,
    },
    page: {
      ...state(pageTile), documentReady: !!doc?.body, pending: !!(s.replay?.pending || pageTile?.state !== 'paused' || pageTile?.catchUp),
      lastEventMs: ms(page.end), replayMs: web ? ms(pageTile.tab.start + web.getCurrentTime()) : null,
      headingSeen,
    },
  };
})()
