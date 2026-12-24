// The conversation panel of a rendered walkthrough and the painter's text: what the panel shows at a
// moment, that the page gives it room, and that no drawn text ends inside a word. The canvas is a recorder: it
// measures text by its length and keeps what was drawn where.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { panelAt, panelKey, PANEL_RECENT } from '../extension/core/media-chat.js';
import { W, H, AREA, AREA_BESIDE, PANEL, FILM, filmInset, context, placement, rebase, wrap, wrapList, paintFrame, paintCard, paintTask } from '../extension/media/paint.js';

function canvas() {
  const drawn = { text: [], images: [], rects: [], outlines: [] };
  let font = '400 10px x';
  const size = () => Number(/(\d+)px/.exec(font)?.[1] || 10);
  const ctx = new Proxy({}, {
    get(_, key) {
      if (key === 'font') return font;
      if (key === 'measureText') return (t) => ({ width: String(t).length * size() * 0.5 });
      if (key === 'fillText') return (t, x, y) => drawn.text.push({ t: String(t), x, y, size: size() });
      if (key === 'drawImage') return (...a) => drawn.images.push(a.slice(-4));
      if (key === 'roundRect') return (x, y, w, h) => drawn.rects.push([x, y, w, h]);
      if (key === 'strokeRect') return (...rect) => drawn.outlines.push(rect);
      if (key === 'createImageData') return () => ({ data: new Uint8ClampedArray(4) });
      if (key === 'getImageData') return () => ({ data: [19, 251, 7, 255] });
      return () => {};
    },
    set(_, key, value) { if (key === 'font') font = value; return true; },
  });
  return { getContext: () => ctx, drawn };
}
const measured = (px) => ({ measureText: (t) => ({ width: String(t).length * px }) });
const ASK = 'Find the capital of Australia on Britannica and tell me its population. I will be away from the desk for a while, so keep working until it is done.';
const wholeWords = (lines, source) => {
  const words = new Set(source.split(/\s+/));
  for (const line of lines) for (const w of line.replace(/…$/, '').split(/\s+/).filter(Boolean)) assert.ok(words.has(w) || words.has(w.replace(/[,;:]$/, '')), '"' + w + '" is not a whole word of the text (line "' + line + '")');
};

test('panelAt: the request in force on top and the latest turns after it, as they stood at that moment', () => {
  const chat = [
    { t: 200, role: 'person', intent: 'instruction', text: 'Reconcile the March invoices' },
    { t: 4000, role: 'agent', intent: 'plan', text: 'Open the sheet, then the mail' },
    { t: 6000, role: 'agent', intent: 'action', text: 'Opening the sheet' },
    { t: 9000, role: 'agent', intent: 'action', text: 'Filtering March' },
    { t: 12000, role: 'agent', intent: 'action', text: 'Matching rows' },
    { t: 15000, role: 'agent', intent: 'action', text: 'Opening the mail' },
    { t: 18000, role: 'person', intent: 'instruction', text: 'Also copy Dana' },
    { t: 21000, role: 'agent', intent: 'action', text: 'Adding Dana' },
  ];
  const at = (t) => { const v = panelAt(chat, t); return [v.ask?.t ?? null, v.recent.map((m) => m.t)]; };
  assert.deepEqual(at(0), [null, []], 'before the first message the panel is empty');
  assert.deepEqual(at(200), [200, []]);
  assert.deepEqual(at(5000), [200, [4000]]);
  assert.deepEqual(at(16000), [200, [9000, 12000, 15000]], 'the latest ' + PANEL_RECENT + ' turns, newest last');
  assert.deepEqual(at(18000), [18000, []], 'a later message from the person takes the top');
  assert.deepEqual(at(99000), [18000, [21000]]);
  assert.deepEqual(panelAt(chat.slice(1, 4), 9500).ask.t, 4000, 'with no message from the person the agent\'s plan is on top');
  assert.deepEqual(panelAt([], 5), { ask: null, recent: [] });
  assert.deepEqual(panelAt(null, 5), { ask: null, recent: [] });
  assert.equal(panelKey(panelAt(chat, 5000)), panelKey(panelAt(chat, 5999)), 'the same panel is not painted again');
  assert.notEqual(panelKey(panelAt(chat, 5999)), panelKey(panelAt(chat, 6000)));
  assert.notEqual(panelKey(panelAt(chat, 0)), panelKey(panelAt(chat, 200)));
});

