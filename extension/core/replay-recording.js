const mimeType = 'video/webm;codecs=vp8';

export function verifiedReplay(stream, track, identity) {
  const handle = track?.getCaptureHandle?.();
  return stream.getTracks().length === 1 && stream.getTracks()[0] === track &&
    track?.kind === 'video' && track.readyState === 'live' && track.enabled && !track.muted &&
    track.getSettings().displaySurface === 'browser' &&
    handle?.origin === identity.origin && handle.handle === identity.handle;
}

export async function recordReplay({ take, prepare, play, duration }) {
  const devices = navigator.mediaDevices;
  if (!devices?.setCaptureHandleConfig || !devices.getDisplayMedia || !window.navigation ||
      !window.MediaRecorder?.isTypeSupported(mimeType)) throw new Error('Tab recording is unavailable in this browser.');
  const identity = { origin: location.origin, handle: crypto.randomUUID() };
  const url = location.href;
  const { signal } = take;
  const cancel = () => take.abort();
  const watch = (target, events) => {
    for (const event of events) target.addEventListener(event, cancel, { capture: true, signal });
  };
  watch(window, ['pagehide', 'visibilitychange', 'hashchange', 'popstate']);
  watch(window.navigation, ['navigate']);
  let stream, track, recorder, check, timeout, settle;
  const failure = new Error('Recording interrupted. No video saved.');
  const valid = () => !signal.aborted && !document.hidden && location.href === url &&
    verifiedReplay(stream, track, identity);
  try {
    devices.setCaptureHandleConfig({ handle: identity.handle, exposeOrigin: true, permittedOrigins: [identity.origin] });
    stream = await devices.getDisplayMedia({
      video: { displaySurface: 'browser', frameRate: { max: 15 } }, audio: false,
      preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude',
      monitorTypeSurfaces: 'exclude', systemAudio: 'exclude',
    });
    [track] = stream.getVideoTracks();
    if (!valid()) throw new Error('Could not verify this replay tab. No video saved.');
    watch(track, ['mute', 'ended', 'capturehandlechange']);
    watch(stream, ['addtrack', 'removetrack', 'inactive']);
    signal.addEventListener('abort', () => track.stop(), { once: true });
    check = setInterval(() => { if (!valid()) cancel(); }, 100);
    await prepare();
    if (!valid()) throw failure;
    watch(window, ['resize', 'scroll']);
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 6000000 });
    return await new Promise((resolve, reject) => {
      let complete = false, file;
      const fail = () => reject(failure);
      signal.addEventListener('abort', fail, { once: true });
      timeout = setTimeout(fail, duration + 10000);
      recorder.onerror = recorder.onpause = fail;
      recorder.ondataavailable = ({ data }) => {
        if (!complete || file || !data.size) return fail();
        file = data;
      };
      recorder.onstop = () => {
        if (!complete || !file || !valid()) return fail();
        resolve(file);
      };
      recorder.onstart = () => {
        if (!valid() || recorder.state !== 'recording') return fail();
        play(() => {
          settle = setTimeout(() => {
            if (recorder.state !== 'recording' || !valid()) return fail();
            complete = true;
            recorder.stop();
          }, 250);
        });
      };
      recorder.start();
    });
  } finally {
    clearInterval(check);
    clearTimeout(timeout);
    clearTimeout(settle);
    if (recorder?.state === 'recording') recorder.stop();
    stream?.getTracks().forEach(t => t.stop());
    devices.setCaptureHandleConfig({});
  }
}
