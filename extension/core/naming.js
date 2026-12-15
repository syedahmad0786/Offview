// Session auto-name: "Gmail, GoHighLevel +3 · 9 Dec, 14:05" from the sites with the most interactions.
import { siteName } from './format.js';

const WEB = 'https:';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');

// Local time, fixed format (no locale variance): "9 Dec, 14:05".
export function nameDate(ts) {
  const d = new Date(ts);
  return d.getDate() + ' ' + MONTHS[d.getMonth()] + ', ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

export function siteOfHost(host) {
  if (!host) return '';
  return siteName(WEB + '//' + host + '/');
}

// hosts: [{ host, name?, interactions?, tabs? }]
export function autoName(hosts, startedAt) {
  const bySite = new Map();
  for (const h of hosts || []) {
    const name = h.name || siteOfHost(h.host);
    if (!name) continue;
    const cur = bySite.get(name) || { name, interactions: 0, tabs: 0 };
    cur.interactions += h.interactions || 0;
    cur.tabs += h.tabs || 0;
    bySite.set(name, cur);
  }
  const sites = [...bySite.values()].sort((a, b) => b.interactions - a.interactions || b.tabs - a.tabs || a.name.localeCompare(b.name));
  const date = nameDate(startedAt || Date.now());
  if (!sites.length) return 'Recording · ' + date;
  const top = sites.slice(0, 2).map((s) => s.name);
  const rest = sites.length - top.length;
  return top.join(', ') + (rest > 0 ? ' +' + rest : '') + ' · ' + date;
}
