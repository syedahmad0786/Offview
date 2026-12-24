// The real toolbar popup of one browser window, driven over the DevTools protocol with trusted mouse input.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from './crash-safe-lib.mjs';

export async function toolbar(rig, { windowId = null, shots = process.argv[2] } = {}) {
  const cdp = await rig.browser.newCDPSession(rig.control);
  await rig.worker.evaluate(windowId => chrome.action.openPopup(windowId == null ? undefined : { windowId }), windowId);
  const target = await waitFor(async () => (await cdp.send('Target.getTargets')).targetInfos.find(t =>
    t.url === new URL('/popup.html', rig.worker.url()).href), 'toolbar');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId });
  let next = 0;
  function send(method, params) {
    const id = ++next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(method)), 5000);
      function response(msg) {
        const r = JSON.parse(msg.message);
        if (msg.sessionId !== sessionId || r.id !== id) return;
        clearTimeout(timer);
        cdp.off('Target.receivedMessageFromTarget', response);
        if (r.error || r.result.exceptionDetails) reject(new Error(method + ' failed'));
        else resolve(r.result);
      }
      cdp.on('Target.receivedMessageFromTarget', response);
      cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) }).catch(reject);
    });
  }
  const read = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
  await waitFor(() => read('document.body?.classList.contains("is-ready")'), 'toolbar ready');
  return {
    read,
    async click(text) {
      const point = await read(`(() => {
        const button = [...document.querySelectorAll('#choice-list button, [data-upgrade-dismiss]')].find(b => (b.ariaLabel || b.textContent) === ${JSON.stringify(text)});
        if (!button) return null;
        const { x, y, width, height } = button.getBoundingClientRect();
        return { x: x + width / 2, y: y + height / 2 };
      })()`);
      assert.ok(point, text);
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    },
    async shot(name) {
      if (shots) await writeFile(join(shots, name + '.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
    },
  };
}
