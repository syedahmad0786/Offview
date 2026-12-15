// A synthetic multi-site recording for the background renderer: six hosts in five tabs, each page built on a
// different layout family (float and sticky article, grid with a shadow tree, quirks-mode tables, flex with form
// controls, an application shell with a fixed bar and an inner scroller, and a suggested-private mail site).
// The privacy probes are plain strings and pure colours, so a test can look for them in the serialised markup and
// in the decoded frames.
export const PROBES = {
  email: 'synthetic-private@example.invalid', // detector match, pure green glyphs
  generated: 'generated-private@example.invalid', // the same kind of match in ::before content, pure yellow glyphs
  typed: 'hunter2-typed-secret', // a stored input value, never drawn
  hidden: 'backup shelf label', // display:none through a recorded class, pure red glyphs
  masked: 'field notebook entry', // manual blur box (session.blurNodes), pure cyan glyphs
  mail: 'Quarterly payroll for the whole team', // any text on a suggested-private site
  // Values that only exist once neighbouring pieces are read together. No piece matches a detector on its own.
  split: 'split-private', // "split-private" + "@" + "example.invalid" in three spans, pure green glyphs
  generatedSplit: 'gen-split', // the same three pieces as three strings of one content value, pure yellow glyphs
  besidePseudo: 'pseudo-user', // ::before content in front of the text "@example.invalid", pure yellow glyphs
  group: 'group-private', // the label attribute of an option group
  // Values split over boxes that are not one line of text but touch: a reader sees one address.
  flex: 'flex-private', // two flex items with no gap, pure green glyphs
  grid: 'grid-private', // two grid items with no gap
  cell: 'cell-private', // two table cells with no padding
  vector: 'vector-private', // two spans of one SVG text
  label: 'label-private', // two SVG texts that touch
  float: 'float-private', // a float and the block beside it
  reversed: 'reversed-private', // two flex items in a reversed row: the document has the host first
  ordered: 'ordered-private', // three flex items placed by `order`: the document has host, name, "@"
  small: 'small-private', // an 8px item bottom-aligned beside a 44px item
  stacked: 'stacked-private', // two copies of a split address lying on top of each other: this is the second copy's name
  letters: 'resu-derettel', // "lettered-user@example.invalid" one letter to a flex item in a reversed row: the document reads backwards
  rtlItems: 'resu-smeti', // "items-user@example.invalid" one letter to a flex item of a right-to-left row: the document reads backwards
  rtlInline: 'inline-user', // one letter to an inline span in a right-to-left paragraph: Latin letters still run left to right
  sibling: 'sibling-user', // ::before content of an empty element in front of a sibling's "@example.invalid"
};
export const COLUMNS = ['#ec5a09', '#1159e0', '#7a1fa2']; // the three grid columns of the docs page, left to right

const DOT = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

