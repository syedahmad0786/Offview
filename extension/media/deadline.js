// A promise with a time limit and an abort signal, for every wait in the media page.
export function deadline(promise, signal, ms, message) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const abort = () => settle(reject, signal.reason);
    const timer = setTimeout(() => settle(reject, Object.assign(new Error(message), { name: 'TimeoutError' })), ms);
    const settle = (done, value) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); done(value); };
    signal?.addEventListener('abort', abort, { once: true });
    promise.then((value) => settle(resolve, value), (error) => settle(reject, error));
  });
}
