function mapIcons(store, row, convert) {
  if (store === 'tabs') return convert(row);
  if (!Array.isArray(row.hosts)) return row;
  return { ...row, hosts: row.hosts.map(convert) };
}

export function referencesIcons(store, row) {
  return store === 'tabs' ? Number.isInteger(row.iconId) :
    Array.isArray(row.hosts) && row.hosts.some(h => Number.isInteger(h?.iconId));
}

export function withIcons(store, row, icons) {
  return mapIcons(store, row, item => {
    if (!Number.isInteger(item?.iconId)) return item;
    const { iconId, ...rest } = item;
    return { ...rest, favicon: rest.favicon || icons?.get(iconId) || '' };
  });
}

export function iconWriter(sessionId, icons, save) {
  const ids = new Map();
  let next = 0;
  for (const { iconId, favicon } of icons) {
    ids.set(favicon, iconId);
    next = Math.max(next, iconId + 1);
  }
  return (store, row) => mapIcons(store, row, item => {
    if (!item || typeof item !== 'object') return item;
    const { iconId, ...clean } = item;
    const { favicon, ...rest } = clean;
    if (!favicon || typeof favicon !== 'string') return clean;
    if (!ids.has(favicon)) {
      ids.set(favicon, next);
      save({ sessionId, iconId: next++, favicon });
    }
    return { ...rest, iconId: ids.get(favicon) };
  });
}
