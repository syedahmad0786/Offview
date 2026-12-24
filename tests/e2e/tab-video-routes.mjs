// A web app with frames changes its address without loading a page. Its real video goes on, and an address that must not be pictured
// still stops it, also when the app only moves there.
//   node tests/e2e/tab-video-routes.mjs [--stock|--testing]
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { browsers, everyPicture, recording, site } from './tab-video-lib.mjs';

const page = `<!doctype html><title>App</title><style>body{margin:0;height:100vh;background:rgb(200,0,0)}</style>
  <script>addEventListener('go', e => { history.pushState({}, '', e.detail.path); document.body.style.background = e.detail.colour; });
  addEventListener('DOMContentLoaded', () => { for (const [src, sandbox] of [['/frame'], ['/part'], ['/part'], ['/part', 'allow-scripts']]) { const f = document.createElement('iframe'); f.width = 120; f.height = 60; if (sandbox) f.sandbox = sandbox; f.src = src; document.body.append(f); } });</script>`;
const pages = await site({ '/app': page, '/part': '<!doctype html><p>part</p>', '/frame': '<!doctype html><p>part</p><script>history.replaceState({}, "", "#here")</script>' });
for (const browser of browsers) {
  const r = await recording({ browser, settings: { exclusions: ['127.0.0.1/private'] } });
  try {
    const context = await r.connect(), app = context.pages()[0];
    await app.goto(pages.url + '/app');
    const go = async (path, colour) => {
      const at = Date.now();
      await app.evaluate(([p, c]) => dispatchEvent(new CustomEvent('go', { detail: { path: p, colour: c } })), [path, colour]);
      await delay(2500);
      return at;
    };
    await delay(2500);
    await go('/app/orders?page=2', 'rgb(0,200,0)');
    await go('/app/orders?page=2#row=7', 'rgb(0,0,200)');
    const hidden = await go('/private/salaries', 'rgb(200,0,200)');
    await go('/app/done', 'rgb(200,200,0)');
    const { library } = await r.stop();
    const seen = async (colour) => (await everyPicture(library, r.task.id, colour)).filter(p => p.hits > 2000);
    for (const colour of [[200, 0, 0], [0, 200, 0], [0, 0, 200], [200, 200, 0]]) assert.ok((await seen(colour)).length, 'a picture of the page while it was rgb(' + colour + ')');
    assert.equal((await seen([200, 0, 200])).length, 0, 'none of the address that is left out, ' + hidden);
    console.log('PASS real video goes on when an app changes its address', browser || 'stock');
  } finally { await r.close(); }
}
pages.close();
