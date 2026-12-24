// Privacy settings, exclusion matching and preset site packs.
// Classic script: loaded by content scripts via the manifest, imported for side effects by ES modules
// (service worker, pages) and by node:test. Exposes globalThis.ABX.privacy.
(function (root) {
  'use strict';

  const REPLAY_OFFLINE_DEFAULT = true;
  const DEFAULT_SETTINGS = Object.freeze({
    recordCanvas: false,       // rrweb canvas recording (heavy on charts that redraw)
    saveImages: true,          // "Save pictures and fonts": the bytes of the pictures and fonts a recorded page loaded
    fidelity: 1,
    replayOffline: REPLAY_OFFLINE_DEFAULT,
    recordIframes: true,       // same-origin iframes (rrweb records them by default)
    captureStyles: true,       // "Capture page styles": keep a stylesheet's text when the page cannot read it or it loaded late
    chatInVideo: true,         // exported walkthroughs show the conversation lane in a panel beside the page
    hideCode: false,
    recordScope: 'all',        // what Record covers: 'all' | 'window' | 'tab' | 'tabs' (the popup's last choice)
    exclusions: [],            // user patterns: "example.com", "*.bank.com", "example.com/billing"
    presets: [],               // enabled preset ids from PRESETS
    cleanup: { maxAgeDays: 0, maxTotalMB: 0 }, // 0 = off
    suggestedPresets: false,   // the banking pack was suggested once
    quality: 'balanced',       // 'lite' | 'balanced' | 'full' capture preset
    strictPrivacy: false,      // redact detected sensitive text at capture (permanent)
    strictSites: [],           // patterns that are always captured in strict mode
    privateSites: [],          // "Blur all text on this site": the user's own patterns
    privateSuggested: true,    // ... plus the suggested mail, messaging and banking sites (PRIVATE_SUGGESTED)
    blur: { enabled: false, amounts: false, names: true, terms: [] }, // replay-time blur (reversible); 1.0.0 stored true, which stays
    openViewerOnStop: true,
    recordScreen: false,       // Record also opens the capture window to add a screen or app (video lane)
    screenQuality: 'standard', // screen lanes: 'standard' (10 fps, up to 4K) | 'light' (5 fps, up to 1440p)
  });

  const PRESETS = Object.freeze([
    {
      id: 'banking',
      name: 'Banking & payments',
      description: 'Major banks, cards, payment apps and crypto exchanges.',
      patterns: [
        'chase.com', 'bankofamerica.com', 'wellsfargo.com', 'citi.com', 'capitalone.com', 'usbank.com', 'pnc.com',
        'schwab.com', 'fidelity.com', 'vanguard.com', 'americanexpress.com', 'discover.com', 'hsbc.com', 'hsbc.co.uk',
        'barclays.co.uk', 'lloydsbank.com', 'natwest.com', 'santander.com', 'monzo.com', 'revolut.com', 'wise.com',
        'paypal.com', 'venmo.com', 'payoneer.com', 'dashboard.stripe.com', 'coinbase.com', 'binance.com', 'kraken.com',
        'emiratesnbd.com', 'adcb.com', 'mashreq.com',
      ],
    },
    {
      id: 'banking-pk',
      name: 'Pakistan banks & wallets',
      description: 'Meezan, HBL, UBL, MCB, Alfalah, JazzCash, Easypaisa and more.',
      patterns: [
        'meezanbank.com', 'hbl.com', 'ubldigital.com', 'mcb.com.pk', 'bankalfalah.com', 'bankalhabib.com',
        'askaribank.com', 'nbp.com.pk', 'faysalbank.com', 'bop.com.pk', 'jsbl.com', 'sadapay.com', 'nayapay.com',
        'jazzcash.com.pk', 'easypaisa.com.pk', 'fbr.gov.pk',
      ],
    },
    {
      id: 'passwords',
      name: 'Password managers',
      description: '1Password, Bitwarden, LastPass, Dashlane, Keeper, Proton Pass.',
      patterns: ['1password.com', 'bitwarden.com', 'lastpass.com', 'dashlane.com', 'keepersecurity.com', 'pass.proton.me'],
    },
  ]);

  // Mail, messaging and banking sites suggested for "Blur all text on this site". Exports
  // blur every text node and image on them by default; the viewer stays detector-based unless switched.
  const PRIVATE_SUGGESTED = Object.freeze([
    'mail.google.com', 'outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'mail.yahoo.com', 'mail.proton.me',
    'app.slack.com', 'web.whatsapp.com', 'messenger.com', 'facebook.com/messages', 'web.telegram.org', 'discord.com/channels',
    'teams.microsoft.com', 'teams.live.com',
  ].concat(PRESETS.find((p) => p.id === 'banking').patterns));

  // Normalise user input ("https://www.Chase.com/login?x=1" -> "chase.com/login"). Returns null when unusable.
  function normalizePattern(input) {
    let s = String(input == null ? '' : input).trim().toLowerCase();
    if (!s) return null;
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    s = s.replace(/[?#].*$/, '');
    s = s.replace(/^www\./, '');
    s = s.replace(/\/+$/, '');
    const slash = s.indexOf('/');
    let host = slash < 0 ? s : s.slice(0, slash);
    const path = slash < 0 ? '' : s.slice(slash);
    host = host.replace(/:\d+$/, '');
    if (!host || !/^[a-z0-9*.-]+$/.test(host) || /\.\./.test(host) || /^\**$/.test(host)) return null;
    if (!host.includes('.') && !host.includes('*') && host !== 'localhost') return null;
    return host + path;
  }

  function globToRegExp(glob) {
    return new RegExp('^' + glob.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  }

  // Does a single normalised pattern match this URL? Plain hosts match the host and every subdomain;
  // "*.x.com" matches x.com and subdomains; "*" elsewhere is a wildcard; an optional path is a prefix match.
  function patternMatches(pattern, url) {
    let u;
    try { u = new URL(url); } catch (e) { return false; }
    if (!/^https?:$/.test(u.protocol)) return false;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const slash = pattern.indexOf('/');
    const ph = slash < 0 ? pattern : pattern.slice(0, slash);
    const pp = slash < 0 ? '' : pattern.slice(slash);
    let hostOk;
    if (ph.startsWith('*.') && !ph.slice(2).includes('*')) {
      const base = ph.slice(2);
      hostOk = host === base || host.endsWith('.' + base);
    } else if (ph.includes('*')) {
      hostOk = globToRegExp(ph).test(host);
    } else {
      hostOk = host === ph || host.endsWith('.' + ph);
    }
    if (!hostOk) return false;
    if (!pp) return true;
    const path = u.pathname.toLowerCase();
    return path === pp || path.startsWith(pp.endsWith('/') ? pp : pp + '/');
  }

  function effectivePatterns(settings) {
    const s = settings || DEFAULT_SETTINGS;
    const out = [];
    for (const p of s.exclusions || []) { const n = normalizePattern(p); if (n) out.push(n); }
    for (const id of s.presets || []) {
      const pack = PRESETS.find((x) => x.id === id);
      if (pack) out.push(...pack.patterns);
    }
    return [...new Set(out)];
  }

  // Is capture-time redaction (strict privacy) on for this URL?
  function strictFor(url, settings) {
    const s = settings || DEFAULT_SETTINGS;
    if (s.strictPrivacy) return true;
    for (const p of s.strictSites || []) { const n = normalizePattern(p); if (n && patternMatches(n, url)) return true; }
    return false;
  }

  // Is "Blur all text on this site" on for this URL? Returns the matching pattern or null.
  function privateFor(url, settings) {
    const s = settings || DEFAULT_SETTINGS;
    const list = (Array.isArray(s.privateSites) ? s.privateSites : []).concat(s.privateSuggested === false ? [] : PRIVATE_SUGGESTED);
    for (const p of list) { const n = normalizePattern(p); if (n && patternMatches(n, url)) return n; }
    return null;
  }

  // Returns the matching pattern, or null when the URL may be recorded.
  function excludedBy(url, settings) {
    for (const p of effectivePatterns(settings)) if (patternMatches(p, url)) return p;
    return null;
  }

  function capturePolicy(s, url, strict) {
    const relevant = patterns => patterns.map(normalizePattern).filter(p => p && patternMatches(p.split('/')[0], url));
    const strictSites = relevant(s.strictSites);
    return {
      exclusions: relevant(effectivePatterns(s)), privateSites: relevant(s.privateSites), privateSuggested: s.privateSuggested,
      strictPrivacy: !!s.strictPrivacy, strictSites, recordCanvas: !!s.recordCanvas, saveImages: s.saveImages,
      blur: { names: s.blur.names !== false, terms: strict || s.strictPrivacy || strictSites.length ? s.blur.terms.filter(t => typeof t === 'string') : [] },
    };
  }

  function withDefaults(saved) {
    const s = Object.assign({}, DEFAULT_SETTINGS, saved || {});
    s.cleanup = Object.assign({}, DEFAULT_SETTINGS.cleanup, (saved && saved.cleanup) || {});
    s.exclusions = Array.isArray(s.exclusions) ? s.exclusions.slice() : [];
    s.presets = Array.isArray(s.presets) ? s.presets.slice() : [];
    s.strictSites = Array.isArray(s.strictSites) ? s.strictSites.slice() : [];
    s.privateSites = Array.isArray(s.privateSites) ? s.privateSites.slice() : [];
    s.privateSuggested = s.privateSuggested !== false;
    s.studioAmounts = typeof s.studioAmounts === 'boolean' ? s.studioAmounts : saved?.blur?.amounts !== false;
    s.blur = Object.assign({}, DEFAULT_SETTINGS.blur, (saved && saved.blur) || {});
    if (typeof saved?.blur?.enabled !== 'boolean') s.blur.unset = true; // nobody ever stored it: only the start (core/studio-page.js blurOn)
    s.blur.terms = Array.isArray(s.blur.terms) ? s.blur.terms.slice() : [];
    if (!['lite', 'balanced', 'full'].includes(s.quality)) s.quality = 'balanced';
    if (!['standard', 'light'].includes(s.screenQuality)) s.screenQuality = 'standard';
    s.recordScreen = s.recordScreen === true;
    delete s.maskAllInputs;
    s.saveImages = s.saveImages !== false;
    s.fidelity = 1;
    s.captureStyles = s.captureStyles !== false;
    s.chatInVideo = s.chatInVideo !== false;
    s.hideCode = s.hideCode === true;
    s.replayOffline = typeof s.replayOffline === 'boolean' ? s.replayOffline : REPLAY_OFFLINE_DEFAULT;
    const sc = saved && saved.recordScope;
    s.recordScope = ['all', 'window', 'tab', 'tabs'].includes(sc) ? sc : (saved && saved.onlyThisWindow ? 'window' : 'all');
    delete s.clickToRecord;
    delete s.onlyThisWindow;
    delete s.toolbarClick;
    return s;
  }

  // Query parameters that commonly carry secrets; their values are replaced before a URL is stored.
  const SECRET_PARAMS = /^(access_?token|id_?token|refresh_?token|token|code|key|api_?key|secret|client_secret|password|passwd|pwd|auth|authorization|session|sessionid|sid|sig|signature|otp|state)$/i;
  // The same on the pages of a sign-in (Google's and others').
  const SIGN_IN_PARAMS = /^(rapt|code_?challenge|code_?verifier|(client_)?assertion|saml_?(request|response|art)|relay_?state|wresult|wctx|nonce|jwt|id_token_hint|logout_token|device_code|user_code|request_uri|(login|auth|session|csrf|xsrf|bearer|oauth)_?token|oauth_(verifier|signature|nonce)|session_?state)$/i;
  // Names that are ordinary words too: "part" and "ticket" only with a long run of letters and digits (a ticket also by
  // the prefix of a sign-in service), a login hint only with an address.
  const longRun = value => (value.match(/[a-z0-9]{16,}/gi) || []).some(run => /\d/.test(run) && /[a-z]/i.test(run));
  const secretName = (name, value) => SECRET_PARAMS.test(name) || SIGN_IN_PARAMS.test(name) || (/^(part|ticket)$/i.test(name) && longRun(value)) ||
    (/^ticket$/i.test(name) && /^(ST|PT|PGT|TGT)-/.test(value)) || (/^login_?hint$/i.test(name) && /[^\s@]@[^\s@]/.test(value));
  // Also a name written as a list ("token[]", "token[0]") and one after a semicolon ("a;token").
  function secretParam(name, value) {
    const own = name.slice(name.lastIndexOf(';') + 1), list = own.endsWith(']') ? own.indexOf('[') : -1;
    return secretName(list > 0 ? own.slice(0, list) : own, value);
  }
  // An address inside a value ("continue=...") is cleaned like the address itself, one that cannot be read as text.
  function cleanParam(name, value, origin, depth) {
    if (secretParam(name, value)) return 'redacted';
    if (depth < 4 && /^(?:https?:\/\/|\/(?!\/))\S*[?#]/i.test(value)) {
      const base = value[0] === '/' ? origin : '';
      value = redactUrl(base + value, depth + 1).slice(base.length) || value;
    }
    return cleanText(value);
  }
  // name=value after ? & ; # (or at the start of a text without spaces inside), up to the next & ; # or space.
  function cleanPairs(text) {
    const pair = /(^\s*|[?&;#])([^?&;#=\s]+)=/g, stop = /[&;#\s]|$/g, sentence = /\S\s+\S/.test(text);
    let out = '', at = 0;
    for (let m; (m = pair.exec(text));) {
      const from = pair.lastIndex, [value] = /^[^&;#\s]*/.exec(text.slice(from, from + 500)); // enough to know a secret by
      if (!value || (sentence && !/[?&;#]/.test(m[1])) || !secretParam(m[2], value)) continue;
      out += text.slice(at, from) + 'redacted';
      stop.lastIndex = from;
      at = pair.lastIndex = stop.exec(text).index;
    }
    return out + text.slice(at);
  }
  // "name": "value" and "name": 123 in JSON.
  const cleanJson = text => text.replace(/"([^"\\]{1,40})"(\s*:\s*)("[^"\\]*(?:\\.[^"\\]*)*"?|[\w.+-]+)/g, (all, name, colon, value) =>
    /^(?:"?"|null|true|false)$/.test(value) || !secretParam(name, value) ? all : `"${name}"${colon}"redacted"`);
  // An address that is not read as one: without a scheme, after a space, or up to three times encoded once more.
  function cleanText(value) {
    let out = value;
    for (let text = value, i = 0; i < 4 && /[=%:]/.test(text); i++) {
      const clean = cleanJson(cleanPairs(text));
      if (clean !== text) out = clean;
      text = clean.replace(/(?:%[0-9a-f]{2})+/gi, run => { try { return decodeURIComponent(run); } catch { return run; } });
      if (text === clean) break;
    }
    return out;
  }
  // "/signin;token=..." in a path.
  const cleanPath = path => path.replace(/;([^;=/?]+)=([^;/?]+)/g, (all, name, value) => secretParam(name, value) ? ';' + name + '=redacted' : all);
  // -> the parameters with their values cleaned, null when nothing had to be
  function cleanParams(params, origin, depth) {
    let changed = false;
    const list = [...params].map(([name, value]) => {
      const clean = cleanParam(name, value, origin, depth);
      if (clean !== value) changed = true;
      return [name, clean];
    });
    return changed ? new URLSearchParams(list).toString() : null;
  }
  function redactUrl(url, depth = 0) {
    let u;
    try { u = new URL(url); } catch { return ''; }
    if (u.protocol === 'data:' || u.protocol === 'blob:') return u.protocol;
    let changed = false;
    const query = cleanParams(u.searchParams, u.origin, depth);
    if (query != null) { u.search = query; changed = true; }
    const path = cleanPath(u.pathname);
    if (path !== u.pathname) { u.pathname = path; changed = true; }
    if (u.username || u.password) { u.username = ''; u.password = ''; changed = true; }
    // OAuth implicit flows put tokens in the fragment: #access_token=...&state=...
    if (u.hash && u.hash.includes('=')) {
      const h = u.hash.slice(1);
      const lead = h.match(/^[^?&]*\?/) ? h.slice(0, h.indexOf('?') + 1) : '';
      const fragment = cleanParams(new URLSearchParams(h.slice(lead.length)), u.origin, depth), route = cleanPath(lead);
      if (fragment != null || route !== lead) { u.hash = '#' + route + (fragment ?? h.slice(lead.length)); changed = true; }
    }
    return changed ? u.toString() : url;
  }

  const api = { DEFAULT_SETTINGS, PRESETS, PRIVATE_SUGGESTED, normalizePattern, patternMatches, effectivePatterns, excludedBy, strictFor, privateFor, capturePolicy, withDefaults, redactUrl, SETTINGS_KEY: 'abxSettings' };
  root.ABX = root.ABX || {};
  root.ABX.privacy = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
