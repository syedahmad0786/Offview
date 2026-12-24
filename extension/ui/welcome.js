// The first page after install: the bundled sample, ready to open in Studio, beside the two ways to start (give an
// agent one line, or record by hand) and what Offview keeps and leaves out. The Library shows it until the person's
// first own recording (library.js renderWelcome).
import { AGENT_LINE, AGENT_LINE_NOTE, AGENT_LINE_NEEDS } from './agent-line.js';

// The sample is a real recording made by samples/task-sample.mjs with made-up pages on reserved .test hosts: one
// agent task with its conversation, two subagents and four tabs. It is a file in the extension until the person
// plays it; then it is imported once under this id, like any imported recording.
export const SAMPLE_ID = 'offview-sample-task';
export const SAMPLE_NAME = 'Sample: open a tea shop (made-up content)';
// The sample of an earlier version, which a person may still have: it is not their own recording either.
export const isSample = (id) => id === SAMPLE_ID || id === 'offview-sample';
const SAMPLE_FILE = 'samples/task-sample.json';
const SAMPLE_POSTER = 'samples/sample-poster.jpg';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// `code` in the shared sentences becomes <code>; everything else is text.
const words = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');

export function welcomeHtml({ icon, close }) {
  return '<section class="lb-welcome lb-first" aria-labelledby="welcome-h">' +
    '<div class="lb-sample">' +
      '<button type="button" class="lb-sample-play" data-act="sample-open" aria-describedby="sample-note">' +
        '<img src="' + SAMPLE_POSTER + '" alt="" width="1051" height="657">' +
        '<span class="lb-sample-go">' + icon('play', 20) + '<span>Play the sample in Studio</span></span>' +
      '</button>' +
      '<p class="lb-sample-note" id="sample-note"><span class="badge">' + icon('film', 12) + 'Sample with made-up content</span>' +
        '<span>One agent task with two subagents and four tabs, 1 minute 10 seconds. It is a real Offview recording that comes with the extension. Playing it adds it to your recordings; delete it like any other.</span></p>' +
      '<p class="lb-sample-status" id="sample-status" role="status" aria-live="polite"></p>' +
    '</div>' +
    '<div class="lb-first-text">' +
      '<h2 id="welcome-h">See what Offview makes from a task</h2>' +
      '<p class="lb-first-lead">The conversation, every tab and who did what on one clock, ready to replay, edit and export. Play the sample, then record your own.</p>' +
      '<div class="lb-way">' +
        '<h3>' + icon('bot', 16) + 'With an agent</h3>' +
        '<p>Give your agent this line. It records its own browser in the background.</p>' +
        '<div class="lb-line"><p id="agent-line">' + words(AGENT_LINE) + '</p>' +
          '<button type="button" class="btn btn-sm" data-act="copy-line">' + icon('copy', 14) + '<span>Copy</span></button></div>' +
        '<p class="lb-way-note">' + words(AGENT_LINE_NEEDS) + '</p>' +
        '<details class="lb-way-more"><summary>What this line does on your computer</summary><p>' + words(AGENT_LINE_NOTE) + '</p></details>' +
      '</div>' +
      '<div class="lb-way">' +
        '<h3>' + icon('circle-dot', 16) + 'By hand</h3>' +
        '<p>Click the Offview button in the toolbar to open the control panel, choose what to record and press Record. Stop from the same place; the replay opens here in Studio.</p>' +
        '<p class="lb-key-line"><span>Or start and stop from any tab:</span><span data-shortcut><kbd class="kbd">Alt</kbd><kbd class="kbd">Shift</kbd><kbd class="kbd">R</kbd></span></p>' +
      '</div>' +
      '<button type="button" class="lb-skip" data-act="welcome-skip">Hide this welcome</button>' +
    '</div>' +
    '<ul class="lb-facts">' +
      '<li>' + icon('shield-check', 16) + '<span>Offview stores recordings on this computer and uploads one only when you approve Render in cloud for it. Online replay can contact the original asset hosts.</span></li>' +
      '<li>' + icon('text-cursor-input', 16) + '<span>Typed text is recorded as it appears. Password fields and recognized card fields stay masked.</span></li>' +
      '<li>' + icon('eye-off', 16) + '<span>Names, emails and amounts can be blurred when you watch or export, and shown again.</span></li>' +
      '<li>' + icon('file-text', 16) + '<span>Source available: free to use, including at work and for clients.</span></li>' +
    '</ul>' +
    close + '</section>';
}

// Import the bundled sample once and return its id. A second press opens the same recording, and so does a press in
// a second Library tab at the same moment: the look and the import happen under one lock.
export const ensureSample = () => navigator.locks.request('offview-sample', importSample);
async function importSample() {
  const dbm = await import('../db.js');
  const db = await dbm.openDB();
  try {
    if (await dbm.get(db, 'sessions', SAMPLE_ID)) return SAMPLE_ID;
    const res = await fetch(chrome.runtime.getURL(SAMPLE_FILE));
    if (!res.ok) throw new Error('The sample file is missing from this install');
    const dump = await res.json();
    dump.session = Object.assign({}, dump.session, { id: SAMPLE_ID, name: SAMPLE_NAME });
    for (const list of [dump.tabs, dump.chunks, dump.steps]) for (const row of list || []) if (row && 'sessionId' in row) row.sessionId = SAMPLE_ID;
    return await dbm.importDump(db, dump);
  } finally { db.close(); }
}

export async function copyAgentLine(button) {
  const label = button.querySelector('span');
  try { await navigator.clipboard.writeText(AGENT_LINE); label.textContent = 'Copied'; }
  catch (e) { label.textContent = 'Select the line and copy it'; }
  setTimeout(() => { label.textContent = 'Copy'; }, 2400);
}
