(function (root) {
  const MAX_OMITTED_SCENES = 65536;
  const fields = ['omittedScenes', 'omittedDurationMs', 'timelineDurationMs'];
  const nonnegative = (n) => Number.isSafeInteger(n) && n >= 0;
  const reasons = new Set(['omitted-majority', 'privacy-checksum', 'source', 'unsupported', 'conflict',
    'window-hidden', 'window-paint-timeout', 'stale', 'user', 'offline', 'timeout']);

  function videoOmissions(value, required = false) {
    if (!value || !fields.some((k) => Object.hasOwn(value, k))) {
      return required ? null : { omittedScenes: [], omittedDurationMs: 0, timelineDurationMs: 0 };
    }
    if (!fields.every((k) => Object.hasOwn(value, k))) return null;
    const { omittedScenes: scenes, omittedDurationMs, timelineDurationMs } = value;
    if (!Array.isArray(scenes) || scenes.length > MAX_OMITTED_SCENES ||
        !nonnegative(omittedDurationMs) || !nonnegative(timelineDurationMs) || omittedDurationMs > timelineDurationMs) return null;
    let end = 0;
    let sum = 0;
    const omittedScenes = [];
    for (const scene of scenes) {
      if (!scene || !['tab', 'fromMs', 'toMs', 'durationMs'].every((k) => Object.hasOwn(scene, k))) return null;
      const { tab, fromMs, toMs, durationMs } = scene;
      if (!nonnegative(tab) || tab === 0 || !nonnegative(fromMs) || !nonnegative(toMs) ||
          fromMs < end || toMs <= fromMs || toMs > timelineDurationMs || durationMs !== toMs - fromMs) return null;
      end = toMs;
      sum += durationMs;
      omittedScenes.push({ tab, fromMs, toMs, durationMs });
    }
    if (sum !== omittedDurationMs) return null;
    return { omittedScenes, omittedDurationMs, timelineDurationMs };
  }

  function agentVideoDiagnostic(result, via) {
    const native = via === 'agent-native';
    const out = { kind: 'video', via: native ? via : 'agent-background', ...videoOmissions(result, !native) };
    if (reasons.has(result.reason)) out.reason = result.reason;
    if (result.delivery === 'viewer-requested') out.delivery = result.delivery;
    for (const k of ['frames', 'bytes']) if (nonnegative(result[k]) && result[k] > 0) out[k] = result[k];
    return out;
  }

  root.ABX = root.ABX || {};
  root.ABX.videoOmissions = videoOmissions;
  root.ABX.agentVideoDiagnostic = agentVideoDiagnostic;
})(typeof globalThis !== 'undefined' ? globalThis : self);