test('wrap: words stay whole; text that does not fit ends at a sentence or after a whole word with "…"', () => {
  const ctx = measured(10);
  assert.deepEqual([...wrap(ctx, 'one two three', 70, 5)], ['one two', 'three']);
  assert.equal(wrap(ctx, 'one two three', 70, 5).cut, undefined);
  assert.deepEqual([...wrap(ctx, '', 70, 5)], []);
  // the live run: three lines of the request ended "so keep worki…"
  const three = wrap(ctx, ASK, 400, 3);
  assert.equal(three.cut, true);
  assert.deepEqual([...three], ['Find the capital of Australia on', 'Britannica and tell me its population.'], 'it ends with the last whole sentence that fits');
  const all = wrap(ctx, ASK, 400, 9);
  assert.equal(all.join(' '), ASK);
  for (const lines of [1, 2, 3, 4]) for (const width of [90, 130, 200, 400, 640]) {
    const out = wrap(ctx, ASK, width, lines);
    assert.ok(out.length <= lines && out.every((l) => l.length * 10 <= width), JSON.stringify([...out]));
    wholeWords(out, ASK);
    if (out.cut && !/[.!?]$/.test(out.at(-1))) assert.match(out.at(-1), /…$/, 'text that stops before a sentence ends says so');
  }
  const noSentence = wrap(ctx, 'Reconcile the March invoices against the bank statement and email the summary to finance', 200, 2);
  assert.deepEqual([...noSentence], ['Reconcile the March', 'invoices against…']);
  // a word wider than the box (an address) is broken across lines: nothing else can be done with it
  assert.deepEqual([...wrap(ctx, 'see https://example.com/a/long/path now', 100, 9)], ['see', 'https://ex', 'ample.com/', 'a/long/pat', 'h now']);
});

test('a card shows its whole text at a size that fits; a very long one ends at a sentence, never inside a word', () => {
  const c = canvas();
  paintCard(c, { role: 'note', title: 'The request', text: ASK });
  const body = c.drawn.text.filter((x) => x.y > 300 && x.t !== 'NOTE' && x.t !== 'The request');
  assert.equal(body.map((x) => x.t).join(' '), ASK, 'all of the request is on the card');
  assert.ok(body.every((x) => x.x === 120 && x.y < 660), JSON.stringify(body.map((x) => x.y)));
  // a long title and a long text: both are set smaller instead of being cut
  const title = 'Compare the price, the delivery time and the warranty of the three suppliers before anything is ordered, and say which one is the cheapest';
  const long = (ASK + ' ').repeat(3).trim();
  const d = canvas();
  paintCard(d, { role: 'note', title, text: long });
  const head = d.drawn.text.filter((x) => x.size >= 30), text = d.drawn.text.filter((x) => x.size < 30 && x.t !== 'NOTE');
  assert.equal(head.map((x) => x.t).join(' '), title);
  assert.ok(head[0].size < 44 && text[0].size < 26, JSON.stringify([head[0].size, text[0].size]));
  assert.equal(text.map((x) => x.t).join(' '), long);
  assert.ok(d.drawn.text.every((x) => x.y > 60 && x.y < 660), 'nothing is drawn outside the card: ' + JSON.stringify(d.drawn.text.map((x) => x.y)));
  assert.ok(head.at(-1).y < text[0].y, 'the text is under the title');
  // more than any size holds: it ends with a whole sentence
  const f = canvas();
  paintCard(f, { role: 'note', title, text: (ASK + ' ').repeat(12).trim() });
  const most = f.drawn.text.filter((x) => x.size < 30 && x.t !== 'NOTE');
  assert.match(most.at(-1).t, /(its population|until it is done)\.$/);
  wholeWords(most.map((x) => x.t), ASK);
  assert.ok(f.drawn.text.every((x) => x.y < 660));
});

test('protected task cards draw link words, not boxes or masked Markdown destinations', () => {
  const c = canvas();
  const text = 'Result: [News](https://story.example/item) says **read the [comments](https://story.example/item?id=[number]):** opt in.';
  paintTask(c, [{ role: 'agent', intent: 'result', t: 0, text }], 0, 1)(1);
  assert.deepEqual(c.drawn.outlines, []);
  assert.equal(c.drawn.text.map(p => p.t).join(''), 'Result: News says read the comments: opt in.');
  const news = c.drawn.text.find(p => p.t === 'News');
  assert.equal(news.x, c.drawn.text[0].x + 'Result: '.length * 19 * .5);
});

