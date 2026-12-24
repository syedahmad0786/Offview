// One run of a slow reading at a time (pure). A caller that comes while one runs starts none of its own: it gets the
// next run, which starts when the running one has ended and is shared by everyone who came meanwhile. That run began
// after each of them asked, so nobody gets an answer older than the question; and however many ask, one runs and at
// most one waits.
export function oneAtATime(run) {
  let running = null, next = null;
  const start = () => {
    const p = Promise.resolve().then(run);
    const over = () => { if (running === p) running = null; };
    running = p;
    p.then(over, over);
    return p;
  };
  return () => {
    if (!running) return start();
    return next ||= running.then(() => {}, () => {}).then(() => { next = null; return start(); });
  };
}
