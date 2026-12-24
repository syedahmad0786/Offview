// The worker's offscreen document for background exports: it only holds the export frames (core/export-frames.js).
import { hostExportFrames } from './core/export-frames.js';

hostExportFrames();
chrome.runtime.sendMessage({ exportJob: 'host-ready' }).catch(() => {});