test('the frame with the panel: the page takes the room on the left, the conversation is beside it, the caption stays under the page', async () => {
  assert.ok(AREA_BESIDE.x === AREA.x && AREA_BESIDE.x + AREA_BESIDE.w < PANEL.x && PANEL.x + PANEL.w <= AREA.x + AREA.w, 'page and panel do not overlap and stay inside the frame\'s card');
  const scene = { image: {}, width: 1280, height: 720 };
  const chat = { ask: { t: 200, role: 'person', intent: 'instruction', text: ASK }, recent: [{ t: 4000, role: 'agent', intent: 'plan', text: 'Open Britannica, read the capital, report it.' }, { t: 9000, role: 'agent', intent: 'action', text: 'Opening the article about Canberra' }] };
  const plain = canvas();
  await paintFrame(plain, { coverage: 'page', scene, site: 'britannica.com', lane: 1, time: '0:09' }, { caption: 'A note' });
  const [px, , pw] = plain.drawn.images[0];
  assert.deepEqual([px, pw], [AREA.x + (AREA.w - 1280 * (AREA.h / 720)) / 2, 1280 * (AREA.h / 720)]);
  assert.ok(!plain.drawn.text.some((x) => x.t === 'CONVERSATION'));

  const c = canvas();
  const out = await paintFrame(c, { coverage: 'page', scene, site: 'britannica.com', lane: 1, time: '0:09' }, { caption: 'A note', chat });
  assert.equal(out.evidence, true);
  const [x, y, w, h] = c.drawn.images[0];
  assert.ok(x >= AREA_BESIDE.x && x + w <= AREA_BESIDE.x + AREA_BESIDE.w + 0.01 && y === AREA_BESIDE.y && h <= AREA_BESIDE.h, JSON.stringify([x, y, w, h]));
  assert.ok(Math.abs(w / h - 1280 / 720) < 0.001, 'the page keeps its shape');
  const inPanel = c.drawn.text.filter((t) => t.x >= PANEL.x && t.y > 112); // under the header
  assert.ok(inPanel.some((t) => t.t === 'CONVERSATION'));
  const words = inPanel.filter((t) => t.size === 14).map((t) => t.t);
  assert.equal(words.join(' '), [ASK, chat.recent[0].text, chat.recent[1].text].join(' '), 'the request in full on top, then the turns, newest last');
  assert.deepEqual(inPanel.filter((t) => ['You', 'Agent', 'Asked', 'Plan', 'Doing'].includes(t.t)).map((t) => t.t), ['You', 'Asked', 'Agent', 'Plan', 'Agent', 'Doing']);
  assert.ok(inPanel.every((t) => t.x >= PANEL.x && t.x <= PANEL.x + PANEL.w && t.y > PANEL.y && t.y < PANEL.y + PANEL.h), 'everything of the conversation is inside the panel');
  const caption = c.drawn.text.find((t) => t.t === 'A note');
  assert.equal(caption.x, AREA_BESIDE.x + AREA_BESIDE.w / 2, 'the caption is centred under the page, not under the panel');

  // a long conversation: the newest turn and the request keep their room, older turns give way; whole words only
  const many = { ask: { ...chat.ask, text: (ASK + ' ').repeat(6).trim() }, recent: [1, 2, 3].map((i) => ({ t: i * 1000, role: 'agent', intent: 'action', text: 'Step ' + i + ': ' + 'reading the long article about the city and its people '.repeat(6).trim() })) };
  const m = canvas();
  await paintFrame(m, { coverage: 'page', scene, site: 'britannica.com', lane: 1, time: '0:09' }, { chat: many });
  const lines = m.drawn.text.filter((t) => t.x >= PANEL.x && t.size === 14);
  assert.ok(lines.every((t) => t.y < PANEL.y + PANEL.h - 8), 'no line runs out of the panel: ' + Math.max(...lines.map((t) => t.y)));
  assert.ok(lines.some((t) => t.t.startsWith('Step 3:')), 'the newest turn is shown');
  assert.ok(lines.some((t) => t.t.startsWith('Find the capital')), 'the request is shown');
  wholeWords(lines.map((t) => t.t), many.ask.text + ' ' + many.recent.map((r) => r.text).join(' '));

  // a page that cannot be drawn still has the conversation beside it
  const o = canvas();
  await paintFrame(o, { coverage: 'omitted', site: '', lane: 1, time: '0:09' }, { chat });
  assert.ok(o.drawn.text.some((t) => t.t === 'CONVERSATION') && o.drawn.text.some((t) => /^No picture for this moment$/.test(t.t)));
  const e = canvas();
  await paintFrame(e, { coverage: 'page', scene, site: 'a.test', lane: 1, time: '0:00' }, { chat: { ask: null, recent: [] } });
  assert.ok(e.drawn.text.some((t) => t.t === 'The conversation starts here.'));
});

