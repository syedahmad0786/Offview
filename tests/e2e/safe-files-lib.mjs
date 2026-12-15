// Reads every crash-safe recording file in the Origin Private File System, record by record, for tests that scan
// what is stored: pass it to page.evaluate on an extension page. Payloads are given as text (gunzipped when gzip).
export async function safeFilesInPage() {
  const { scan } = await import('/core/safe-format.js');
  const out = [];
  const text = async (u8) => {
    try { return await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'))).text(); } catch (e) { return new TextDecoder().decode(u8); }
  };
  const top = await navigator.storage.getDirectory();
  for await (const [area, root] of top.entries()) {
    if (root.kind !== 'directory') continue;
    const walk = async (dir, where) => {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === 'directory') { await walk(handle, where + '/' + name); continue; }
        const file = await handle.getFile();
        const read = async (o, l) => new Uint8Array(await file.slice(o, o + l).arrayBuffer());
        const records = [];
        const summary = await scan(read, file.size, async ({ header, payload }) => { records.push({ header, ...(payload && payload.length ? { text: await text(payload) } : {}) }); }, { skip: true })
          .catch(() => ({ damaged: true }));
        // a file in another format is kept whole, so nothing in this file system goes unread
        const entry = { dir: where, name, size: file.size, damaged: !!summary.damaged, records };
        if (!records.length && file.size) entry.raw = await text(new Uint8Array(await file.arrayBuffer()));
        out.push(entry);
      }
    };
    await walk(root, area);
  }
  return out;
}
