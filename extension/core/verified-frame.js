// Reuse is opt-in per output frame. A different document, source position,
// overlay or privacy revision invalidates the previously verified pixels.
export function sameVerifiedFrame(a, b) {
  return !!a && !!b && a.doc === b.doc && a.revision === b.revision &&
    a.scanner === b.scanner && a.privacy === b.privacy && a.full === b.full && a.enabled === b.enabled && a.event === b.event &&
    a.scene === b.scene && a.decoration === b.decoration;
}

export function watchReplayPaint(doc) {
  let revision = 0, staticMedia = false, mediaDirty = true;
  const dirty = () => { revision++; mediaDirty = true; };
  const mutations = records => {
    if (!records.length) return;
    if (records.every(m => m.type === 'attributes' && m.target === doc.documentElement && m.attributeName === 'class') &&
        records[0].oldValue === doc.documentElement.getAttribute('class')) return;
    dirty();
  };
  const obs = new MutationObserver(mutations);
  obs.observe(doc, { childList: true, characterData: true, attributes: true, attributeOldValue: true, subtree: true });
  doc.addEventListener('load', dirty, true);
  doc.addEventListener('scroll', dirty, true);
  return {
    inspect() {
      mutations(obs.takeRecords());
      if (mediaDirty) {
        const images = [...doc.images];
        staticMedia = !doc.querySelector('canvas, iframe, object, embed, animate, animateMotion, animateTransform, set, marquee') &&
          images.every(i => i.complete && (i.hasAttribute('data-abx-offline-image') || !i.currentSrc || /^data:image\/jpeg[;,]/i.test(i.currentSrc)));
        mediaDirty = false;
      }
      return staticMedia && [...doc.querySelectorAll('video')].every(v => !v.currentSrc && v.readyState === 0) &&
        doc.fonts.status === 'loaded' && !doc.getAnimations().some(a => a.playState === 'running' || a.pending)
        ? revision : null;
    },
    close() {
      obs.disconnect();
      doc.removeEventListener('load', dirty, true);
      doc.removeEventListener('scroll', dirty, true);
    },
  };
}
