// The background renderer keeps the styles it read of a page from one picture to the next. After any change to the
// page its markup must equal the markup of a reader that kept nothing.
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';

const ext = path.resolve('extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--host-resolver-rules=MAP * ~NOTFOUND'] });
const html = (css = '') => `<!doctype html><style>body{font:14px sans-serif}.on{color:red;border:2px solid}.on + p{font-weight:700}.dark p{background:#222;color:#eee}li:nth-child(odd){background:#eee}
  .row{display:flex}.row>*{padding:4px}[data-kind=big]{font-size:22px}.dark ~ ul li{letter-spacing:2px}q::before{content:"»"}q.x::before{content:none}input:checked + label{color:green}.w{width:50%}.w>div{width:80%;margin:auto;padding:3%}${css}</style>
  <main><section id="a"><p>one <b>two</b> <q>three</q></p><p>four</p><div class="row"><span>five</span><i>six</i></div></section><ul>${'<li>item <em>x</em></li>'.repeat(9)}</ul>
  <input type="checkbox"><label>tick</label><div class="w"><div>wide<span> text</span></div></div><table><tr><td>a</td><td>b</td></tr></table>
  <svg width="300" height="120"><g>${Array.from({ length: 30 }, (_, i) => `<path d="M${i * 9} 5l5 9" stroke="#0${i % 9}a"/>`).join('')}<circle cx="9" cy="60" r="8"/></g><text x="5" y="100">label</text></svg></main>`;
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const tab = await ctx.newPage();
  await tab.goto(new URL('/settings.html', sw.url()).href);
  for (const [name, css] of [['ordinary rules', ''], ['rules that look at what an element holds', 'section:has(.on){outline:3px solid blue}p:empty{height:30px}main:has([data-kind=big]) h9, ul:has(> p){color:teal}.rr-block:empty{color:red}'],
    ['rules that look for an id or a state', 'main:has(#here) ul{color:maroon}main:has(input:disabled) p{letter-spacing:3px}'],
    ['rules about single attributes', 'path[d^="M1"] ~ circle{fill:lime}[style*=purple] + *{font-style:italic}[hidden] ~ p{color:navy}']]) {
    const seen = await tab.evaluate(async ({ html }) => {
      const { createSnapshotter } = await import('/core/dom-snapshot.js');
      const f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:600px;border:0';
      f.srcdoc = html;
      document.body.append(f);
      await new Promise(r => { f.onload = r; });
      const doc = f.contentDocument, kept = createSnapshotter({ host: document });
      let stamp = 0, seed = 7;
      const rnd = n => (seed = (seed * 48271) % 2147483647) % n;
      const render = (snap, styles) => {
        const xml = new DOMParser().parseFromString(snap.render(f, { width: 900, height: 600, cull: true, frame: () => ({ privacy: null, key: null, styles }) }).svg, 'image/svg+xml');
        const rules = new Map([...xml.querySelector('style').textContent.matchAll(/^\.([cp]\w+?)((?:::\w+)?)\{(.*)\}$/gm)].map(m => [m[1], m[2] + m[3]]));
        return [...xml.querySelectorAll('*')].map(e => [e.localName, ...[...e.attributes].map(a => (a.name === 'class' ? a.value.split(' ').map(c => rules.get(c) ?? '?' + c).join('|') : a.name + '=' + a.value)), e.childElementCount ? '' : e.textContent].join(' ')).filter(x => !x.startsWith('style '));
      };
      const pick = q => { const all = [...doc.querySelectorAll(q)]; return all[rnd(all.length)]; };
      const changes = {
        text: () => { const w = doc.createTreeWalker(doc.querySelector('main'), 4), all = []; while (w.nextNode()) all.push(w.currentNode); all[rnd(all.length)].data = 'word '.repeat(rnd(5)); },
        class: () => pick('main *').classList.toggle(['on', 'dark', 'x'][rnd(3)]),
        style: () => { const e = pick('main *'); e.style.cssText = ['', 'color:purple', 'font-size:19px;display:flex', 'width:120px'][rnd(4)]; },
        attribute: () => pick('main *').toggleAttribute('hidden'),
        kind: () => pick('p,span,li').setAttribute('data-kind', ['big', 'small'][rnd(2)]),
        add: () => { const e = doc.createElement('p'); e.textContent = 'new'; pick('section,ul,.row,.w').prepend(e); },
        remove: () => pick('p,li,span')?.remove(),
        move: () => pick('ul,section').append(pick('li,p')),
        shape: () => { const e = pick('path,circle'); e.setAttribute(e.localName === 'path' ? 'd' : 'cx', e.localName === 'path' ? 'M' + rnd(200) + ' 5l9 9' : rnd(200)); },
        fill: () => pick('path,circle,g').setAttribute('fill', ['red', 'none', 'blue'][rnd(3)]),
        id: () => { const old = doc.querySelector('#here'); if (old) old.removeAttribute('id'); else pick('main *').id = 'here'; },
        disable: () => doc.querySelector('input').toggleAttribute('disabled'),
        root: () => doc.documentElement.classList.toggle('rrweb-paused'),
        theme: () => doc.documentElement.classList.toggle('dark'),
        tick: () => { const e = doc.querySelector('input'); e.checked = !e.checked; stamp++; },
        rule: () => { doc.styleSheets[0].insertRule(`li{padding-left:${rnd(30)}px}`, doc.styleSheets[0].cssRules.length); stamp++; },
        sheet: () => { const e = doc.createElement('style'); e.textContent = `td{padding:${rnd(20)}px}`; doc.head.append(e); },
        animate: () => { const a = pick('p,li').animate([{ opacity: .2 }, { opacity: .9 }], { duration: 100, fill: 'both' }); a.pause(); a.currentTime = rnd(100); },
        still: () => {},
      };
      const names = Object.keys(changes), bad = [];
      let shown = 0;
      for (let i = 0; i < 260 && bad.length < 3; i++) {
        const done = [names[i % names.length], names[rnd(names.length)]].slice(0, 1 + rnd(2));
        for (const n of done) changes[n]();
        if (!doc.querySelector('p')) changes.add();
        const fresh = createSnapshotter({ host: document });
        const a = render(fresh), b = render(kept, stamp);
        fresh.close();
        shown = Math.max(shown, a.length);
        const at = a.findIndex((x, k) => x !== b[k]);
        if (at >= 0 || a.length !== b.length) bad.push({ i, done, a: a[at], b: b[at] });
      }
      kept.close(); f.remove();
      return { bad, shown };
    }, { html: html(css) });
    assert.deepEqual(seen.bad, [], name);
    assert.ok(seen.shown > 60);
    console.log('PASS 260 rounds of changes, with ' + name);
  }
  // a frame in a hidden place shows nothing, though its own document does not know that
  const drawn = await tab.evaluate(async () => {
    const { createSnapshotter } = await import('/core/dom-snapshot.js');
    const box = document.createElement('div'), f = document.createElement('iframe'), snap = createSnapshotter({ host: document });
    f.srcdoc = '<p>words of the page</p>';
    box.append(f);
    document.body.append(box);
    await new Promise(r => { f.onload = r; });
    const has = (visibility) => { box.style.visibility = visibility; return snap.render(box, { width: 400, height: 300, frame: () => ({ privacy: null, key: null }) }).svg.includes('words of the page'); };
    const seen = [has(''), has('hidden'), has('')];
    snap.close(); box.remove();
    return seen;
  });
  assert.deepEqual(drawn, [true, false, true]);
  console.log('PASS a hidden frame is left empty');
} finally { await ctx.close(); }
