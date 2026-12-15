import { parentPort } from 'node:worker_threads';
import { readCodingSession } from './coding-record.mjs';

parentPort.on('message', async request => {
  const result = await readCodingSession(request).catch(() => ({ ok: false, code: 'error' }));
  parentPort.postMessage({ type: 'coding-record', id: request.id, ...result });
});
