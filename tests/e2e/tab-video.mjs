// Tab video end to end, with no display, on installed Chrome and Chrome for Testing: what a rebuilt page cannot show is
// in the saved pictures, two tabs at one address keep their own, and nothing protected is ever stored.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { poll } from './agent-video-browser.mjs';
import { browsers, colours, everyPicture, ownRecording, recording, site } from './tab-video-lib.mjs';

const only = process.argv.find(a => a.startsWith('--only='))?.slice(7);
// --own: in a person's own browser, whose extension films the tab. Only the secrets and the rules.
const own = process.argv.includes('--own');
const SECRET = [255, 0, 255];
const near = (a, b, d = 45) => !!a && a.every((v, i) => Math.abs(v - b[i]) <= d);
const moving = '<div id=bar style="position:fixed;left:0;bottom:0;height:20px;background:#0a0;width:10px"></div><script>let w=0;setInterval(()=>{bar.style.width=(w=(w+7)%400)+"px"},50)</script>';
const page = (body, style = '') => `<!doctype html><title>Page</title><style>html,body{margin:0;background:#fff;height:100%}${style}</style>${body}`;
const secret = 'document.documentElement.style.background=document.body.style.background';

// Card fields without the autocomplete mark. The last one says nothing: it counts from the seventh digit on.
const CARD_FIELDS = [
  ['german', '<label>Kartennummer <input></label>', '4242424242424242'], ['german-expiry', '<label>Gültig bis <input></label>', '02/32'],
  ['arabic', '<label>رقم البطاقة <input></label>', '4242424242424242'], ['japanese-expiry', '<label>有効期限 <input></label>', '06/36'],
  ['expiry', '<label>Expiry (MM/YY) <input></label>', '11/29'], ['code', '<label>Security code <input></label>', '739'],
  ['beside', '<div>Card number</div><div><input></div>', '4242424242424242'], ['bare', '<div><input></div>', '4242424242424242'],
];
// The answer of a start, as a page may show it: whole, in pieces, over the rows of a terminal, or as it is written.
const ANSWER = JSON.stringify({ ok: true, address: 'ws://127.0.0.1:41000/' + 'a1b2c3d4'.repeat(8), token: '9f8e7d6c'.repeat(8), tokenEnv: 'OFFVIEW_TASK_TOKEN' });
const pages = await site({
  '/rich': page(`<canvas id=a width=300 height=200 style="position:absolute;left:0;top:0"></canvas>
    <canvas id=b width=300 height=200 style="position:absolute;left:320px;top:0"></canvas>
    <video id=v muted autoplay style="position:absolute;left:640px;top:0;width:300px;height:200px"></video>
    <iframe id=f style="position:absolute;left:960px;top:0;width:300px;height:200px;border:0"></iframe>
    <script>const x=a.getContext('2d');const gl=b.getContext('webgl');const s=document.createElement('canvas');s.width=300;s.height=200;const y=s.getContext('2d');
    window.gl=!!gl;let n=0;setInterval(()=>{n++;x.fillStyle='#0000ff';x.fillRect(0,0,300,200);x.fillStyle='#fff';x.fillRect(n%300,190,5,5);
    if(gl){gl.clearColor(0,n%2?.78:.8,0,1);gl.clear(gl.COLOR_BUFFER_BIT)}y.fillStyle='#ffcc00';y.fillRect(0,0,300,200);y.fillStyle='#fff';y.fillRect(n%300,190,5,5)},100);
    v.srcObject=s.captureStream(10);f.src='http://localhost:'+location.port+'/inner'</script>`),
  '/inner': page('', 'html,body{background:#00c8c8}'),
  // A frame of another site that changes, on a page that has nothing of its own but the frame, and beside other content.
  '/only-frame': `<!doctype html><title>Frame</title><iframe id=f style="position:absolute;left:0;top:0;width:600px;height:400px;border:0"></iframe><script>f.src='http://localhost:'+location.port+'/changing'</script>`,
  '/with-frame': page(`<h1 style="position:absolute;top:420px">Shop</h1><iframe id=f style="position:absolute;left:0;top:0;width:600px;height:400px;border:0"></iframe><script>f.src='http://localhost:'+location.port+'/changing'</script>`),
  '/changing': '<!doctype html><style>html{background:#00f}</style><script>let n=0;setInterval(()=>{document.documentElement.style.background=n++%2?"#00f":"#0a0"},300)</script>',
  '/same': page(moving + `<script>if(sessionStorage.c)document.body.style.background=sessionStorage.c</script>`),
  '/calm': page('<button id=b>Go</button>' + moving),
  '/ask': page(`<button style="width:120px;height:80px" onclick="this.textContent=confirm('Delete 14 orders?')?'deleted':'kept'">Delete</button>` + moving),
  '/password': page(`<input id=p type=password oninput="0"><script>window.show=on=>{p.type=on?'text':'password';${secret}=on?'#f0f':'#fff'}</script>` + moving),
  '/rebuilt-field': page(`<div id=h><input id=p type=password name=x1></div><script>window.show=on=>{const v=p.value;h.innerHTML=on?'<input id=p name=x2>':'<input id=p type=password name=x1>';p.value=v;${secret}=on?'#f0f':'#fff'}</script>` + moving),
  '/echo': page(`<input id=p type=password><p id=t>Account</p><script>window.show=on=>{t.textContent=on?'Your password is '+p.value+'.':'Account';${secret}=on?'#f0f':'#fff'}</script>` + moving),
  '/closed': page(`<x-login id=h></x-login><script>customElements.define('x-login',class extends HTMLElement{constructor(){super();const r=this.attachShadow({mode:'closed'});r.innerHTML='<input type=password>';this.f=r.firstChild}});
    window.show=on=>{h.f.value='hunter22';h.f.type=on?'text':'password';${secret}=on?'#f0f':'#fff'}</script>` + moving),
  '/card': page(`<label>Card number <input id=n autocomplete=cc-number oninput="${secret}=this.value?'#f0f':'#fff'"></label>` + moving),
  '/typing': page(`<input id=p type=password style="font-size:60px;color:#00f;width:900px"><br><input id=n style="font-size:60px;color:#00f;width:900px">` + moving),
  '/checkout': page(CARD_FIELDS.map(([id, html]) => html.replace('<input', `<input id=${id}`)).join('<br>') +
    `<script>for(const n of document.querySelectorAll('input'))n.oninput=()=>{${secret}=n.value.length>6||n.value&&n.id!=='bare'?'#f0f':'#fff'}</script>` + moving),
  '/answer': page(`<pre id=t>$ offview start</pre><textarea id=a rows=4 cols=60></textarea><script>const A=${JSON.stringify(ANSWER)},P=/a1b2c3d4a1b2c3d4|9f8e7d6c9f8e7d6c/;
    const colour=()=>{const s=t.textContent.replace(/\\n/g,'')+a.value;${secret}=P.test(s)?'#f0f':'#fff'};
    window.show=how=>{t.textContent='$ offview start ';a.value='';if(how==='whole')t.textContent+=A;if(how==='field')a.value=A;
      if(how==='pieces')for(const x of A.match(/"[^"]*"|[^"]+/g)){const s=document.createElement('span');s.textContent=x;t.append(s)}
      if(how==='rows')for(let i=0;i<A.length;i+=80){const d=document.createElement('div');d.textContent=A.slice(i,i+80);t.append(d)}
      if(how==='written'){let n=0;const w=setInterval(()=>{t.append(A.slice(n,n+=4));colour();if(n>=A.length)clearInterval(w)},15)}colour()}</script>` + moving),
  '/chat-answer': page(`<div style="height:300px"></div><pre id=t></pre><div style="height:3000px">sha256 ${'0badcafe'.repeat(8)}</div><script>t.textContent=${JSON.stringify(ANSWER)};
    const colour=()=>{const r=t.getBoundingClientRect();${secret}=r.bottom>0&&r.top<innerHeight?'#f0f':'#fff'};addEventListener('scroll',colour);scrollTo(0,1500);colour()</script>` + moving),
  // a chat pane that scrolls by itself: its text can be cut off while its place is still inside the window
  '/pane-answer': page(`<div id=s style="height:200px;margin-top:150px;overflow:auto;position:relative"><div style="height:900px"></div><pre id=t></pre><div style="height:900px"></div></div>
    <div style="height:20px;overflow:hidden"><div style="display:contents;position:relative"><span id=o></span></div></div><div style="position:relative;height:10px;overflow:hidden"><dialog id=d style="position:absolute;top:400px"></dialog></div><script>const A=${JSON.stringify(ANSWER)};t.textContent=A;
    const colour=()=>{const r=t.getBoundingClientRect(),b=s.getBoundingClientRect();${secret}=r.bottom>b.top&&r.top<b.bottom||o.textContent?'#f0f':'#fff'};s.addEventListener('scroll',colour);
    window.to=y=>{s.scrollTop=y};window.dialog=on=>{if(on){d.textContent=A;d.showModal();${secret}='#f0f'}else{d.close();d.textContent='';colour()}};window.out=how=>{o.textContent=how?A:'';o.style.cssText=how?'position:'+how+';top:500px;left:20px':'';colour()};to(650);colour()</script>` + moving),
  '/relabel': page(`<label><b id=l>Room</b> <input id=n></label><script>window.rename=()=>{l.textContent='Gültig bis';${secret}='#f0f'}</script>` + moving),
  '/script-card': page(`<input id=n name=cardnumber><script>window.blink=()=>{n.value='4242424242424242';${secret}='#f0f';setTimeout(()=>{n.value='';${secret}='#fff'},45)}</script>` + moving),
  '/pay': page(`<p>Checkout</p><iframe id=f src="" style="border:0;width:600px;height:300px"></iframe><script>f.src='http://localhost:'+location.port+'/pay-frame'</script>` + moving),
  '/pay-frame': page(`<input id=n name=cc-num autocomplete=cc-number oninput="${secret}=this.value?'#f0f':'#fff'">`),
  // A payment frame that loads out of sight, is shown and filled in for a moment, and is gone before anybody can ask it.
  '/flash': page(`<div id=h></div><script>window.load=()=>new Promise(r=>{const f=document.createElement('iframe');f.id='f';f.style.cssText='position:absolute;left:0;top:5000px;width:900px;height:600px;border:0';f.onload=r;f.src='http://localhost:'+location.port+'/flash-frame';h.replaceChildren(f)});
    window.flash=ms=>new Promise(r=>{f.style.top='0';f.contentWindow.postMessage('fill','*');setTimeout(()=>{f.remove();r()},ms)})</script>` + moving),
  '/flash-frame': page(`<input id=n name=cc-num autocomplete=cc-number><script>onmessage=()=>{n.value='4242424242424242';${secret}='#f0f'}</script>`),
  '/excluded': page('Private', 'html,body{background:#f0f}'),
  '/strict': page('Strict', 'html,body{background:#f0f}'),
  '/frames-excluded': page(`<iframe id=f style="border:0;width:600px;height:300px"></iframe><script>window.load=()=>{f.src='http://localhost:'+location.port+'/excluded'}</script>` + moving),
  '/leaving': page(`<input id=p type=text name=password value=hunter22>` + moving, 'html,body{background:#f0f}'),
  '/slow': page(`<script>const until=Date.now()+700;while(Date.now()<until);</script>` + moving),
  '/hidden-frames': page(`<iframe style="display:none" src="about:blank"></iframe><iframe width=0 height=0></iframe><iframe id=f style="position:absolute;top:5000px"></iframe><iframe style="display:none" id=g></iframe>
    <script>f.src=g.src='http://localhost:'+location.port+'/inner'</script>` + moving),
  '/no-page': page(`<iframe src="/nothing" marginwidth=0 marginheight=0></iframe><iframe style="display:none" src="/silent" marginwidth=0></iframe><iframe id=f src="/silent" style="border:0;width:600px;height:300px"></iframe><iframe style="display:none" src="/nothing"></iframe>
    <script>const d=f.contentDocument,first=d.documentElement,pink='position:fixed;inset:0;background:#f0f';window.show=how=>{
      if(how==='body'){d.body.innerHTML='<input value=hunter22>';d.body.style.background='#f0f'}
      if(how==='div'){const e=d.createElement('div');e.textContent='hunter22';e.style.cssText=pink;d.replaceChild(e,first)}
      if(how==='svg'){const e=d.createElementNS('http://www.w3.org/2000/svg','svg');e.style.cssText=pink;e.innerHTML='<text y="40">hunter22</text>';d.replaceChild(e,first)}
      if(how==='sheet'){const c=new f.contentWindow.CSSStyleSheet();c.replaceSync('body::before{content:"hunter22";'+pink+'}');d.adoptedStyleSheets=[c]}
      if(how==='shadow'){const e=d.createElement('body');e.attachShadow({mode:'open'}).innerHTML='<div style="'+pink+'">hunter22</div>';d.body.replaceWith(e)}
      if(how==='style')d.body.style.background='url("data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300"><rect width="600" height="300" fill="#f0f"/><text y="40">hunter22</text></svg>')+'")';
      const card='<input name=cardnumber value=4242424242424242>';
      if(how==='card in the body'){d.body.innerHTML=card;d.body.style.background='#f0f'}
      if(how==='card in place of the page'){const e=d.createElement('div');e.innerHTML=card;e.style.cssText=pink;d.replaceChild(e,first)}
      if(how==='card in a shadow root'){const e=d.createElement('body');e.attachShadow({mode:'open'}).innerHTML='<div style="'+pink+'">'+card+'</div>';d.body.replaceWith(e)}
      if(!how){d.adoptedStyleSheets=[];if(d.documentElement!==first)d.replaceChild(first,d.documentElement);const b=d.createElement('body');d.body.replaceWith(b)}}</script>` + moving),
  '/nothing': null,
  '/silent': false,
});
// Chrome draws WebGL in software only with this switch. Without it, a machine without a graphics card has no WebGL at all.
const software = exe => {
  const file = path.join(os.tmpdir(), 'chrome-webgl-' + process.pid + '-' + path.basename(exe));
  fs.writeFileSync(file, `#!/bin/sh\nexec "${exe}" --enable-unsafe-swiftshader "$@"\n`, { mode: 0o755 });
  return file;
};
const settings = { exclusions: ['localhost/excluded', '127.0.0.1/excluded'], strictSites: ['127.0.0.1/strict'] };