test('blur boxes and zoom rectangles keep to the same part of the page when the panel takes room', () => {
  const rect = [0.25, 0.3, 0.2, 0.1];
  assert.equal(rebase(rect, 1280, 720, AREA), rect);
  const from = placement(1280, 720, null).page, to = placement(1280, 720, null, 4, AREA_BESIDE).page;
  const moved = rebase(rect, 1280, 720, AREA_BESIDE);
  const part = (r, page) => [(r[0] * W - page.x) / page.w, (r[1] * H - page.y) / page.h, r[2] * W / page.w, r[3] * H / page.h].map((v) => Math.round(v * 1e6) / 1e6);
  assert.deepEqual(part(moved, to), part(rect, from));
  // the automatic camera is in page pixels: it shows the same part of the page in the smaller area
  const cam = { z: 2, cx: 400, cy: 300 };
  const a = placement(1280, 720, cam), b = placement(1280, 720, cam, 4, AREA_BESIDE);
  assert.equal(a.scale, b.scale);
  assert.ok(Math.abs((a.view.x - a.page.x) / a.page.w - (b.view.x - b.page.x) / b.page.w) < 1e-9);
});

test('a video is 1920 × 1080: the same picture drawn larger, the card as high as its page, and words for people', async () => {
  assert.deepEqual([FILM.width, FILM.height], [1920, 1080]);
  // a larger canvas is the same layout, scaled once in context(); a canvas of the layout's own size is not scaled
  const scaled = [];
  const big = { width: 1920, height: 1080, getContext: () => ({ setTransform: (...m) => scaled.push(m) }) };
  context(big);
  context({ width: W, height: H, getContext: () => ({ setTransform: (...m) => scaled.push(m) }) });
  assert.deepEqual(scaled, [[1.5, 0, 0, 1.5, 0, 0], [1, 0, 0, 1, 0, 0]]);

  // a browser window of 1280 × 632 beside the conversation: 866 wide is 427.6 high, so the card loses 66 at each end
  assert.equal(filmInset(1280 / 632, true), 66);
  assert.equal(filmInset(1280 / 632, false), 0, 'without the panel such a page fills the height');
  assert.equal(filmInset(16 / 9, true), 36);
  assert.equal(filmInset(4 / 3, true), 0);
  assert.equal(filmInset(0, true), 0, 'no page drawn yet: the card keeps its full height');

  const scene = { image: {}, width: 1280, height: 632, scrolling: true };
  const chat = { ask: { t: 200, role: 'person', intent: 'instruction', text: 'Which is newest?' }, recent: [] };
  const frame = { coverage: 'page', scene, site: 'www.python.org', lane: 1, time: '0:02' };
  const video = { shape: 1280 / 632, name: 'Compare three language releases' };
  const v = canvas(), a = canvas();
  await paintFrame(v, frame, { chat, video, zoom: { z: 1.5, cx: 640, cy: 300 } });
  await paintFrame(a, frame, { chat, zoom: { z: 1.5, cx: 640, cy: 300 } });
  // the page fills the card from under its head to its lower edge
  const [x, y, w, h] = v.drawn.images[0];
  assert.deepEqual([x, y, Math.round(w), Math.round(h)], [AREA_BESIDE.x, AREA_BESIDE.y + 66, 866, 428]);
  assert.deepEqual(a.drawn.images[0].slice(0, 2), [AREA_BESIDE.x, AREA_BESIDE.y], 'a picture for an agent is as before');
  // the head: the site and the time, and the lane's number only for an agent
  const words = (c) => c.drawn.text.map((t) => t.t);
  assert.ok(words(v).includes('0:02') && !words(v).some((t) => /Lane/.test(t)), JSON.stringify(words(v)));
  assert.ok(words(a).some((t) => /^Lane 1  ·  0:02$/.test(t)));
  // what an agent is told in words, a person sees in the picture
  assert.ok(!words(v).some((t) => /^Zoom |^Scrolling$/.test(t)));
  assert.ok(words(a).includes('Zoom 1.5×') && words(a).includes('Scrolling'));
  // the task's name stands above the card, where the shorter card leaves room
  const name = v.drawn.text.find((t) => t.t === video.name);
  assert.ok(name && name.y < 38 + 66 && name.y > 38, JSON.stringify(name));
  assert.ok(!words(a).includes(video.name));
  // the conversation is as high as the card
  const panel = v.drawn.rects.find((r) => r[0] === PANEL.x);
  assert.deepEqual(panel, [PANEL.x, PANEL.y + 66, PANEL.w, PANEL.h - 132]);
  // a moment without a picture keeps the same card, so the film does not jump
  const gap = canvas();
  await paintFrame(gap, { coverage: 'omitted', site: '', lane: 1, time: '0:03' }, { chat, video });
  assert.deepEqual(gap.drawn.rects.find((r) => r[0] === PANEL.x), panel);
  assert.ok(words(gap).includes('No picture for this moment'));
});

