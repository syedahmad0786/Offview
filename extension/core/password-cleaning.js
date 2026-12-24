// A password typed while recording is taken out of what was stored before it was typed, at the end (db.js). Until that
// is done the session row carries a plain note, session.cleaning. It says nothing about the password. The note stays
// when the cleaning cannot be done any more: the browser crashed, or what finds the password was dropped from memory.
export const UNFINISHED = 'A password was typed in this recording and its clean-up has not finished, so the recording may still show that password.';
export const PERSON_ONLY = 'Only the person can export it, from Studio or the Library, after reading this.';
// Final and still marked: nothing will clean it any more.
export const leftUnfinished = (session) => !!session?.cleaning && !!session.sourceRevision;
// The note is run:number, for the marks it waits for. After Stop two things are added: how many late batches came
// (run:number:2), written with each batch, and ':clean' once all that was stored up to that note was cleaned. A batch
// takes ':clean' away in the transaction that stores it, so the word never stands beside data nobody looked at. The
// crash file knows nothing of that cleaning (safe/store.js).
const DONE = ':clean';
export const isCleaned = (session) => !!session?.cleaning?.endsWith(DONE);
export const cleanedNote = (note) => note + DONE;
export const openNote = (note) => note.replace(/:clean$/, '');
export function lateNote(note) {
  const [run, number, late] = openNote(note).split(':');
  return number === undefined ? note : [run, number, Number(late || 0) + 1].join(':'); // 'lost' stays as it is
}
