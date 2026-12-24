// Files the browser marks as an export job's (agent/jobs.mjs) go to the private work folder of the job that is running.
// With no job running they are refused, so a render that outlives its job leaves nothing. Everything else, such as a
// person's own export from the library window, is not touched.
import { createMediaStore, EXPORT_NAME, MEDIA_NAME } from './media-store.mjs';

const names = { test: name => (MEDIA_NAME.test(name) || EXPORT_NAME.test(name)) && !name.includes('/') };

const MAX_FILE = 4 * 1024 ** 3 - 1;   // what one entry of the ZIP it arrives in can hold

export function jobFiles() {
  let store = null;
  const none = createMediaStore({ names: { test: () => false } });
  return {
    stage(folder) {
      store?.abortAll();
      store = folder ? createMediaStore({ root: folder, names, maxTotalBytes: Infinity, maxFileBytes: MAX_FILE }) : null;
    },
    // true when the message was a job's
    take(m, toBrowser) {
      if (m?.type !== 'file' || m.target !== 'job') return false;
      (store || none).onBrowser(m, toBrowser);
      return true;
    },
  };
}
