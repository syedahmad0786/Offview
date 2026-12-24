// The Task view of a recording so long that Studio and its exports load it in parts: the same checks as task-view.mjs,
// with a copy of the extension in which a recording counts as long after 30 seconds and a part lasts 12.
import { shortParts } from './task-view-lib.mjs';

Object.assign(process.env, { ABX_EXT: shortParts(), IN_PARTS: '1' });
await import('./task-view.mjs');
