import { fmtTime } from './core/format.js';

export function liveTimeline(canvas, labels, seek) {
  const ctx = canvas.getContext('2d');
  let start, duration, span, selection, lanes;
  function draw() {
    if (!lanes) return;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const dpr = devicePixelRatio;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.scale(dpr, dpr);
    const x = ms => Math.max(1, Math.min(w - 2, ms / span * w));
    ctx.font = '12px Inter, sans-serif';
    ctx.fillStyle = '#c4c3bb';
    const tick = span / (w > 700 ? 8 : w > 400 ? 4 : 2);
    for (let t = 0; t < span; t += tick) {
      ctx.fillText(fmtTime(t), x(t), 16);
      ctx.fillRect(x(t), 21, 1, 4);
    }
    lanes.forEach((rows, i) => {
      const y = 32 + i * 26;
      ctx.fillStyle = '#373733';
      ctx.fillRect(0, y, w, 18);
      ctx.fillStyle = '#484943';
      ctx.fillRect(0, y, x(duration), 18);
      ctx.fillStyle = ['#f5f1e9', '#b8baae', '#ff904f'][i];
      for (const row of rows) ctx.fillRect(x(row.ts - start) - 1, y + 3, 3, 12);
    });
    if (selection != null) {
      ctx.fillStyle = '#fffeee';
      ctx.fillRect(x(selection), 22, 1, h);
    }
    ctx.fillStyle = '#ff7a36';
    ctx.fillRect(x(duration), 22, 2, h);
    canvas.setAttribute('aria-valuemax', Math.floor(duration / 1000));
    canvas.setAttribute('aria-valuenow', Math.floor((selection ?? duration) / 1000));
    canvas.setAttribute('aria-valuetext', fmtTime(selection ?? duration));
  }
  function jump(ms) {
    if (lanes) seek(ms >= duration ? null : start + Math.max(ms, 0));
  }
  canvas.onclick = event => jump(event.offsetX / canvas.clientWidth * span);
  canvas.onkeydown = event => {
    const pos = selection ?? duration;
    const targets = { ArrowLeft: pos - 1000, ArrowRight: pos + 1000, Home: 0, End: duration };
    if (!Object.hasOwn(targets, event.key)) return;
    event.preventDefault();
    jump(targets[event.key]);
  };
  new ResizeObserver(draw).observe(canvas);
  return {
    set(from, turns, trace) {
      start = from;
      lanes = [turns, trace.data?.steps || [], trace.flags];
      labels.innerHTML = ['Chat', 'Steps', 'Problems'].map((name, i) =>
        `<div>${name}<span>${lanes[i].length}</span></div>`).join('');
    },
    tick(now, selected) {
      duration = Math.max(0, now - start);
      selection = selected == null ? null : selected - start;
      span = 16000;
      while (span < duration) span *= 2;
      draw();
    },
  };
}
