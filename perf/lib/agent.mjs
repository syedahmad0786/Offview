// Agent-like drivers for each perf page type. Every action goes through CDP Input events
// (mouse paths, clicks, wheel scrolls, key presses), the way CDP-driven browser agents act.
import { FakeRng } from './rng.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Agent {
  constructor(session, type, seed) {
    this.s = session;
    this.type = type;
    this.r = new FakeRng(seed);
    this.x = 400; this.y = 300;
    this.actions = 0;
    this.errors = 0;
  }
  cmd(method, params) { return this.s.send(method, params, 10000); }
  async locate(selector, pick = 'random', { scroll = true } = {}) {
    const idx = pick === 'random' ? this.r.next() : pick;
    return this.s.eval(({ selector, idx, scroll }) => {
      const els = [...document.querySelectorAll(selector)].filter((e) => e.getClientRects().length);
      if (!els.length) return null;
      const el = typeof idx === 'number' && idx < 1 && !Number.isInteger(idx) ? els[Math.floor(idx * els.length)] : els[Math.min(els.length - 1, idx)];
      if (scroll) el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + Math.min(r.width / 2, 40 + r.width / 4)), y: Math.round(r.top + r.height / 2), w: innerWidth, h: innerHeight };
    }, { selector, idx, scroll });
  }
  async move(x, y, steps = 8) {
    const x0 = this.x, y0 = this.y;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const e = t * t * (3 - 2 * t);
      await this.cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0 + (x - x0) * e + this.r.int(-2, 2), y: y0 + (y - y0) * e + this.r.int(-2, 2) });
      await sleep(16 + this.r.int(0, 20));
    }
    this.x = x; this.y = y;
  }
  async clickAt(x, y) {
    await this.move(x, y);
    await this.cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await sleep(40 + this.r.int(0, 60));
    await this.cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }
  async click(selector, pick) {
    const p = await this.locate(selector, pick);
    if (!p) return false;
    await sleep(120);
    await this.clickAt(p.x, p.y);
    return true;
  }
  async key(key, code, vk) {
    await this.cmd('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk });
    if (key === 'Enter') await this.cmd('Input.dispatchKeyEvent', { type: 'char', text: '\r', key });
    await this.cmd('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
  }
  async typeText(text) {
    for (const ch of text) {
      await this.cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch });
      await this.cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      await sleep(35 + this.r.int(0, 70));
    }
  }
  async typeInto(selector, text, pick) {
    if (!(await this.click(selector, pick))) return false;
    await sleep(150);
    await this.typeText(text);
    return true;
  }
  async wheel(dy, steps = 4) {
    for (let i = 0; i < steps; i++) {
      await this.cmd('Input.dispatchMouseEvent', { type: 'mouseWheel', x: this.x, y: this.y, deltaX: 0, deltaY: dy / steps });
      await sleep(60 + this.r.int(0, 80));
    }
  }
  async wander(n = 3) {
    for (let i = 0; i < n; i++) await this.move(this.r.int(100, 1300), this.r.int(100, 800), 10);
  }
  phrase() {
    const p = this.r.pick(['Follow up with', 'Send invoice to', 'Call back', 'Reschedule with', 'Quote for']);
    const n = this.r.pick(['Hina Qureshi', 'Daniel Evans', 'Priya Patel', 'Omar Hassan', 'Julia Rossi']);
    return `${p} ${n} at ${n.split(' ')[0].toLowerCase()}@northwind.test`;
  }
  // One agent "step" for this page type. Returns a short label for the log.
  async step() {
    this.actions++;
    const r = this.r;
    const t = this.type;
    if (t === 'mail') {
      const a = r.pick(['open', 'open', 'label', 'search', 'compose', 'scroll']);
      if (a === 'open') {
        await this.click('.row', r.int(0, 20)); await sleep(800); await this.wheel(400);
        if (r.next() < 0.5) await this.typeInto('[data-agent="reply"]', 'Thanks, confirming for Tuesday.');
        await sleep(500); await this.click('[data-agent="back"]', 0);
      } else if (a === 'label') await this.click(`[data-label="${r.pick(['inbox', 'sent', 'inbox', 'starred'])}"]`, 0);
      else if (a === 'search') { await this.typeInto('[data-agent="search"]', r.pick(['invoice', 'from:priya', 'contract renewal'])); await this.key('Enter', 'Enter', 13); }
      else if (a === 'compose') {
        await this.click('[data-agent="compose"]', 0); await sleep(300);
        await this.typeInto('[data-agent="to"]', 'daniel.evans@acme.test', 0);
        await this.typeInto('[data-agent="subject"]', 'Proposal for Q1', 0);
        await this.typeInto('[data-agent="body"]', this.phrase(), 0);
        await this.click('[data-agent="send"]', 0);
      } else { await this.move(700, 500); await this.wheel(r.int(300, 1200)); }
      return a;
    }
    if (t === 'feed') {
      const a = r.pick(['scroll', 'scroll', 'scroll', 'like', 'comment', 'pill']);
      if (a === 'scroll') { await this.move(r.int(500, 900), r.int(300, 700)); await this.wheel(r.int(600, 1800), 6); }
      else if (a === 'like') await this.click('[data-agent="like"]');
      else if (a === 'comment') { await this.typeInto('[data-agent="comment"]', 'Great point, ' + r.pick(['Amira', 'Bilal', 'Chloe']) + '!'); await this.key('Enter', 'Enter', 13); }
      else if (!(await this.click('[data-agent="newpill"]', 0))) await this.wheel(-800);
      return a;
    }
    if (t === 'crm') {
      const a = r.pick(['edit', 'edit', 'nav', 'opps']);
      if (a === 'edit') {
        await this.click('[data-route="contacts"]', 0); await sleep(400);
        await this.click('[data-agent="contact"]', r.int(0, 30)); await sleep(500);
        await this.typeInto('input[name="first"]', r.pick(['Amira', 'Bilal', 'Usman']), 0);
        await this.typeInto('input[name="email"]', r.pick(['amira@northwind.test', 'bilal.khan@gmail.test']), 0);
        await this.typeInto('input[name="phone"]', '+1 (415) 555-' + r.int(1000, 9999), 0);
        const sel = await this.locate('select[name="stage"]', 0);
        if (sel) { await this.move(sel.x, sel.y); await this.s.eval(() => { const s = document.querySelector('select[name="stage"]'); s.focus(); }); await this.key('ArrowDown', 'ArrowDown', 40); }
        await this.click('[data-agent="check"]', r.int(0, 3));
        await this.typeInto('[data-agent="password"]', 'hunter2-' + r.int(10, 99), 0);
        await this.typeInto('[data-agent="notes"]', this.phrase(), 0);
        await this.click('[data-agent="save"]', 0); await sleep(400);
        await this.click('[data-agent="back"]', 0);
      } else if (a === 'nav') await this.click(`[data-route="${r.pick(['conversations', 'calendar', 'contacts'])}"]`, 0);
      else { await this.click('[data-route="opportunities"]', 0); await sleep(500); await this.wander(2); }
      return a;
    }
    if (t === 'ads') {
      const a = r.pick(['hover', 'hover', 'range', 'tab']);
      if (a === 'hover') { const c = await this.locate('#chart', 0); if (c) for (let i = 0; i < 6; i++) await this.move(r.int(80, 1300), c.y + r.int(-60, 60), 6); }
      else if (a === 'range') await this.click('[data-agent="range"]');
      else await this.click('[data-agent="tab"]');
      return a;
    }
    if (t === 'tube') {
      const a = r.pick(['chat', 'scroll', 'pause', 'hover']);
      if (a === 'chat') { await this.typeInto('[data-agent="chat"]', 'hello from ' + r.pick(['Lahore', 'Austin', 'Berlin']), 0); await this.key('Enter', 'Enter', 13); }
      else if (a === 'scroll') { await this.move(600, 600); await this.wheel(r.int(-600, 1200)); }
      else if (a === 'pause') { await this.click('[data-agent="playpause"]', 0); await sleep(1500); await this.click('[data-agent="playpause"]', 0); }
      else await this.wander(3);
      return a;
    }
    // Real sites: generic scroll / hover, plus form typing where a form exists.
    const a = r.pick(['scroll', 'scroll', 'hover', 'type']);
    if (a === 'scroll') { await this.move(r.int(300, 900), r.int(300, 600)); await this.wheel(r.int(-400, 1200)); }
    else if (a === 'hover') await this.wander(3);
    else if (!(await this.typeInto('input[type="text"], input[type="tel"], input[type="email"], textarea', 'Offview perf test'))) await this.wheel(600);
    return a;
  }
}
