// Navigation step labels for SPA routes and page loads, plus the 2 s nav dedupe.
// Labels never contain query strings, search terms, ids, names or email subjects.
import { siteName } from './format.js';

const ID_SEG = /^(?:\d{3,}|[0-9a-f]{8,}|[0-9a-f-]{20,}|[A-Za-z0-9_-]{16,}|.*\d.*\d.*\d.*)$/;
const HANDLE_HEAD = /^(?:store|stores|shop|shops|account|accounts|org|orgs|organi[sz]ations?|teams?|workspaces?|users?|u|profiles?|merchants?|sellers?|companies|customers?|clients?|tenants?|business(?:es)?|brands?|people|members?)$/i;
const cap = (s, n = 40) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function parse(url) {
  try { return new URL(url); } catch (e) { return null; }
}

function mk(verb, target, site) {
  return { verb, target, site, label: verb + ' ' + target };
}

// Gmail routes live in the hash: #inbox, #sent/<id>, #label/<name>, #search/<q>, ?compose=new.
const GMAIL_FOLDERS = {
  inbox: 'Inbox', sent: 'Sent', drafts: 'Drafts', starred: 'Starred', snoozed: 'Snoozed', scheduled: 'Scheduled',
  spam: 'Spam', trash: 'Trash', all: 'All mail', imp: 'Important', chats: 'Chats', outbox: 'Outbox',
};
function gmail(u) {
  const hash = u.hash.replace(/^#/, '');
  const [route, query = ''] = hash.split('?');
  if (/(^|&)compose=/.test(query) || /(^|&)compose=/.test(u.search.slice(1))) return mk('Opened', 'compose in Gmail', 'Gmail');
  const parts = route.split('/').filter(Boolean);
  const head = (parts[0] || 'inbox').toLowerCase();
  if (head === 'search' || head === 'advanced-search') return mk('Searched', 'Gmail', 'Gmail');
  if (head === 'label') return parts.length > 2 ? mk('Opened', 'an email in Gmail', 'Gmail') : mk('Went to', 'a Gmail label', 'Gmail');
  if (head === 'category') return parts.length > 2 ? mk('Opened', 'an email in Gmail', 'Gmail') : mk('Went to', 'Gmail ' + cap(parts[1] || 'category', 20), 'Gmail');
  if (head === 'settings') return mk('Went to', 'Gmail settings', 'Gmail');
  if (head === 'contacts') return mk('Went to', 'Gmail contacts', 'Gmail');
  const folder = GMAIL_FOLDERS[head];
  if (folder && parts.length > 1) return mk('Opened', 'an email in Gmail', 'Gmail');
  if (folder) return mk('Went to', 'Gmail ' + folder, 'Gmail');
  return mk('Went to', 'Gmail', 'Gmail');
}

// GoHighLevel: /v2/location/<id>/<section>/... on app.gohighlevel.com, leadconnectorhq, msgsndr or white-label domains.
const GHL_SECTIONS = [
  [/^contacts\/(detail|smart_list\/[^/]+\/detail)\//, 'Opened', 'a contact'],
  [/^contacts\/?/, 'Went to', 'Contacts'],
  [/^conversations\/conversations\/[^/]+/, 'Opened', 'a conversation'],
  [/^conversations/, 'Went to', 'Conversations'],
  [/^opportunities\/list\/[^/]+|^opportunities\/[^/]+\/[^/]+/, 'Opened', 'an opportunity'],
  [/^opportunities/, 'Went to', 'Opportunities'],
  [/^calendars/, 'Went to', 'Calendars'],
  [/^(automation|workflows?)\/(workflow|edit)\//, 'Opened', 'a workflow'],
  [/^(automation|workflows?)/, 'Went to', 'Workflows'],
  [/^(marketing|emails|social-planner|campaigns|trigger-links)/, 'Went to', 'Marketing'],
  [/^(funnels-websites|sites|funnels|websites|page-builder|blogs|memberships|courses|communities)/, 'Went to', 'Sites'],
  [/^(payments|invoices|products|transactions)/, 'Went to', 'Payments'],
  [/^(reporting|reports|analytics|attribution|google-analytics)/, 'Went to', 'Reporting'],
  [/^settings/, 'Went to', 'Settings'],
  [/^(dashboard|home)/, 'Went to', 'Dashboard'],
  [/^launchpad/, 'Went to', 'Launchpad'],
  [/^(reputation|reviews)/, 'Went to', 'Reputation'],
  [/^(media-storage|medias)/, 'Went to', 'Media'],
  [/^(app-marketplace|integration)/, 'Went to', 'App marketplace'],
];
function isGhl(u) {
  return /(^|\.)(gohighlevel\.com|leadconnectorhq\.com|msgsndr\.com)$/.test(u.hostname) || /^\/v2\/location\/[^/]+\//.test(u.pathname);
}
function ghl(u) {
  const m = u.pathname.match(/^\/v2\/location\/[^/]+\/?(.*)$/);
  if (m) {
    const rest = m[1];
    for (const [re, verb, target] of GHL_SECTIONS) if (re.test(rest)) return mk(verb, target + ' in GoHighLevel', 'GoHighLevel');
    return mk('Went to', 'GoHighLevel', 'GoHighLevel');
  }
  const p = u.pathname.replace(/^\/+/, '');
  if (/^agency_dashboard|^agency/.test(p)) return mk('Went to', 'Agency dashboard in GoHighLevel', 'GoHighLevel');
  if (/^accounts|^sub-accounts/.test(p)) return mk('Went to', 'Sub-accounts in GoHighLevel', 'GoHighLevel');
  if (/^settings/.test(p)) return mk('Went to', 'Settings in GoHighLevel', 'GoHighLevel');
  if (/^launchpad/.test(p)) return mk('Went to', 'Launchpad in GoHighLevel', 'GoHighLevel');
  return mk('Went to', 'GoHighLevel', 'GoHighLevel');
}

function metaAds(u) {
  const p = u.pathname;
  if (/\/manage\/campaigns/.test(p)) return mk('Went to', 'Meta Ads Campaigns', 'Meta Ads');
  if (/\/manage\/adsets/.test(p)) return mk('Went to', 'Meta Ads Ad sets', 'Meta Ads');
  if (/\/manage\/ads/.test(p)) return mk('Went to', 'Meta Ads Ads', 'Meta Ads');
  if (/\/audiences/.test(p)) return mk('Went to', 'Meta Ads Audiences', 'Meta Ads');
  if (/\/reporting/.test(p)) return mk('Went to', 'Meta Ads Reporting', 'Meta Ads');
  if (/\/billing|\/billing_hub/.test(p)) return mk('Went to', 'Meta Ads Billing', 'Meta Ads');
  return mk('Went to', 'Meta Ads Manager', 'Meta Ads');
}

function slack(u) {
  const parts = u.pathname.split('/').filter(Boolean);
  const id = parts[0] === 'client' ? parts[2] || '' : '';
  if (/^D/.test(id)) return mk('Opened', 'a Slack DM', 'Slack');
  if (/^[CG]/.test(id)) return mk('Opened', 'a Slack channel', 'Slack');
  if (/^activity|^later|^search/.test(id)) return mk('Went to', 'Slack ' + id.replace(/-.*$/, ''), 'Slack');
  return mk('Went to', 'Slack', 'Slack');
}

function googleDocs(u) {
  const p = u.pathname;
  if (/^\/spreadsheets\/d\//.test(p)) return mk('Opened', 'a Google Sheet', 'Google Sheets');
  if (/^\/spreadsheets/.test(p)) return mk('Went to', 'Google Sheets', 'Google Sheets');
  if (/^\/document\/d\//.test(p)) return mk('Opened', 'a Google Doc', 'Google Docs');
  if (/^\/presentation\/d\//.test(p)) return mk('Opened', 'a Google Slides deck', 'Google Slides');
  if (/^\/forms\/d\//.test(p)) return mk('Opened', 'a Google Form', 'Google Forms');
  return mk('Went to', 'Google Docs', 'Google Docs');
}

const SKOOL_SECTIONS = { classroom: 'classroom', calendar: 'calendar', members: 'members', leaderboards: 'leaderboards', about: 'about page', settings: 'settings', chat: 'chat', notifications: 'notifications' };
function skool(u) {
  const parts = u.pathname.split('/').filter(Boolean);
  if (!parts.length) return mk('Went to', 'Skool', 'Skool');
  if (parts[0] === 'discovery') return mk('Went to', 'Skool discovery', 'Skool');
  if (parts[0] === 'settings') return mk('Went to', 'Skool settings', 'Skool');
  if (parts[0] === 'chat') return mk('Went to', 'Skool chat', 'Skool');
  if (parts[0].startsWith('@')) return mk('Opened', 'a Skool profile', 'Skool');
  const sec = SKOOL_SECTIONS[parts[1]];
  if (sec) return mk('Went to', 'Skool ' + sec, 'Skool');
  if (parts.length > 1) return mk('Opened', 'a Skool post', 'Skool');
  return mk('Went to', 'a Skool community', 'Skool');
}

function linkedin(u) {
  const p = u.pathname;
  const L = (verb, t) => mk(verb, t, 'LinkedIn');
  if (/^\/feed/.test(p)) return L('Went to', 'LinkedIn feed');
  if (/^\/in\//.test(p)) return L('Opened', 'a LinkedIn profile');
  if (/^\/messaging/.test(p)) return L('Went to', 'LinkedIn messaging');
  if (/^\/jobs/.test(p)) return L('Went to', 'LinkedIn jobs');
  if (/^\/mynetwork/.test(p)) return L('Went to', 'LinkedIn network');
  if (/^\/notifications/.test(p)) return L('Went to', 'LinkedIn notifications');
  if (/^\/company\//.test(p)) return L('Opened', 'a LinkedIn company page');
  if (/^\/search/.test(p)) return L('Searched', 'LinkedIn');
  if (/^\/sales/.test(p)) return L('Went to', 'Sales Navigator');
  if (/^\/posts\/|^\/feed\/update\//.test(p)) return L('Opened', 'a LinkedIn post');
  return L('Went to', 'LinkedIn');
}

// "Went to example.com/orders" with id-like segments dropped.
function generic(u) {
  const host = u.hostname.replace(/^www\./, '');
  const segs = [];
  for (const raw of u.pathname.split('/')) {
    if (!raw) continue;
    let s = raw;
    try { s = decodeURIComponent(raw); } catch { break; }
    if (ID_SEG.test(s) || /@/.test(s)) break;
    segs.push(s);
    // the next segment names an account, a store or a person ("/store/acme-widgets"): never part of a label
    if (segs.length === 2 || HANDLE_HEAD.test(s)) break;
  }
  const path = segs.length ? '/' + segs.join('/') : '';
  // hash routers: "#/contacts", "#!/settings", "#inbox" (first segment only, never ids)
  const hm = u.hash.match(/^#!?\/?([A-Za-z][\w-]{2,30})(?:[/?]|$)/);
  const hash = hm && !ID_SEG.test(hm[1]) ? '#' + hm[1] : '';
  return mk('Went to', cap(host + path + hash), siteName(u.href));
}

// url -> { verb, target, label, site }. Returns null for non-web URLs.
export function routeLabel(url) {
  const u = parse(url);
  if (!u || !/^https?:$/.test(u.protocol)) return null;
  const h = u.hostname.toLowerCase();
  if (h === 'mail.google.com') return gmail(u);
  if (isGhl(u)) return ghl(u);
  if (h === 'adsmanager.facebook.com' || ((h === 'business.facebook.com' || h === 'www.facebook.com') && /^\/adsmanager/.test(u.pathname))) return metaAds(u);
  if (h === 'app.slack.com') return slack(u);
  if (h === 'docs.google.com') return googleDocs(u);
  if (h === 'skool.com' || h.endsWith('.skool.com')) return skool(u);
  if (h === 'linkedin.com' || h.endsWith('.linkedin.com')) return linkedin(u);
  return generic(u);
}

// Steps for webNavigation events: 'nav' (onCommitted) and 'spa' (history state / fragment).
export function navStep(url, kind) {
  const r = routeLabel(url);
  if (!r) return null;
  return { kind: kind === 'spa' ? 'spa' : 'nav', verb: r.verb, target: r.target, context: r.site, label: r.label };
}

// Display label for a nav/spa step (the viewer re-labels v0.1 recordings through this).
export function navLabel(url, kind) {
  const s = navStep(url, kind);
  return s ? s.label : '';
}

// Drops repeated notifications for the same URL in the same document (Gmail's triple pushState).
export function createNavDeduper(windowMs = 2000) {
  const last = new Map();
  return {
    accept(tabId, url, documentId, ts) {
      const prev = last.get(tabId);
      if (prev && prev.documentId === documentId && prev.url === url && Math.abs(ts - prev.ts) < windowMs) return false;
      if (!prev || ts >= prev.ts) last.set(tabId, { url, documentId, ts });
      return true;
    },
    forget(tabId) { last.delete(tabId); },
  };
}