test('a card keeps a list as a list: every item on a line of its own, further lines under its words', () => {
  const ANSWER = 'Python 3.15.3 and Go 1.27.5 are the newest stable versions, each read from the project\'s own download page. • Python: python.org/downloads • Go: go.dev/dl • Not found: the Node.js version. Its download link did not answer within 30 seconds, and the front page shows no version number.';
  const ctx = measured(10);
  const lines = wrapList(ctx, ANSWER, 600, 12);
  assert.ok(!lines.cut);
  const starts = lines.map((line, i) => [line.startsWith('• '), lines.indent[i]]);
  assert.deepEqual(lines.filter((l) => l.startsWith('• ')).map((l) => l.split(':')[0]), ['• Python', '• Go', '• Not found']);
  assert.ok(lines[0].startsWith('Python 3.15.3') && !lines.slice(0, 2).some((l) => l.includes('•')), 'the words before the list are the paragraph above it');
  const third = lines.findIndex((l) => l.startsWith('• Not found'));
  assert.ok(lines.length > third + 1 && starts.slice(third + 1).every(([item, indent]) => !item && indent === 20), 'the further lines of an item stand under its words: ' + JSON.stringify(starts));
  assert.ok(starts.slice(0, third + 1).every(([, indent]) => indent === 0));
  assert.ok(lines.every((line, i) => (line.length * 10 + lines.indent[i]) <= 600), 'no line is wider than its room');
  wholeWords(lines, ANSWER);
  // no room for the whole list: the text ends with the painter's mark, inside the lines it was given
  const short = wrapList(ctx, ANSWER, 600, 4);
  assert.ok(short.cut && short.length <= 4 && short.indent.length === short.length, JSON.stringify(short));
  assert.ok(/[.…]$/.test(short.at(-1)));
  // text without a list is wrapped as it always was
  assert.deepEqual([...wrapList(ctx, ASK, 600, 6)], [...wrap(ctx, ASK, 600, 6)]);
  assert.equal(wrapList(ctx, ASK, 600, 6).indent, undefined);
  // on the card itself
  const card = canvas();
  paintCard(card, { role: 'chapter', title: 'Result', text: ANSWER });
  const body = card.drawn.text.filter((t) => t.size <= 26 && t.t !== 'CHAPTER');
  assert.deepEqual(body.filter((t) => t.t.startsWith('• ')).map((t) => t.x), [120, 120, 120]);
  assert.ok(body.some((t) => t.x > 120), 'a further line of an item is drawn further in');
  assert.equal(new Set(body.map((t) => t.y)).size, body.length, 'one line per row');
});

test('a picture without a site is headed "Protected page" only where the page was protected', async () => {
  const head = async (frame) => { const c = canvas(); await paintFrame(c, { lane: 1, time: '0:09', ...frame }); return c.drawn.text.find((t) => t.size === 26 && t.y < 100)?.t; };
  assert.equal(await head({ coverage: 'masked', site: '' }), 'Protected page');
  assert.equal(await head({ coverage: 'omitted', site: '' }), 'Recorded site');
  assert.equal(await head({ coverage: 'omitted', site: 'go.dev', omission: 'loading' }), 'go.dev');
});
