export function observeStudioPaint({ signal, timeoutMs = 1500, view = window } = {}) {
  if (signal?.aborted) return Promise.resolve('cancelled');
  const doc = view.document;
  const visible = () => doc.visibilityState === 'visible';
  return new Promise(resolve => {
    let frame, timer, finished = false;
    const finish = result => {
      if (finished) return;
      finished = true;
      if (frame != null) view.cancelAnimationFrame(frame);
      view.clearTimeout(timer);
      doc.removeEventListener('visibilitychange', changed);
      signal?.removeEventListener('abort', abort);
      resolve(result);
    };
    const abort = () => finish('cancelled');
    const changed = () => {
      if (frame != null) view.cancelAnimationFrame(frame);
      frame = undefined;
      if (visible()) frame = view.requestAnimationFrame(() => {
        frame = undefined;
        if (visible()) finish('painted');
      });
    };
    doc.addEventListener('visibilitychange', changed);
    signal?.addEventListener('abort', abort, { once: true });
    timer = view.setTimeout(() => finish(visible() ? 'visible' : 'hidden'), timeoutMs);
    changed();
  });
}
