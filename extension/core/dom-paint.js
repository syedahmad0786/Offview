export async function probeDomPaint(signal) {
  const canvas = document.createElement('canvas');
  if (!canvas.requestPaint || !globalThis.CanvasRenderingContext2D?.prototype.drawElementImage) return { supported: false, reason: 'unavailable' };
  canvas.setAttribute('content', 'drawable');
  canvas.width = 100; canvas.height = 32;
  canvas.style.cssText = 'position:fixed;inset:0 auto auto 0;pointer-events:none;z-index:-1;width:100px;height:32px';
  const root = document.createElement('div');
  root.setAttribute('drawable', '');
  root.style.cssText = 'width:100px;height:32px;background:#f00;';
  const tile = document.createElement('iframe');
  tile.setAttribute('sandbox', 'allow-same-origin');
  tile.style.cssText = 'display:block;margin:0;border:0;width:64px;height:32px';
  tile.srcdoc = '<style>::highlight(abx-test){color:transparent!important;background-color:#d8d1c4!important}body{margin:0;background:#00ff00}span{color:red;font:24px/32px monospace}</style><span>MMMM</span>';
  let timer, frame, abort;
  try {
    const ready = new Promise(r => tile.onload = r);
    root.append(tile); canvas.append(root); document.body.append(canvas);
    const probe = async () => {
      await ready;
      signal?.throwIfAborted();
      const doc = tile.contentDocument, win = tile.contentWindow;
      if (!doc || !win) return { supported: false, reason: 'iframe' };
      const range = doc.createRange();
      range.selectNodeContents(doc.querySelector('span'));
      win.CSS.highlights.set('abx-test', new win.Highlight(range));
      await new Promise(r => frame = requestAnimationFrame(() => frame = requestAnimationFrame(r)));
      signal?.throwIfAborted();
      const g = canvas.getContext('2d', { willReadFrequently: true });
      g.drawElementImage(root, 0, 0, 100, 32);
      const at = x => [...g.getImageData(x, 14, 1, 1).data].slice(0, 3);
      const checksum = [at(10), at(62), at(90)].flat().map(v => v.toString(16).padStart(2, '0')).join('');
      return { supported: checksum === 'd8d1c400ff00ff0000', checksum };
    };
    const stop = new Promise(r => {
      const unavailable = reason => r({ supported: false, reason });
      abort = () => unavailable('cancelled');
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => unavailable('timeout'), 1200);
    });
    return await Promise.race([probe(), stop]);
  } catch (e) { return { supported: false, reason: e.name }; }
  finally {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    signal?.removeEventListener('abort', abort);
    canvas.onpaint = null; tile.onload = null; canvas.remove();
  }
}
