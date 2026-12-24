import manifest from '../../extension/manifest.json' with { type: 'json' };
import { EXTENSION_ID } from '../../extension/agent/protocol.js';

export const workerURL = `chrome-extension://${EXTENSION_ID}/${manifest.background.service_worker}`;
