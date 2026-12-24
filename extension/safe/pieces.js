// How a file goes into this extension's own storage before the worker reads it: as numbered pieces in a folder named
// by a one-time token (safe/handover.js reads them back in order and checks the whole). A page of the extension
// that was given a file (a person's file chooser, or the library controller) copies it with copyIn. The browser
// reads the file from disk itself, so nothing of it travels as text.
export const AREA = 'handover-v1';
export const PIECE = 3 * 1024 * 1024;
export const pieceName = (n) => String(n).padStart(8, '0');

// -> { pieces, bytes }. An empty file is one empty piece.
export async function copyIn(file, token, piece = PIECE) {
  if (!/^[a-f0-9]{24}$/.test(String(token))) throw new Error('Bad transfer name.');
  const root = await navigator.storage.getDirectory();
  const area = await root.getDirectoryHandle(AREA, { create: true });
  const dir = await area.getDirectoryHandle('in-' + token, { create: true });
  let n = 0;
  for (let at = 0; at < file.size || !n; n++, at += piece) {
    const out = await (await dir.getFileHandle(pieceName(n), { create: true })).createWritable();
    try { await out.write(file.slice(at, at + piece)); await out.close(); } catch (e) { await out.abort().catch(() => {}); throw e; }
  }
  return { pieces: n, bytes: file.size };
}