// The recorded tab shows pictures at some time in [from, to].
const pictured = (lane, from, to) => lane.parts.some(p => p.kind !== 'gap' && p.from < to && p.to > from) &&
  lane.groups.some(g => g.ts.some(t => t >= from && t <= to));

// What a failure needs to say about a tab: its parts, how many pictures, and what the keeper logged.
const about = (lane, r) => JSON.stringify({ kind: lane?.kind, frames: lane?.frames, parts: lane?.parts.map(x => [Math.round(x.from - lane.startedAt), Math.round((x.to ?? NaN) - lane.startedAt), x.kind, x.reason, x.fps]), logs: r.logs });

const tests = {
  async content(browser) {
    const wrapped = process.platform === 'linux' && software(browser || '/usr/bin/google-chrome-stable');
    for (const cpus of [4, 1]) {
      const r = await recording({ browser: wrapped || browser, cpus });
      try {
        const ctx = await r.connect();
        const p = ctx.pages()[0];
        await p.goto(pages.url + '/rich');
        const { tabId } = await poll(() => r.identity(p), 'page');
        await delay(cpus === 1 ? 5000 : 2500);
        const gl = await p.evaluate(() => window.gl);
        const at = Date.now();
        const end = await r.stop();
        const lane = end.video(tabId);
        assert.equal(lane.kind, cpus === 1 ? 'still' : 'tab', about(lane, r));
        assert.ok(lane.parts.some(x => x.kind === (cpus === 1 ? 'still' : 'video')));
        const y = 100 / lane.h * lane.w / 1280;
        const [canvas, webgl, video, frame] = await colours(end.library, r.task.id, lane.laneId, at, [150, 470, 790, 1110].map(x => [x / 1280, y]));
        assert.ok(near(canvas, [0, 0, 255]), 'canvas ' + canvas);
        assert.ok(near(video, [255, 204, 0]), 'video ' + video);
        assert.ok(near(frame, [0, 200, 200]), 'cross-site frame ' + frame);
        assert.ok(gl || !wrapped, 'WebGL is there');
        if (gl) assert.ok(near(webgl, [0, 200, 0]), 'WebGL ' + webgl);
        console.log(`  ${cpus === 1 ? 'stills' : 'video'}: canvas, video, cross-site frame${gl ? ', WebGL' : ' (this browser has no WebGL here)'}; ${lane.frames} pictures, ${lane.bytes} bytes`);
      } finally { await r.close(); }
    }
    const early = await recording({ browser: wrapped || browser, cpus: 1 });
    try {
      const p = (await early.connect()).pages()[0];
      await p.goto(pages.url + '/rich');
      const { tabId } = await poll(() => early.identity(p), 'page');
      await delay(600);
      const end = await early.stop();
      assert.ok(end.video(tabId)?.frames >= 1, 'a Stop before the first still takes one');
    } finally { await early.close(); }
    if (wrapped) fs.rmSync(wrapped);
  },

  async same(browser) {
    const r = await recording({ browser });
    try {
      const [one, two] = [await r.connect(), await r.connect()];
      const a = one.pages()[0], b = await two.newPage();
      const colour = (p, c) => p.evaluate(v => { sessionStorage.c = v; document.body.style.background = v; }, c);
      await Promise.all([a, b].map(p => p.goto(pages.url + '/same')));
      const [ia, ib] = [await poll(() => r.identity(a), 'page'), await poll(() => r.identity(b), 'page')];
      await Promise.all([colour(a, '#ff0000'), colour(b, '#0000ff')]);
      for (let i = 0; i < 4; i++) {
        await delay(500);
        await Promise.all([a, b].map(p => p.reload()));
        await Promise.all([a, b].map(p => p.mouse.click(30, 30)));
      }
      const shot = await a.screenshot();
      assert.ok(shot.length > 1000);
      await delay(700);
      const end = await r.stop();
      const red = await everyPicture(end.library, r.task.id, [255, 0, 0]), blue = await everyPicture(end.library, r.task.id, [0, 0, 255]);
      const count = (list, { tabId }) => list.filter(f => f.tabId === tabId && f.hits > 100).length;
      if (process.env.DEBUG) console.log(end.saved, end.lanes.map(l => [l.tabId, l.frames, l.parts.map(x => [x.kind, x.reason, Math.round(x.from - l.startedAt), Math.round(x.to - l.startedAt)].join(':'))]), red.filter(f => f.tabId === ia.tabId).map(f => f.hits).join(' '), '/', blue.filter(f => f.tabId === ib.tabId).map(f => f.hits).join(' '));
      assert.ok(count(red, ia) > 15 && count(blue, ib) > 15);
      assert.equal(count(red, ib), 0);
      assert.equal(count(blue, ia), 0);
      assert.ok(end.video(ia.tabId).parts.at(-1).kind !== 'gap');
      console.log(`  same address: ${count(red, ia)} and ${count(blue, ib)} pictures, none swapped, video goes on after a screenshot`);
    } finally { await r.close(); }
  },

  // A new tab that goes at once to a page with a frame of another site, as an agent opens them. Offview used to ask
  // Chrome to attach it to every frame automatically, and that request could end the agent's own session on a frame
  // that was just starting: the frame then never loaded and the page's load never came (7 of 40 tabs on this page).
  async newtabs(browser) {
    const r = await recording({ browser, cpus: 2 });
    try {
      const ctx = await r.connect();
      const hung = [];
      let last;
      for (let i = 0; i < 40; i++) {
        if (last) await last.close();
        last = await ctx.newPage();
        await last.goto(pages.url + '/with-frame?' + i, { timeout: 8000 }).catch(() => hung.push(i));
      }
      assert.deepEqual(hung, [], 'tabs whose page did not finish loading');
      // and the frame is still followed: the last tab's pictures show what is in it
      const { tabId } = await poll(() => r.identity(last), 'page');
      await delay(2500);
      const end = await r.stop();
      const lane = end.video(tabId);
      assert.ok(lane?.frames > 0 && lane.parts.some(x => x.kind !== 'gap'), about(lane, r));
    } finally { await r.close(); }
    console.log('  40 new tabs each went to a page with a frame of another site, and every one finished loading');
  },

  async modes(browser) {
    for (const mode of ['all', 'off']) {
      const r = await recording({ browser, mode, cpus: 2 });
      try {
        const ctx = await r.connect();
        const tabs = [ctx.pages()[0], await ctx.newPage(), await ctx.newPage(), await ctx.newPage()];
        await Promise.all(tabs.map(p => p.goto(pages.url + '/calm')));
        await delay(2500);
        const end = await r.stop();
        assert.equal(end.data.tabs.filter(t => t.status === 'live').length >= 4, true);
        if (mode === 'off') assert.deepEqual(end.lanes, []);
        else assert.deepEqual(end.lanes.map(l => [l.kind, l.frames > 8]), Array(4).fill(['tab', true]));
      } finally { await r.close(); }
    }
    console.log('  --video all records four tabs live on two processors, --video off none');
  },

  async kept(browser) {
    const r = await recording({ browser });
    let after;
    try {
      const ctx = await r.connect();
      const p = ctx.pages()[0];
      await p.goto(pages.url + '/calm');
      await p.click('#b');
      await delay(5000);
      after = await r.crash();
      const [lane] = after.lanes;
      assert.deepEqual([lane.endReason, lane.parts.at(-1).kind], ['interrupted', 'video']);
      assert.ok(lane.frames > 15 && lane.groups.length, 'pictures saved before the crash: ' + lane.frames);
      assert.ok((await everyPicture(after.library, r.task.id, [0, 170, 0])).length === lane.groups.reduce((n, g) => n + g.n, 0));
    } finally { await after?.close(); await r.close(); }

    const t = await recording({ browser });
    try {
      const ctx = await t.connect();
      const used = ctx.pages()[0], idle = await ctx.newPage();
      await used.goto(pages.url + '/calm');
      await idle.goto(pages.url + '/rich');
      const [a, b] = [await poll(() => t.identity(used), 'page'), await poll(() => t.identity(idle), 'page')];
      await used.click('#b');
      await delay(4000);
      const end = await t.stop();
      assert.deepEqual(end.lanes.map(l => l.tabId).sort(), [a.tabId, b.tabId].sort());
      const trim = args => end.library.evaluate(`chrome.runtime.sendMessage({ cmd: 'session.trim', id: '${t.task.id}', ...${JSON.stringify(args)} })`);
      const dropped = await trim({ dropIdleTabs: true });
      assert.deepEqual(dropped.droppedTabs, [b.tabId], JSON.stringify(dropped));
      const left = await t.lanes(end.library);
      assert.deepEqual(left.map(l => l.tabId), [a.tabId], 'the pictures of a dropped tab go with it');
      const bytes = await end.library.evaluate(`import('./screen/store.js').then(async s => s.countSessionScreens(await s.openScreenDB(), '${t.task.id}'))`);
      assert.equal(bytes, 1 + left[0].groups.length);
      console.log('  pictures survive a crash of the browser and leave with their tab');
    } finally { await t.close(); }
  },

  // A frame of another site moves in the pictures as it does in a normal screenshot, also when nothing else does.
  async frames(browser) {
    const blue = [0, 0, 255], green = [0, 170, 0];
    for (const route of ['/only-frame', '/with-frame']) for (const behind of [false, true]) {
      const r = await recording({ browser });
      try {
        const ctx = await r.connect();
        const p = ctx.pages()[0];
        await p.goto(pages.url + route);
        const { tabId } = await poll(() => r.identity(p), 'recorded page');
        if (behind) {
          const other = await ctx.newPage();
          await other.goto(pages.url + '/calm');
          await other.bringToFront();
          r.video.acted(await r.targetOf(p));
        }
        await delay(1500);
        const from = Date.now();
        await delay(3000);
        const to = Date.now();
        const end = await r.stop();
        const [b, g] = [await everyPicture(end.library, r.task.id, blue), await everyPicture(end.library, r.task.id, green)];
        const seen = b.map((f, i) => ({ ...f, colour: f.hits > g[i].hits ? 'blue' : 'green', part: Math.max(f.hits, g[i].hits) })).filter(f => f.tabId === tabId && f.ts >= from && f.ts <= to);
        const changes = seen.filter((f, i) => i && f.colour !== seen[i - 1].colour).length;
        assert.ok(seen.every(f => f.part > 2000), 'the frame is in every picture');
        assert.ok(changes >= 6, `${route}${behind ? ' behind another tab' : ''}: the frame changed ${changes} times in ${seen.length} pictures; ` + about(end.video(tabId), r));
        console.log(`  frames: ${route}${behind ? ' behind another tab' : ''}: ${changes} changes in ${seen.length} pictures`);
      } finally { await r.close(); }
    }
  },
  // The first picture of a graphics card's encoder can take two seconds: what came meanwhile is saved too.
  async start(browser) {
    const r = await recording({ browser });
    try {
      await r.slowEncoder(1800);
      const ctx = await r.connect();
      const p = ctx.pages()[0];
      await p.goto(pages.url + '/calm');
      const from = Date.now();
      const { tabId } = await poll(() => r.identity(p), 'recorded page');
      await delay(4000);
      const end = await r.stop();
      assert.ok(end.saved.encoderMs > 0, 'the encoder was started before a tab needed it: ' + JSON.stringify(end.saved));
      const lane = end.video(tabId), early = lane?.groups.flatMap(g => g.ts).filter(t => t < from + 1700).length;
      assert.ok(early >= 8, `${early} pictures from before the encoder was ready; ` + about(lane, r));
      console.log(`  start: ${early} pictures kept while the encoder took 1.8 s to start`);
    } finally { await r.close(); }
  },
  // Something the encoder page asks for never answers (a graphics process that hangs): the tab goes on with its next
  // pictures, and Stop does not wait for it.
  async stuck(browser) {
    const r = await recording({ browser });
    try {
      const ctx = await r.connect();
      const p = ctx.pages()[0];
      await p.goto(pages.url + '/calm');
      const { tabId } = await poll(() => r.identity(p), 'recorded page');
      await delay(2500);
      const holes = [];
      for (const [what, hang] of [['a picture that is never decoded', "const { decode } = ImageDecoder.prototype; let n = 0; ImageDecoder.prototype.decode = function (...a) { return n++ ? decode.apply(this, a) : new Promise(() => {}); }"],
        ['a codec that never says whether it is there', "const ask = VideoEncoder.isConfigSupported; let n = 0; VideoEncoder.isConfigSupported = (...a) => n++ ? ask.apply(VideoEncoder, a) : new Promise(() => {}); offviewTabStream.leave({ tabId: " + tabId + ", at: Date.now() })"]]) {
        await r.inEncoder('{ ' + hang + ' }');
        holes.push({ what, at: Date.now() });
        await delay(9000);
      }
      await r.inEncoder('ImageDecoder.prototype.decode = () => new Promise(() => {}); 1');
      await delay(1500);
      const at = Date.now(), end = await r.stop(), took = Date.now() - at;
      const lane = end.video(tabId), ts = lane?.groups.flatMap(g => g.ts) || [];
      console.log('  Stop took', took, 'ms with a picture that is never decoded');
      for (const { what, at } of holes) {
        const after = ts.filter(t => t > at + 1000 && t < at + 9000);
        console.log(`  ${what}: ${after.length} pictures in the nine seconds after it, the first after ${Math.round(after[0] - at)} ms`);
        assert.ok(after.length > 10, what + ': the tab has video again; ' + about(lane, r));
      }
      assert.ok(took < 12000);
      assert.equal(lane.state, 'ended');
    } finally { await r.close(); }
  },
  // Ordinary typed text is in the picture of a tab nobody looks at; a password is there as the browser's own dots.
  async typing(browser) {
    const r = await recording({ browser });
    try {
      const ctx = await r.connect();
      const p = ctx.pages()[0];
      await p.goto(pages.url + '/typing');
      const { tabId } = await poll(() => r.identity(p), 'recorded page');
      await delay(1000);
      const before = Date.now();
      await p.click('#n');
      await p.keyboard.type('MMMMMMMM', { delay: 60 });
      const from = Date.now() + 300;
      await delay(1500);
      const to = Date.now();
      await p.click('#p');
      await p.keyboard.type('hunter22', { delay: 60 });
      const dots = Date.now() + 300;
      await delay(1500);
      const end = await r.stop();
      const all = await everyPicture(end.library, r.task.id, [0, 0, 255]);
      const share = (a, b) => all.filter(f => f.ts >= a && f.ts <= b).map(f => f.hits);
      const [empty, typed, masked] = [share(0, before), share(from, to), share(dots, Infinity)];
      assert.ok(empty.length && empty.every(n => n === 0), 'nothing typed yet ' + empty);
      assert.ok(typed.length && typed.every(n => n > 20), 'typed text in every picture ' + typed);
      assert.ok(masked.length, 'pictures go on while a masked password is there');
      assert.ok(!end.video(tabId).parts.some(x => x.reason === 'password' || x.reason === 'card'));
      console.log(`  typing: ordinary text in all ${typed.length} pictures after it was typed; ${masked.length} pictures with the password as dots`);
    } finally { await r.close(); }
  },
  // Only with --own: a frame that cannot answer, here one no extension may script, keeps every picture of its page away.
  // One whose address failed shows only the browser's error page, and does not.
  async mute() {
    const r = await ownRecording();
    try {
      const [p] = (await r.connect()).pages(), { tabId } = await r.identity();
      await p.goto(pages.url + '/calm');
      await delay(1500);
      const frame = src => p.evaluate(s => { const f = document.createElement('iframe'); f.src = s; document.body.append(f); }, src);
      await frame('http://127.0.0.1:1/');
      await delay(500);
      const failed = Date.now();
      await delay(2500);
      await frame('https://chromewebstore.google.com/');
      await delay(500);
      const from = Date.now();
      await delay(6000);
      const until = Date.now();
      await p.goto(pages.url + '/calm');
      await delay(8000); // Chrome also ends the debugging of such a page; Offview asks again after five seconds
      const lane = (await r.stop()).video(tabId), taken = lane.groups.flatMap(g => g.ts);
      assert.deepEqual(taken.filter(t => t > from && t < until), [], about(lane, r));
      assert.ok(lane.parts.some(x => x.kind === 'gap' && /^(unconfirmed|refused)$/.test(x.reason) && x.to - x.from > 2000), 'and a named gap: ' + about(lane, r));
      assert.ok(taken.some(t => t > failed + 500 && t < failed + 2500), 'pictures beside a frame that failed: ' + about(lane, r));
      assert.ok(taken.some(t => t < from) && taken.some(t => t > until), 'pictures before and on the next page: ' + about(lane, r));
      console.log('  a page with a frame that cannot answer has no pictures, a named gap, and video again on the next page');
    } finally { await r.close(); }
  },
  // Only with --own: filming leaves the agent's own connection to the tab alone. Frames of other sites that start while
  // the tab is filmed finish loading, and a dialog the first click opens can be answered.
  async beside() {
    const r = await ownRecording();
    try {
      const [p] = (await r.connect()).pages(), { tabId } = await r.identity(), hung = [];
      await p.goto(pages.url + '/calm');
      await delay(1500);
      for (let i = 0; i < 40; i++) await p.goto(pages.url + '/with-frame?' + i, { timeout: 8000 }).catch(() => hung.push(i));
      assert.deepEqual(hung, [], 'pages that did not finish loading');
      const from = Date.now();
      await delay(3000);
      const until = Date.now();
      for (const [answer, says] of [['accept', 'deleted'], ['dismiss', 'kept']]) {
        if (answer === 'accept') { await p.goto(pages.url + '/ask'); await delay(1000); } // here nothing holds an input back until the page is recorded
        p.once('dialog', dialog => setTimeout(() => dialog[answer]().catch(() => {}), 500));
        const began = Date.now();
        await p.mouse.click(30, 30);
        await poll(async () => await p.textContent('button') === says, 'the dialog to be answered');
        assert.ok(Date.now() - began < 5000, 'the click waits for nothing but the dialog');
      }
      const again = Date.now();
      await delay(3000);
      const end = await r.stop(), lane = end.video(tabId), taken = lane.groups.flatMap(g => g.ts);
      assert.ok(taken.filter(t => t > from && t < until).length > 3, 'and the frame is filmed: ' + about(lane, r));
      assert.ok(taken.some(t => t > again - 200), 'video goes on after a dialog: ' + about(lane, r));
      assert.equal(end.data.steps.filter(s => s.kind === 'click').length, 2, 'both clicks');
      console.log('  40 pages with a frame of another site finished loading while filmed, and a dialog was answered');
    } finally { await r.close(); }
  },
  // Only with --own: the question in the panel, answered while an agent records, and the switch in Settings.
  async asked() {
    const r = await ownRecording({ asked: false });
    try {
      const [p] = (await r.connect()).pages(), { tabId } = await r.identity();
      await p.goto(pages.url + '/calm');
      await delay(1500);
      assert.match(r.task.filmNote, /asks the person once/);
      const status = await r.command('cmd=status');
      assert.deepEqual([status.recordingAlert, status.tabVideoLost, status.filmNote], [undefined, undefined, undefined], 'Start says it once, and it is no alert');
      const panel = await r.own('popup.html');
      await panel.waitForSelector('#film-question');
      if (process.env.SHOTS) { await panel.setViewportSize({ width: 400, height: 600 }); await delay(700); await panel.screenshot({ path: process.env.SHOTS + '/film-question.png' }); }
      const yes = Date.now();
      await panel.click('[data-film="yes"]');
      await panel.waitForSelector('#film-question', { state: 'detached' });
      await p.evaluate(() => history.pushState({}, '', '/calm-moved'));
      await delay(3000);
      assert.equal((await r.command('cmd=status')).tabVideoLost, undefined);
      const settings = await r.own('settings.html#agent');
      const toggle = settings.locator('#tab-video');
      await settings.waitForFunction(() => document.querySelector('#tab-video').checked);
      if (process.env.SHOTS) { await settings.locator('label[for="tab-video"]').scrollIntoViewIfNeeded(); await settings.screenshot({ path: process.env.SHOTS + '/film-setting.png' }); }
      const off = Date.now();
      await toggle.evaluate(e => e.click());
      await delay(1500);
      const lane = (await r.stop()).video(tabId), film = lane.groups.flatMap(g => g.ts);
      assert.ok(film.length > 10 && film.every(t => t >= yes && t <= off + 500), 'pictures only between the yes and the switch: ' + about(lane, r));
      assert.deepEqual([lane.parts.at(-1).kind, lane.parts.at(-1).reason], ['gap', 'off']);
      console.log(`  asked once in the panel: ${film.length} pictures after the yes, also after the page changed its address; none after the switch`);
    } finally { await r.close(); }
  },
  // Only with --own: the page answered for a recording that may film it, and then belongs to one that may not.
  async stricter() {
    const r = await ownRecording({ others: ['strict=true', ''] });
    try {
      const [p] = (await r.connect()).pages(), { tabId } = await r.identity();
      await p.goto(pages.url + '/calm');
      await delay(3000);
      const first = (await r.stop()).video(tabId);
      assert.ok(first.frames > 3, 'the first recording has pictures: ' + about(first, r));
      await delay(3000);
      const second = (await r.stop()).video(tabId);
      assert.equal(second.frames, 0, 'none in the Strict one');
      assert.equal(second.parts.at(-1).reason, 'strict');
      await delay(3000);
      const third = (await r.stop()).video(tabId);
      assert.ok(third.frames > 3, 'and pictures again after it: ' + about(third, r));
      console.log('  a Strict recording of a page filmed before has no picture');
    } finally { await r.close(); }
  },

  async secrets(browser) {
    const r = await (own ? ownRecording : recording)({ browser, settings });
    try {
      const ctx = await r.connect();
      const p = ctx.pages()[0];
      const seen = [];
      const { tabId } = await (async () => { await p.goto(pages.url + '/calm'); return poll(() => r.identity(p), 'recorded page'); })();
      const phase = async (name, act, picturesExpected = false) => {
        const from = Date.now();
        await act();
        seen.push({ name, from, to: Date.now(), picturesExpected });
      };
      const calm = (name, ms = 1200) => phase(name, () => delay(ms), true);
      const typed = async (selector, text) => { await p.click(selector); await p.keyboard.type(text, { delay: 15 }); };

      for (const [route, password] of [['/password', 'hunter22'], ['/rebuilt-field', 'h7nt'], ['/echo', 'hunter22'], ['/echo', 'h7nt3']]) {
        await p.goto(pages.url + route);
        await typed('#p', password);
        await calm(route + ' masked');
        for (let i = 0; i < 3; i++) {
          await phase(route + ' shown', async () => { await p.evaluate(() => show(true)); await delay(700); });
          await p.evaluate(() => show(false));
          await delay(100 * i);
        }
        await calm(route + ' masked again');
      }
      await p.goto(pages.url + '/closed');
      await calm('shadow masked');
      await phase('shadow shown', async () => { await p.evaluate(() => show(true)); await delay(700); });
      await p.evaluate(() => show(false));

      await p.goto(pages.url + '/card');
      await calm('card empty');
      await phase('card typed', async () => { await p.click('#n'); await p.keyboard.type('4242424242424242', { delay: 40 }); await delay(400); });
      await p.fill('#n', '');
      await calm('card emptied');

      await p.goto(pages.url + '/checkout');
      await calm('checkout empty');
      for (const [id, , value] of CARD_FIELDS) {
        await phase('checkout ' + id, async () => { await p.click('#' + id); await p.keyboard.type(value, { delay: 40 }); await p.keyboard.press('Tab'); await delay(400); });
        await p.fill('#' + id, '');
        await calm('checkout emptied ' + id);
      }

      await p.goto(pages.url + '/answer');
      await calm('before a start');
      for (const how of ['whole', 'pieces', 'rows', 'written', 'field']) {
        await phase('answer of a start, ' + how, async () => { await p.evaluate(h => show(h), how); await delay(1300); });
        await p.evaluate(() => show());
        await calm('answer of a start gone, ' + how);
      }
      await p.goto(pages.url + '/chat-answer');
      await calm('answer of a start scrolled away');
      for (let i = 0; i < 3; i++) {
        await phase('answer of a start scrolled in', async () => { await p.evaluate(() => scrollTo(0, 200)); await delay(300 + 300 * i); });
        await p.evaluate(() => scrollTo(0, 1500));
        await calm('answer of a start scrolled away again');
      }

      await p.goto(pages.url + '/pane-answer');
      await calm('answer below the visible part of its pane');
      for (const [away, name] of [[1150, 'above'], [650, 'below']]) {
        await phase('answer scrolled into its pane', async () => { await p.evaluate(() => to(850)); await delay(500); });
        await p.evaluate(y => to(y), away);
        await calm('answer ' + name + ' the visible part of its pane again');
      }
      await phase('answer in a dialog inside a hidden box', async () => { await p.evaluate(() => dialog(true)); await delay(600); });
      await p.evaluate(() => dialog(false));
      await calm('dialog closed');
      for (const how of ['absolute', 'fixed']) {
        await phase('answer that stands out of a box, ' + how, async () => { await p.evaluate(h => out(h), how); await delay(600); });
        await p.evaluate(() => out());
        await calm('answer out of a box gone, ' + how);
      }

      await p.goto(pages.url + '/relabel');
      await p.fill('#n', '1129');
      await calm('ordinary field');
      await phase('field called a card field', async () => { await p.evaluate(() => rename()); await delay(700); });

      await p.goto(pages.url + '/script-card');
      await calm('script card empty');
      for (let i = 0; i < 12; i++) { await p.evaluate(() => blink()); await delay(260); }

      await p.goto(pages.url + '/pay');
      await calm('payment frame empty');
      const field = p.frameLocator('#f').locator('#n');
      await phase('payment frame typed', async () => { await field.click(); await field.pressSequentially('4242424242424242', { delay: 30 }); await delay(400); });
      await p.evaluate(() => f.remove());
      await calm('payment frame gone');

      if (own) {
        await p.goto(pages.url + '/flash');
        await calm('nothing flashed yet');
        for (let i = 0; i < 16; i++) {
          await p.evaluate(() => load());
          await delay(300);
          await phase('payment frame shown for a moment', () => p.evaluate(ms => flash(ms), 40 + 20 * (i % 8)), null);
          await delay(200);
        }
        await calm('after the flashes');
      }

      await p.goto(pages.url + '/frames-excluded');
      await calm('frame not loaded');
      await phase('excluded frame', async () => { await p.evaluate(() => load()); await delay(700); });

      await p.goto(pages.url + '/leaving');
      await delay(400);
      await p.goto(pages.url + '/only-frame');
      await calm('a page with nothing but a frame, after a secret', 2500);
      await p.goto(pages.url + '/leaving');
      await delay(400);
      await p.goto(pages.url + '/slow');
      await calm('after a slow page');
      const dwell = own ? 2000 : 600; // a person's own browser is asked for fewer pictures
      await p.goto(pages.url + '/strict');
      await delay(dwell);
      await p.goto(pages.url + '/excluded');
      await delay(dwell);
      await p.evaluate(() => { history.back(); });
      await delay(300);
      // Frames that never get a page of their own. An agent browser has no guard in them and takes them only while they are
      // empty; in a person's own the guard is in them too, and judges what is there as in any other frame.
      await p.goto(pages.url + '/no-page', { waitUntil: 'domcontentloaded' });
      await delay(500);
      await calm('frames without a page');
      for (const how of own ? ['card in the body', 'card in place of the page', 'card in a shadow root'] : ['body', 'div', 'svg', 'sheet', 'shadow', 'style']) {
        await phase('put into a frame without a page: ' + how, async () => { await p.evaluate(how => show(how), how); await delay(700); });
        await p.evaluate(() => show());
        await calm('frame without a page emptied: ' + how);
      }

      await p.goto(pages.url + '/hidden-frames');
      await calm('hidden frames');

      const end = await r.stop();
      const lane = end.video(tabId);
      const all = await everyPicture(end.library, r.task.id, SECRET);
      const leaked = all.filter(f => f.hits > 0);
      assert.deepEqual(leaked.map(f => [Math.round(f.ts), f.hits, seen.find(s => f.ts >= s.from && f.ts <= s.to)?.name]), [], 'a protected picture was stored');
      for (const s of seen) if (s.picturesExpected) assert.ok(pictured(lane, s.from, s.to), 'no pictures while nothing was protected: ' + s.name + ' ' + [s.from, s.to].map(x => Math.round(x - lane.startedAt)) + ' ' + about(lane, r));
      const reasons = new Set(lane.parts.filter(x => x.kind === 'gap').map(x => x.reason));
      for (const reason of ['password', 'card', 'access', 'excluded', 'strict']) assert.ok(reasons.has(reason), 'gap ' + reason + ' in ' + [...reasons]);
      for (const s of seen) if (s.picturesExpected === false) assert.ok(lane.parts.some(x => x.kind === 'gap' && x.from < s.to && x.to > s.from), 'no gap for ' + s.name);
      const text = JSON.stringify(end.data);
      assert.ok(!text.includes('hunter22') && !text.includes('h7nt') && !text.includes('4242424242') && !text.includes('a1b2c3d4a1b2c3d4') && !text.includes('9f8e7d6c9f8e7d6c'), 'the page data holds none of it either');
      console.log(`  secrets: ${all.length} pictures checked, none protected; gaps: ${[...reasons].join(', ')}`);
    } finally { await r.close(); }
  },
};

for (const browser of own ? [true] : browsers) {
  for (const [name, test] of Object.entries(tests)) {
    if (only && only !== name || (own ? !/^(secrets|stricter|asked|mute|beside)$/.test(name) : /^(stricter|asked|mute|beside)$/.test(name))) continue;
    console.log((browser ? 'Chrome for Testing' : 'installed Chrome') + ': ' + name);
    await test(browser);
  }
}
pages.close();
console.log('ok');
