// Picture decoder for the background video renderer. This page is sandboxed (manifest "sandbox"): it has no
// extension APIs, no storage and no network, and the browser gives it a process of its own. The export frame sends
// the markup of one picture at a time; the picture comes back as a bitmap. Chromium keeps every decoded SVG image
// until its next full garbage collection, so the export frame replaces this page every few dozen pictures and the
// memory goes back with the process.
{
  const store = new Map(); // large strings that seldom change (fonts, a page's markup), sent once and named by number
  let canvas = null, g = null;
  addEventListener('message', (e) => {
    const port = e.ports[0];
    if (e.data !== 'abx-decoder' || !port || e.source !== parent) return;
    port.onmessage = async ({ data }) => {
      const { id, width, height, parts } = data;
      try {
        for (const [key, value] of data.store || []) store.set(key, value);
        let svg = '';
        const used = new Set();
        for (const p of parts) {
          if (typeof p === 'string') { svg += p; continue; }
          if (!store.has(p)) throw new Error('missing part');
          used.add(p);
          svg += store.get(p);
        }
        for (const key of store.keys()) if (!used.has(key)) store.delete(key);
        const img = new Image();
        // A data URL keeps the canvas readable (a blob URL with a foreignObject taints it). Only the characters a
        // URL would drop or read as syntax are escaped.
        img.src = 'data:image/svg+xml;charset=utf-8,' + svg.replace(/[%#\t\n\r]/g, ch => '%' + ch.charCodeAt(0).toString(16).padStart(2, '0'));
        await img.decode();
        if (!canvas || canvas.width !== width || canvas.height !== height) {
          canvas = new OffscreenCanvas(width, height);
          g = canvas.getContext('2d');
        }
        g.clearRect(0, 0, width, height);
        g.drawImage(img, 0, 0, width, height);
        const bitmap = canvas.transferToImageBitmap();
        port.postMessage({ id, bitmap }, [bitmap]);
      } catch (err) { port.postMessage({ id, error: true }); }
    };
    port.postMessage({ ready: true });
  });
}
