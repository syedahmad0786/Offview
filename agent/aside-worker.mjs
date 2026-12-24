// Reads Aside's files beside the bridge, never in it (agent/aside-reader.mjs): a slow disk holds up no other command.
import { parentPort } from 'node:worker_threads';
import { createAsideRecorder } from './aside-record.mjs';

const recorder = createAsideRecorder({ keep: true, log: line => parentPort.postMessage({ log: line }) });
parentPort.on('message', async ({ id, request }) => {
  const reply = await recorder.run(request).catch(() => ({ ok: false, code: 'error', messages: [] }));
  parentPort.postMessage({ id, reply });
});