export function backgroundSites({ id = 'background-sites', asset = '' } = {}) {
  const start = Date.now() - 60000;
  const tabs = [], chunks = [], steps = [], blurNodes = [];
  const page = (doctype = true) => {
    let next = 2;
    const el = (tagName, attributes = {}, childNodes = [], extra = {}) => ({ type: 2, id: next++, tagName, attributes, childNodes: childNodes.map(c => (typeof c === 'string' ? { type: 3, id: next++, textContent: c } : c)), ...extra });
    const root = (head, body) => ({ type: 0, id: 1, childNodes: [
      ...(doctype ? [{ type: 1, id: next++, name: 'html', publicId: '', systemId: '' }] : []),
      el('html', {}, [el('head', {}, head), body]),
    ] });
    return { el, root, style: css => el('style', {}, [css]) };
  };
  const lines = (el, n, text, style = '') => Array.from({ length: n }, (_, i) => el('p', style ? { style } : {}, [text + ' ' + (i + 1) + '. ' + 'The recorder keeps the page structure and the renderer lays it out again. '.repeat(2)]));
  const add = (tabId, url, title, at, node, events = [], pageId) => {
    if (!tabs.some(t => t.tabId === tabId)) tabs.push({ sessionId: id, tabId, url, title });
    else Object.assign(tabs.find(t => t.tabId === tabId), { url, title });
    chunks.push({ sessionId: id, tabId, ...(pageId && { pageId }), events: [
      { type: 4, timestamp: at, data: { href: url, width: 1280, height: 800 } },
      { type: 2, timestamp: at + 1, data: { node, initialOffset: { top: 0, left: 0 } } },
      ...events,
    ] });
    steps.push({ sessionId: id, tabId, ts: at + 2, kind: 'nav', url, verb: 'Opened ' + new URL(url).host });
  };
  const move = (at, x, y, target) => ({ type: 3, timestamp: at, data: { source: 1, positions: [{ x, y, id: target, timeOffset: 0 }] } });
  const click = (tabId, url, at, x, y, target, verb) => {
    steps.push({ sessionId: id, tabId, ts: at, kind: 'click', url, verb });
    return { type: 3, timestamp: at, data: { source: 2, type: 2, id: target, x, y } };
  };
  const scroll = (at, y, target = 1) => ({ type: 3, timestamp: at, data: { source: 3, id: target, x: 0, y } });

  { // 1. Reference article: sticky header, floated info box, table, positioned list, the privacy probes.
    const { el, root, style } = page();
    const url = 'https://encyclopedia.example/wiki/Flight_recorder';
    const masked = el('section', { style: 'margin:12px 0;font:bold 40px monospace;color:#00ffff' }, [el('span', {}, [PROBES.masked])]);
    const heading = el('h1', { style: 'font:400 34px Georgia,serif;margin:0 0 8px;border-bottom:1px solid #a2a9b1' }, ['Flight recorder']);
    const body = el('body', { style: 'margin:0;font:15px/1.6 sans-serif;color:#202122;background:#fff' }, [
      el('header', { class: 'bar' }, [el('b', {}, ['Encyclopedia']), el('input', { type: 'search', placeholder: 'Search the encyclopedia', value: PROBES.typed })]),
      el('div', { class: 'shell' }, [
        el('nav', { class: 'toc' }, [el('ol', {}, ['History', 'Design', 'Regulation', 'See also'].map(t => el('li', {}, [el('a', { href: '#' }, [t])])))]),
        el('main', {}, [
          heading,
          el('table', { class: 'infobox' }, [el('tbody', {}, [['Type', 'Recorder'], ['Colour', 'Orange'], ['Introduced', '1953']].map(r => el('tr', {}, [el('th', {}, [r[0]]), el('td', {}, [r[1]])])))]),
          el('p', { class: 'contact' }, ['Contact ', el('span', { style: 'font:bold 40px monospace;color:#00ff00' }, [PROBES.email])]),
          el('aside', { class: 'oblique-carton', style: 'font:bold 40px monospace;color:#ff0000' }, [PROBES.hidden]),
          el('p', { style: 'font:bold 30px monospace;color:#00ff00' }, [el('span', {}, [PROBES.split]), el('b', {}, ['@']), el('span', {}, ['example.invalid'])]),
          el('p', { class: 'pieces', style: 'font:bold 30px monospace;color:#ffff00' }, [el('span', { class: 'lead' }, ['@example.invalid'])]),
          el('div', { style: 'display:flex;font:bold 16px monospace;color:#00ff00' }, ['\n  ', el('span', {}, [PROBES.flex]), '\n  ', el('span', {}, ['@example.invalid']), '\n']),
          el('div', { style: 'display:flex;flex-direction:row-reverse;justify-content:flex-end;font:bold 16px monospace;color:#00ff00' }, [el('span', {}, ['@example.invalid']), el('span', {}, [PROBES.reversed])]),
          el('div', { style: 'display:flex;font:bold 16px monospace;color:#00ff00' }, [el('span', { style: 'order:3' }, ['example.invalid']), el('span', { style: 'order:1' }, [PROBES.ordered]), el('span', { style: 'order:2' }, ['@'])]),
          el('div', { style: 'display:flex;align-items:flex-end;color:#00ff00' }, [el('span', { style: 'font:bold 8px monospace' }, [PROBES.small + '@']), el('span', { style: 'font:bold 44px monospace' }, ['example.invalid'])]),
          el('div', { style: 'position:relative;height:22px;font:bold 16px monospace;color:#00ff00' }, [
            el('div', { style: 'position:absolute;left:0;top:0;display:flex' }, [el('span', {}, ['stacked-first']), el('span', {}, ['@example.invalid'])]),
            el('div', { style: 'position:absolute;left:0;top:0;display:flex' }, [el('span', {}, [PROBES.stacked]), el('span', {}, ['@example.invalid'])])]),
          el('div', { style: 'display:flex;flex-direction:row-reverse;justify-content:flex-end;font:bold 16px monospace;color:#00ff00' },
            [...('dilavni.elpmaxe@' + PROBES.letters)].map(ch => el('span', {}, [ch]))),
          el('div', { dir: 'rtl', style: 'display:flex;justify-content:flex-end;font:bold 16px monospace;color:#00ff00' },
            [...('dilavni.elpmaxe@' + PROBES.rtlItems)].map(ch => el('span', {}, [ch]))),
          el('p', { dir: 'rtl', style: 'font:bold 16px monospace;color:#00ff00' }, [...(PROBES.rtlInline + '@example.invalid')].map(ch => el('span', {}, [ch]))),
          el('div', { style: 'display:grid;grid-template-columns:max-content max-content;font:bold 16px monospace;color:#00ff00' }, [el('div', {}, [PROBES.grid]), el('div', {}, ['@example.invalid'])]),
          el('table', { style: 'border-collapse:collapse;font:bold 16px monospace;color:#00ff00' }, [el('tbody', {}, [el('tr', {}, [
            el('td', { style: 'padding:0' }, [PROBES.cell]), el('td', { style: 'padding:0' }, ['@example.invalid'])])])]),
          el('svg', { width: '900', height: '46', style: 'display:block;font:bold 16px monospace;fill:#00ff00' }, [
            el('text', { x: '0', y: '16' }, [el('tspan', {}, [PROBES.vector], { isSVG: true }), el('tspan', {}, ['@example.invalid'], { isSVG: true })], { isSVG: true }),
            el('text', { x: '0', y: '40' }, [PROBES.label], { isSVG: true }), el('text', { x: '126', y: '40' }, ['@example.invalid'], { isSVG: true })], { isSVG: true }),
          el('div', { style: 'font:bold 16px monospace;color:#00ff00;overflow:hidden' }, [el('span', { style: 'float:left' }, [PROBES.float]), el('div', {}, ['@example.invalid'])]),
          el('p', { style: 'font:bold 16px monospace;color:#ffff00' }, [el('i', { class: 'lone' }), el('span', {}, ['@example.invalid'])]),
          masked,
          ...lines(el, 14, 'Section'),
        ]),
      ]),
    ]);
    blurNodes.push({ tabId: 11, nodeId: masked.id, text: '' });
    const node = root([style('.bar{position:sticky;top:0;z-index:2;display:flex;gap:16px;align-items:center;padding:10px 24px;background:#f8f9fa;border-bottom:1px solid #c8ccd1}' +
      '.bar input{flex:1;max-width:420px;padding:6px 10px;border:1px solid #a2a9b1;border-radius:2px}.shell{display:flex;gap:24px;padding:16px 24px}' +
      '.toc{flex:0 0 200px;position:relative}.toc ol{margin:0;padding-left:20px;line-height:2}main{flex:1;min-width:0}' +
      '.infobox{float:right;width:260px;margin:0 0 12px 20px;border:1px solid #a2a9b1;border-collapse:collapse;background:#f8f9fa;font-size:13px}' +
      '.infobox th,.infobox td{border:1px solid #c8ccd1;padding:4px 8px;text-align:left}a{color:#3366cc}.oblique-carton{display:none}' +
      '.contact::before{content:"' + PROBES.generated + '";display:block;font:bold 30px monospace;color:#ffff00}' +
      '.pieces::after{content:"' + PROBES.generatedSplit + '" "@" "example.invalid"}.lead::before{content:"' + PROBES.besidePseudo + '"}' +
      '.lone::before{content:"' + PROBES.sibling + '"}')], body);
    add(11, url, 'Flight recorder', start, node, [
      move(start + 400, 520, 260, heading.id), click(11, url, start + 700, 520, 260, heading.id, 'Clicked Flight recorder'),
      scroll(start + 1500, 420), scroll(start + 2300, 0),
    ]);
  }
  { // 2. Documentation: a three-column grid (the layout probe), code, and a custom element with a shadow tree.
    const { el, root, style } = page();
    const url = 'https://docs.example/en-US/docs/Web/API/OffscreenCanvas';
    const cols = COLUMNS.map((c, i) => el('div', { class: 'col', style: 'background:' + c }, [['Constructors', 'Properties', 'Methods'][i]]));
    const note = el('p', { class: 'note' }, ['Loading the compatibility table']);
    const body = el('body', {}, [
      el('div', { class: 'top' }, [el('strong', {}, ['docs_']), el('span', {}, ['References']), el('span', {}, ['Guides'])]),
      el('div', { class: 'grid' }, cols),
      el('div', { class: 'cols' }, [
        el('nav', {}, ['Canvas API', 'OffscreenCanvas', 'getContext()', 'convertToBlob()'].map(t => el('a', { href: '#' }, [t]))),
        el('article', {}, [
          el('h2', {}, ['Instance methods']),
          el('pre', {}, [el('code', {}, ['const canvas = new OffscreenCanvas(256, 256);\nconst context = canvas.getContext("2d");'])]),
          note,
          el('docs-badge', {}, [el('span', { style: 'display:inline-block;padding:2px 10px;border-radius:10px;background:#0a7d4f;color:#fff;font:600 12px sans-serif' }, ['Baseline'], { isShadow: true })], { isShadowHost: true }),
          ...lines(el, 8, 'Method'),
        ]),
        el('aside', {}, [el('h3', {}, ['In this article']), el('ul', {}, ['Constructors', 'Events', 'Examples'].map(t => el('li', {}, [t])))]),
      ]),
    ]);
    const node = root([style('body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#1b1b1b}.top{display:flex;gap:28px;align-items:center;padding:14px 24px;border-bottom:1px solid #cdcdcd}' +
      '.grid{display:grid;grid-template-columns:repeat(3,240px);height:200px}.col{display:grid;place-items:center;color:#fff;font:700 28px system-ui}' +
      '.cols{display:grid;grid-template-columns:220px minmax(0,1fr) 220px;gap:32px;padding:20px 24px}nav a{display:block;padding:4px 0;color:#0069c2;font:14px ui-monospace,monospace}' +
      'pre{background:#f2f1f1;padding:12px;border-radius:6px;overflow:auto;font:13px/1.5 ui-monospace,monospace}.note{padding:8px 12px;border-left:4px solid #0069c2;background:#eef6ff}h2{text-decoration:underline}')], body);
    add(12, url, 'OffscreenCanvas', start + 3200, node, [
      move(start + 3600, 300, 420, note.id), click(12, url, start + 3900, 300, 420, note.id, 'Clicked Instance methods'),
      { type: 3, timestamp: start + 4400, data: { source: 0, adds: [], removes: [], texts: [{ id: note.childNodes[0].id, value: 'Compatibility table loaded' }], attributes: [{ id: note.id, attributes: { style: 'border-left-color:#0a7d4f' } }] } },
      scroll(start + 5100, 260),
    ]);
  }
  { // 3. News list: quirks mode (no doctype), nested tables, small type.
    const { el, root, style } = page(false);
    const url = 'https://news.example/item?id=1';
    const rows = Array.from({ length: 22 }, (_, i) => el('tr', {}, [
      el('td', { class: 'rank' }, [(i + 1) + '.']),
      el('td', {}, [el('a', { href: '#' }, ['A long headline about recording what a browser agent did, part ' + (i + 1)]), el('span', { class: 'sub' }, [' (example.org)']),
        el('table', {}, [el('tbody', {}, [el('tr', {}, [el('td', { class: 'sub' }, [(40 + i) + ' points | ' + (i + 3) + ' comments'])])])])]),
    ]));
    const first = rows[0].childNodes[1].childNodes[0];
    const node = root([style('body{font-family:Verdana,Geneva,sans-serif;font-size:10pt;color:#828282;margin:8px}td{font-family:Verdana,Geneva,sans-serif;font-size:10pt}' +
      'a{color:#000;text-decoration:none}.sub{font-size:7pt}.rank{color:#828282;text-align:right;vertical-align:top;width:28px}#hn{background:#f6f6ef;width:85%}')],
    el('body', {}, [el('center', {}, [el('table', { id: 'hn', border: '0', cellpadding: '0', cellspacing: '0' }, [el('tbody', {}, [
      el('tr', {}, [el('td', { bgcolor: '#ff6600', colspan: '2', style: 'padding:4px' }, [el('b', { style: 'color:#000' }, ['News']), el('span', { style: 'color:#000' }, [' new | past | comments | ask'])])]),
      ...rows,
    ])])])]));
    add(13, url, 'News', start + 6600, node, [move(start + 7000, 300, 90, first.id), click(13, url, start + 7300, 300, 90, first.id, 'Clicked the first headline'), scroll(start + 8000, 180)]);
  }
  { // 4. Agency page: flex rows, checkboxes, a password field with a stored value, a data image, a dark footer.
    const { el, root, style } = page();
    const url = 'https://agency.example/missions/';
    const check = el('input', { type: 'checkbox', checked: '' });
    const body = el('body', {}, [
      el('div', { class: 'hero' }, [el('img', { src: DOT, width: '64', height: '64', alt: '' }), el('h1', {}, ['Missions']), ...(asset ? [el('img', { src: asset, width: '48', height: '48' })] : [])]),
      el('form', { class: 'filters' }, [
        ...['Airborne Science', 'Astrophysics', 'Earth Science', 'Planetary Defense'].map((t, i) => el('label', {}, [i ? el('input', { type: 'checkbox' }) : check, ' ' + t])),
        el('input', { type: 'password', value: PROBES.typed }), el('input', { type: 'text', value: PROBES.typed }), el('textarea', {}, [PROBES.typed]),
        el('select', {}, [el('option', { selected: '' }, ['Newest first']), el('option', {}, ['Oldest first'])]), el('button', { type: 'button' }, ['Apply filters']),
        el('select', { size: '3' }, [el('optgroup', { label: PROBES.group + '@example.invalid' }, [el('option', {}, ['Public option'])])]),
      ]),
      el('footer', {}, [el('div', {}, [el('h3', {}, ['National agency']), el('p', {}, ['Explores the unknown in air and space.'])]),
        ...['Home', 'News', 'Multimedia'].map(t => el('ul', {}, [el('li', {}, [t]), el('li', {}, ['Humans in space']), el('li', {}, ['Technology'])]))]),
    ]);
    const node = root([style('body{margin:0;font:15px/1.5 Helvetica,Arial,sans-serif;color:#1c1d1f}.hero{display:flex;align-items:center;gap:20px;padding:24px 32px}.hero img{background:#e8e8e8;border-radius:50%}' +
      '.filters{display:flex;flex-wrap:wrap;gap:12px 24px;padding:16px 32px;align-items:center}.filters label{flex:0 0 220px}input[type=password],input[type=text]{padding:6px;border:1px solid #888;width:180px}' +
      'textarea{width:220px;height:48px}footer{display:flex;gap:48px;margin-top:32px;padding:32px;background:#1c1d1f;color:#fff}footer ul{list-style:none;margin:0;padding:0;line-height:2}footer div{flex:0 0 280px}')], body);
    add(14, url, 'Missions', start + 10000, node, [move(start + 10400, 80, 170, check.id), click(14, url, start + 10700, 80, 170, check.id, 'Ticked Airborne Science')]);
  }
  { // 5. Issue tracker: an application shell with a fixed bar, a scrolling list inside the page, and a second page.
    const { el, root, style } = page();
    const url = 'https://tracker.example/acme/app/issues';
    const items = Array.from({ length: 30 }, (_, i) => el('li', {}, [el('span', { class: 'dot' }), el('a', { href: '#' }, ['[Bug]: export stops when the window is hidden, case ' + (i + 1)]),
      el('span', { class: 'tag' }, [i % 3 ? 'triage' : 'renderer']), el('small', {}, ['#' + (4400 + i) + ' opened by a maintainer'])]));
    const list = el('ul', { class: 'list' }, items);
    const body = el('body', {}, [
      el('div', { class: 'appbar' }, [el('b', {}, ['acme / app']), el('span', {}, ['Code']), el('span', { class: 'on' }, ['Issues 29']), el('span', {}, ['Pull requests 20'])]),
      el('div', { class: 'app' }, [el('aside', {}, ['Assigned to me', 'Created by me', 'Mentioned', 'Recent activity'].map(t => el('div', {}, [t]))), el('section', {}, [el('h2', {}, ['Issues']), list])]),
    ]);
    const node = root([style('body{margin:0;font:14px/1.5 -apple-system,"Segoe UI",sans-serif;color:#1f2328;background:#fff}.appbar{position:fixed;inset:0 0 auto 0;height:48px;display:flex;gap:24px;align-items:center;padding:0 24px;background:#f6f8fa;border-bottom:1px solid #d1d9e0}' +
      '.appbar .on{border-bottom:2px solid #fd8c73;font-weight:600}.app{display:grid;grid-template-columns:240px 1fr;gap:24px;padding:72px 24px 24px;height:100vh;box-sizing:border-box}' +
      '.app aside div{padding:6px 10px;border-radius:6px}.app aside div:first-child{background:#eef1f4;font-weight:600}section{min-height:0;display:flex;flex-direction:column}' +
      '.list{flex:1;min-height:0;overflow:auto;margin:0;padding:0;list-style:none;border:1px solid #d1d9e0;border-radius:6px}.list li{display:grid;grid-template-columns:16px 1fr auto;gap:4px 10px;padding:10px 14px;border-bottom:1px solid #d1d9e0}' +
      '.list small{grid-column:2;color:#59636e}.dot{width:12px;height:12px;margin-top:5px;border-radius:50%;border:2px solid #1a7f37;box-sizing:border-box}.tag{padding:0 8px;border-radius:12px;background:#ddf4ff;color:#0969da;font-size:12px}a{color:inherit;font-weight:600;text-decoration:none}')], body);
    add(15, url, 'Issues', start + 13400, node, [move(start + 13800, 520, 200, items[1].id), scroll(start + 14200, 320, list.id), click(15, url, start + 14700, 520, 200, items[1].id, 'Clicked an issue')], 'tracker-issues');
    chunks.at(-1).t0 = start + 13400; chunks.at(-1).t1 = start + 16399;
    { // 6. The same tab moves to a suggested-private mail site: every text there is barred.
      const { el, root, style } = page();
      const mail = 'https://mail.proton.me/u/0/inbox';
      const rowsM = Array.from({ length: 8 }, (_, i) => el('div', { class: 'row' }, [el('b', {}, ['Sender ' + (i + 1)]), el('span', {}, [i ? 'Notes from the weekly review' : PROBES.mail])]));
      const nodeM = root([style('body{margin:0;font:15px/1.5 sans-serif;background:#fff;color:#0c0c14}.row{display:flex;gap:24px;padding:14px 24px;border-bottom:1px solid #dedbe0}.row b{flex:0 0 180px;color:#6d4aff;font-size:20px}h1{margin:0;padding:20px 24px;background:#6d4aff;color:#fff}')],
        el('body', {}, [el('h1', {}, ['Inbox']), ...rowsM]));
      add(15, mail, 'Inbox', start + 16400, nodeM, [move(start + 16800, 400, 150, rowsM[0].id), click(15, mail, start + 17100, 400, 150, rowsM[0].id, 'Opened a message')], 'tracker-mail');
      chunks.at(-1).t0 = start + 16400; chunks.at(-1).t1 = start + 18200;
    }
  }
  const endedAt = start + 18200;
  steps.sort((a, b) => a.ts - b.ts);
  for (const t of tabs) steps.push({ sessionId: id, tabId: t.tabId, ts: endedAt, kind: 'close', verb: 'Closed' });
  return { format: 'afr-session', version: 1, session: { id, name: 'Background renderer fixture', startedAt: start, endedAt, blurNodes }, tabs, chunks, steps };
}
