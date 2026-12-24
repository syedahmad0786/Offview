// Waits in the extension and in Node. ref: false: a wait that alone does not keep a Node process running.
export const delay = (ms, value, { ref = true } = {}) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms, value);
  if (!ref) timer.unref?.();
});
