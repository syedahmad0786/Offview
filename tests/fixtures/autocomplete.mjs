export const suggestions = {
  nativeQuery: { query: 'Brindle Arvella', path: '/find?search=Brindle+Arvella' },
  nativePath: { query: 'Marula Kerifel', path: '/browse/Marula%20Kerifel' },
  wiki: { query: 'Pavora Fenlark', path: '/wiki/Pavora_Fenlark' },
  returnLink: { query: 'Nivella Trinvale', path: '/return?returnTo=%2Ffind%3Fsearch%3DNivella%2BTrinvale' },
  accented: { query: 'Ve\u0301rine Cafe\u0301ro', path: '/find?search=V%C3%A9rine+Caf%C3%A9ro' },
  entity: { query: 'Delfora Stavrel', path: '/find?search=Delfora+Stavrel' },
};

export const projectRoutes = [
  ['/projects/overview#summary', 'Project overview'],
  ['/projects/activity#week', 'Weekly activity'],
];

const kinds = Object.keys(suggestions);
export const autocompletePage = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Project search</title>
  <label>Search projects <input id="sync" autocomplete="off"></label>
  <button type="button">Close suggestions</button>
  <div id="suggestions">${kinds.map((kind) =>
    `<a id="link-${kind}" href="/projects/overview#summary">Suggested result</a>`).join(' ')}</div>
  <script>
    const field = document.querySelector('#sync');
    field.addEventListener('input', () => {
      const kind = field.dataset.kind;
      const q = field.value;
      const query = new URL('/find', location.origin); query.searchParams.set('search', q);
      const path = new URL('/browse/' + encodeURIComponent(q), location.origin);
      const wiki = new URL('/wiki/' + q.replaceAll(' ', '_'), location.origin);
      const back = new URL('/return', location.origin); back.searchParams.set('returnTo', query.pathname + query.search);
      const accent = new URL('/find', location.origin); accent.searchParams.set('search', q.normalize('NFC'));
      const u = ({ nativeQuery: query, nativePath: path, wiki, returnLink: back, accented: accent, entity: query })[kind];

      const existing = document.querySelector('#link-' + kind);
      existing.href = u.href;
      existing.dataset.revision = 'live';
      if (kind === 'entity') existing.dataset.label = q.replaceAll(' ', '&#32;');

      const subtree = document.createElement('div');
      const added = existing.cloneNode(true);
      added.id = 'insert-' + kind;
      subtree.append(added);
      document.querySelector('#suggestions').append(subtree);

      document.title = 'Search result ' + q;
      history.replaceState(null, '', u);
    });
  </script></html>`;
