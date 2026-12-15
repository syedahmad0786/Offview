// Sensitive-text detectors shared by capture-time redaction, replay blur, UI text and SOP export.
// Classic script: loaded by content scripts, imported for its side effect by ES modules and node:test.
// Exposes globalThis.ABX.detect. Every pattern is linear: each greedy run is anchored by a negative
// lookbehind of its own character class, so a failed match never rescans the same run (ReDoS-safe),
// and the regexes only ever see a bounded window of text (MAX_SCAN plus a little context).
(function (root) {
  'use strict';

  const MAX_SCAN = 10240;   // characters scanned per call (one window)
  const CONTEXT = 64;       // look-behind context kept before a window
  const OVERLAP = 256;      // a match that starts inside a window may run this far past its end

  const KINDS = ['email', 'phone', 'card', 'iban', 'account', 'id', 'address', 'amount', 'term', 'name', 'secret', 'handle', 'ip', 'typed'];
  const PLACEHOLDER = {
    email: '[email]', phone: '[phone]', card: '[card]', iban: '[number]', account: '[number]', id: '[id]',
    address: '[address]', amount: '[amount]', term: '[name]', name: '[name]', secret: '[secret]', handle: '[handle]',
    ip: '[ip]', typed: '[typed]',
  };
  // Lower wins when two candidates start at the same place.
  const PRIORITY = { secret: -1, email: 0, card: 1, iban: 2, phone: 3, ip: 4, amount: 5, address: 6, id: 7, account: 8, typed: 9, handle: 10, name: 11, term: 12 };
  // Matches of these kinds come from learned or listed words; they never hide part of a URL's host.
  const SOFT = new Set(['term', 'name', 'handle', 'typed']);

  // ---------- patterns ----------
  const RE_EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}/g;
  // the same address percent-encoded in a URL ("name%40example.com"): "%40" must not hide it
  const RE_EMAIL_ENC = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._+-]{1,64}%40[A-Za-z0-9.-]{1,253}/gi;
  const RE_PHONE = /(?<![\w+.\/:@,-])(?:\+\d{1,3}[ .-]?)?(?:\(\d{1,4}\)[ .-]?)?\d{1,12}(?:[ .-]\d{1,12}){0,6}(?![\w\/:@%]|[.,-]\d)/g;
  const RE_CARD = /(?<![\w.+\/:,-])\d(?:[ -]?\d){12,18}(?![\w\/:%]|[.,-]\d)/g;
  const RE_IBAN = /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,32}(?![A-Za-z0-9])/g;
  const RE_ACCOUNT = /(?<![\w.,\/:+$€£¥₹#-]|\d-)\d{8,18}(?![\w\/:%]|[.,-]\d)/g;
  const RE_UUID = /(?<![\w-])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![\w-])/g;
  const RE_HEX = /(?<![\w-])[0-9a-fA-F]{24,512}(?![\w-])/g;
  const RE_TOKEN = /(?<![\w-])[A-Za-z0-9_-]{16,512}(?![\w-])/g;
  const STREET_SUFFIX = 'Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Court|Ct|Place|Pl|Parkway|Pkwy|Highway|Hwy|Terrace|Crescent|Square|Sq|Block|Sector|Phase';
  const RE_ADDRESS = new RegExp(
    '(?<![\\w.,:/-])\\d{1,5}[A-Za-z]?,?(?: +(?:[A-Z][A-Za-z\'-]{0,30}\\.?|\\d{1,3}(?:st|nd|rd|th))){1,4} +(?:' + STREET_SUFFIX + ')\\b\\.?' +
    '(?: +(?:NW|NE|SW|SE)\\b)?', 'g');
  // Pakistan style: "House 12, Street 5, Sector F-7/2", "Plot 45, Block 6", "Flat 3B, Phase 2"
  const PK_PART = '(?:House|Plot|Flat|Apartment|Apt|Shop|Office|Suite|H\\.? ?No\\.?|Street|St\\.?|Lane|Block|Sector|Phase)' +
    ' ?(?:No\\.? ?)?#? ?(?:[A-Z]{1,2}-?)?\\d{1,5}[A-Za-z]?(?:/\\d{1,3})?';
  const RE_ADDRESS_PK = new RegExp('(?<![\\w-])' + PK_PART + '(?:,? +' + PK_PART + '){1,4}(?![\\w/-])', 'g');
  const CUR_SYM = '[$€£¥₹₨]';
  const CUR_CODE = 'USD|EUR|GBP|PKR|AED|SAR|INR|CAD|AUD|CHF|JPY|CNY|QAR|KWD|OMR|BHD|Rs\\.?';
  const NUM = '\\d{1,15}(?:[,.]\\d{1,15}){0,6}';
  const RE_AMOUNT = new RegExp(
    '(?:(?<![\\w])-?' + CUR_SYM + ' ?-?|(?<![A-Za-z])(?:' + CUR_CODE + ') ?-?)' + NUM + '(?: ?(?:[kKmMbB]|bn|million|billion)\\b)?' +
    '|(?<![\\w.,])' + NUM + ' ?(?:' + CUR_SYM + '|(?:USD|EUR|GBP|PKR|AED|SAR|INR|CAD|AUD|CHF)(?![A-Za-z]))', 'g');

  const COMPANY_FORM = 'Inc|LLC|L\\.L\\.C|Ltd|Limited|GmbH|AG|AB|Corp|Corporation|PLC|LLP|S\\.A|SAS|SARL|BV|B\\.V|Pty|Pvt|SRL';
  const RE_COMPANY_HINT = new RegExp(`\\b(?:${COMPANY_FORM})\\b`);
  const RE_COMPANY = new RegExp(String.raw`(?<![\p{L}\p{N}_])\p{Lu}[\p{L}\p{N}'’.-]{0,40}(?:[ \t]+(?:&|and|of|\p{Lu}[\p{L}\p{N}'’.-]{0,40})){0,3}?,?[ \t]+(?:${COMPANY_FORM})\b\.?`, 'gu');
  const PAGE_LABEL = /^(?:Order|Product|Account|Payment|Shipping|Delivery|Billing|Customer|Company|Contact|Email|View|Open|Show|Edit|Manage|Send|Total|Status|Details|Report|Search|Filter|Region|Plan|Reference|Conversion|Invoice|Load|Download|Select|Export|Merchant|Vendor|Supplier|From|To|At|For|Pay|By)\b/i;
  const RE_FAST = /[\d@]/;

  // IP addresses (round 3). IPv4: four octets 0-255; versions are guarded in checkIpv4. IPv6: full or "::" forms.
  const OCT = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
  const RE_IPV4 = new RegExp('(?<![\\w.-])' + OCT + '(?:\\.' + OCT + '){3}(?![\\w-]|\\.\\d)', 'g');
  const RE_IPV6 = /(?<![\w:.])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![\w:.])/g;
  const NOT_IP_BEFORE = /(?:^|[^\/])\/$|(?:version|ver\.?|build|release|rev\.?|update|section|chapter|§)[ \t]*:?[ \t]*$/i;

  // Phone numbers too short for the phone rules, in a labelled context: "Phone: 5550100", "tel=5550100",
  // JSON {"custtel": "5550100"}. The value needs 5-15 digits.
  const PHONE_LABEL = 'telephone|phone|tel|mobile|cell(?:phone)?|fax|whatsapp';
  const RE_PHONE_HINT = /phone|tel|mobile|cell|fax|whatsapp/i;
  const RE_PHONE_LABEL = new RegExp(
    '(?:"([A-Za-z0-9_-]{0,24}?(?:' + PHONE_LABEL + ')(?:[_-]?(?:no|nr|num|number))?)"[ \\t]{0,3}:[ \\t]{0,3}"?' +
    '|(?<![A-Za-z0-9])(?:' + PHONE_LABEL + ')(?:[ _-]?(?:no\\.?|nr|num|number|#))?["\']?[ \\t]{0,3}[:=][ \\t]{0,3}["\']?)' +
    '(\\+?\\(?\\d[\\d ().-]{3,24}\\d)', 'gi');
  const NOT_PHONE_KEY = /hotel|motel|intel|cartel|pastel|hostel|cancel/i;

  // @handles of people on social sites ("@janedoe" on Threads, X, GitHub). Only the part after "@" is matched.
  const RE_AT_HANDLE = /(?<![\w@.\/:+-])@([A-Za-z0-9_](?:[A-Za-z0-9_.]{0,28}[A-Za-z0-9_])?)(?![\w@-]|\.[A-Za-z0-9])/g;
  const AT_SKIP = new Set(('media import keyframes font-face supports charset page layer container property namespace everyone here ' +
    'channel all param returns return type see example todo override deprecated').split(' '));

  // A URL host, so learned words never hide part of one ("google" in mail.google.com).
  const TLDS = new Set(('com net org io co ai app dev me us uk de fr pk in edu gov info biz xyz tv gg ly so to fm sh cc ca au jp cn ru ' +
    'br es it nl se no ch eu ae sa qa tr pl be at dk fi ie nz sg hk kr tw id my ph vn th za ng ke eg mx ar cl pe site online store ' +
    'tech cloud page link blog news shop net mil int ws la is').split(' '));
  const RE_HOST = /(?<![\w@.-])(?:[a-z][a-z0-9+.-]{1,15}:\/\/)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24}))(?![\w-]|\.[a-z0-9])/gi;

  // Secrets a page shows as text (REVIEW 8.9): labelled values ("password: …", "pwd=…", "api_key": "…"),
  // "your password is …" / "verification code 482913", well-known key and token shapes, and long key-like runs
  // right after key/token/secret words. Only the value is matched, so the label stays readable.
  const RE_SECRET_HINT = /pass|pwd|secret|token|key|bearer|signature|pin|otp|code|sk-|_live_|_test_|AKIA|ASIA|gh[pousr]_|github_pat_|xox|AIza|glpat-|eyJ/i;
  const SECRET_LABEL = 'passwords?|passwd|passwort|pwd|passcode|passphrase|pin(?:[ _-]?code)?|otp|secret(?:[ _-]?key)?|client[ _-]?secret|' +
    'api[ _-]?key|apikey|access[ _-]?key(?:[ _-]?id)?|private[ _-]?key|(?:access|auth|refresh|api|bearer|session|id)[ _-]?token|token|signature|credentials?';
  const RE_SECRET_LABEL = new RegExp('(?<![A-Za-z0-9])(?:' + SECRET_LABEL + ')["\']?[ \t]{0,3}([:=])[ \t]{0,3}["\']?([^\\s"\'<>]{1,200})', 'gi');
  const RE_SECRET_IS = /(?<![A-Za-z0-9])(?:password|passcode|pass code|passphrase|pin|otp|one[ -]time (?:code|password)|verification code|security code|login code)(?: is)?[ \t]{1,3}:?[ \t]{0,3}["']?([^\s"'<>]{4,128})/gi;
  const RE_SECRET_NEAR = /(?<![A-Za-z0-9])(?:(?:api|access|secret|private|license)[ _-]?key|key|token|secret|signature)s?[ \t]{1,3}([A-Za-z0-9+\/=_-]{20,512})(?![A-Za-z0-9+\/=_-])/gi;
  const RE_BEARER = /(?<![A-Za-z])[Bb]earer[ \t]{1,3}([A-Za-z0-9._~+\/=-]{16,4096})/g;
  const RE_KEY_SHAPE = new RegExp('(?<![A-Za-z0-9_-])(?:' + [
    'sk-(?:proj-|live-|test-|ant-[a-z0-9]{2,8}-)?[A-Za-z0-9_-]{20,200}',  // OpenAI / Anthropic style
    '(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,200}',                    // Stripe secret / restricted
    '(?:AKIA|ASIA)[A-Z0-9]{16}',                                      // AWS access key id
    'gh[pousr]_[A-Za-z0-9]{30,255}', 'github_pat_[A-Za-z0-9_]{30,255}', // GitHub
    'xox[abposr]-[A-Za-z0-9-]{10,200}',                               // Slack
    'AIza[0-9A-Za-z_-]{35}',                                          // Google API key
    'glpat-[A-Za-z0-9_-]{20,64}',                                     // GitLab
    'eyJ[A-Za-z0-9_-]{8,4096}\\.eyJ[A-Za-z0-9_-]{4,4096}\\.[A-Za-z0-9_-]{4,4096}', // JWT
  ].join('|') + ')(?![A-Za-z0-9_-])', 'g');
  // Words that follow "Password:" in ordinary UI copy, not secrets.
  const NOT_SECRET = new Set(('required optional hidden invalid incorrect wrong expired changed updated reset none empty unknown missing ' +
    'strong weak medium fair good enabled disabled protected encrypted redacted masked characters minimum maximum letters numbers ' +
    'symbols example placeholder forgotten forgot confirm confirmed current new old enter choose create change saved verified pending ' +
    'active inactive generated revoked valid never always default secret password token value string null undefined true false ' +
    'manager settings policy length must should needs cannot your the this that here below above same').split(' '));
  const NAME_WORD = "[A-Z][a-z'’-]{0,30}(?:[A-Z][a-z'’-]{1,30})?";
  // a name, then at most two joining words before the email or phone: "Dana Finch at", "Dana Finch (email:", "Dana Finch, tel"
  const NAME_JOIN = '(?:(?:' + 'at on via is or email e-mail mail phone tel mobile cell call text whatsapp number'.split(' ').map((w) => '[' + w[0].toUpperCase() + w[0] + ']' + w.slice(1)).join('|') + ')[ \\t]*:?[ \\t]*){0,2}[<(\\[]?[ \\t]*';
  const RE_NAME_BEFORE = new RegExp('(?:^|[^A-Za-z\'’-])(' + NAME_WORD + '(?:[ \\t]+' + NAME_WORD + '){1,3})["\'’]?[ \\t]*[<(\\[,:–—-]?[ \\t]*' + NAME_JOIN + '$');
  const RE_NAME_AFTER = new RegExp('^[>)\\]]?[ \\t]*[(<\\[,–-]?[ \\t]*["\']?(' + NAME_WORD + '(?:[ \\t]+' + NAME_WORD + '){1,3})(?![A-Za-z])');
  const NOT_NAME = new Set(('from to cc bcc re fw fwd sent reply email mail e-mail contact contacts at by and or the dear hi hello hey ' +
    'thanks regards best me you we team support info admin sales billing help service customer notifications noreply no ' +
    'inbox subject date phone mobile tel call write message new on via for with profile picture photo avatar image sign log in up out').split(' '));

  const FILE_TLD = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'ico', 'bmp', 'tif', 'tiff', 'js', 'mjs', 'css', 'map', 'json', 'txt', 'pdf', 'html', 'php']);
  const IBAN_LEN = {
    AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, CH: 21, CR: 22, CY: 28, CZ: 24, DE: 22, DK: 18,
    DO: 28, EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22, GE: 22, GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22,
    IL: 23, IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30, KZ: 20, LB: 28, LC: 32, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MD: 24, ME: 22,
    MK: 19, MR: 27, MT: 31, MU: 30, NL: 18, NO: 15, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SC: 31, SE: 24,
    SI: 19, SK: 24, SM: 27, ST: 25, SV: 28, TL: 23, TN: 24, TR: 26, UA: 29, VA: 22, VG: 24, XK: 20,
  };

  // ---------- validators ----------
  function luhn(d) {
    let sum = 0, alt = false;
    for (let i = d.length - 1; i >= 0; i--) {
      let n = d.charCodeAt(i) - 48;
      if (alt) { n *= 2; if (n > 9) n -= 9; }
      sum += n; alt = !alt;
    }
    return sum % 10 === 0;
  }

  function mod97(iban) {
    const s = iban.slice(4) + iban.slice(0, 4);
    let r = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 48 && c <= 57) r = (r * 10 + (c - 48)) % 97;
      else if (c >= 65 && c <= 90) r = (r * 100 + (c - 55)) % 97;
      else return false;
    }
    return r === 1;
  }

  function plausibleDate(a, b, c) {
    const n = (s) => parseInt(s, 10);
    if (a.length === 4 && b.length <= 2 && c.length <= 2) return n(b) >= 1 && n(b) <= 12 && n(c) >= 1 && n(c) <= 31;
    if (a.length <= 2 && b.length <= 2 && (c.length === 4 || c.length === 2)) {
      return n(a) >= 1 && n(b) >= 1 && ((n(a) <= 31 && n(b) <= 12) || (n(a) <= 12 && n(b) <= 31));
    }
    return false;
  }

  function compactDate(d) {
    if (d.length !== 8) return false;
    const y = +d.slice(0, 4), m = +d.slice(4, 6), dd = +d.slice(6, 8);
    if (y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && dd >= 1 && dd <= 31) return true;
    const d2 = +d.slice(0, 2), m2 = +d.slice(2, 4), y2 = +d.slice(4, 8);
    return y2 >= 1900 && y2 <= 2100 && m2 >= 1 && m2 <= 12 && d2 >= 1 && d2 <= 31;
  }

  // Digit groups of a phone candidate with offsets and the separator text before each group.
  function phoneGroups(s) {
    const groups = [];
    const re = /\d+/g;
    let m, prev = 0;
    while ((m = re.exec(s))) {
      groups.push({ start: m.index, end: m.index + m[0].length, d: m[0], sep: s.slice(prev, m.index) });
      prev = m.index + m[0].length;
    }
    return groups;
  }

  function sepChar(sep) {
    const t = sep.replace(/[()+]/g, '');
    if (!t) return '';
    const u = t.trim();
    return u || ' ';
  }

  // gs: digit groups (each with .sc, its separator char), digits: total digit count of gs.
  function validPhone(gs, digits, plus, paren) {
    for (let i = 0; i + 2 < gs.length; i++) {
      const a = gs[i + 1].sc;
      if (a && a !== ' ' && a === gs[i + 2].sc && plausibleDate(gs[i].d, gs[i + 1].d, gs[i + 2].d)) return false;
    }
    if (plus) return digits >= 8 && digits <= 15;
    if (paren) return digits >= 9 && digits <= 12 && gs[gs.length - 1].d.length >= 4;
    if (gs.length < 2) return false;
    const sep = gs[1].sc;
    for (let i = 2; i < gs.length; i++) if (gs[i].sc !== sep) return false;
    const L = gs.map((g) => g.d.length).join(',');
    if (L === '3,3,4' || (L === '1,3,3,4' && gs[0].d === '1')) return true;
    if (gs[0].d[0] === '0' && digits >= 10 && digits <= 12 && gs.length <= 4 && gs[gs.length - 1].d.length >= 3 && sep !== '.') return true;
    return false;
  }

  // Longest valid phone spans inside one candidate, left to right, cut at digit-group boundaries.
  function phonesIn(s, base, out) {
    const gs = phoneGroups(s);
    if (!gs.length) return;
    const pre = [0];
    for (const g of gs) { g.sc = sepChar(g.sep); pre.push(pre[pre.length - 1] + g.d.length); }
    if (pre[gs.length] < 8) return;
    const plus0 = s.slice(0, gs[0].start).includes('+');
    let i = 0;
    while (i < gs.length) {
      const plus = i === 0 && plus0;
      const paren = i === 0 ? s.slice(0, gs[0].start).includes('(') || (plus && gs.length > 1 && gs[1].sep.includes('('))
        : gs[i].sep.endsWith('(');
      let hit = -1;
      for (let j = gs.length - 1; j >= i; j--) {
        if (j === i && !plus) break;
        const digits = pre[j + 1] - pre[i];
        if (digits < 8) break;
        if (digits > 15) continue;
        if (validPhone(gs.slice(i, j + 1), digits, plus, paren)) { hit = j; break; }
      }
      if (hit >= 0) {
        const start = i === 0 ? 0 : gs[i].start - (paren ? 1 : 0);
        out.push({ start: base + start, end: base + gs[hit].end, kind: 'phone' });
        i = hit + 1;
      } else i++;
    }
  }

  function validEmail(m) {
    const at = m.indexOf('@');
    const local = m.slice(0, at);
    const domain = m.slice(at + 1).replace(/[.-]+$/, '');
    if (!local || local[0] === '.' || local[local.length - 1] === '.') return 0;
    const labels = domain.split('.');
    if (labels.length < 2 || labels.some((l) => !l)) return 0;
    const tld = labels[labels.length - 1];
    if (!/^[A-Za-z]{2,24}$/.test(tld)) return 0;
    if (FILE_TLD.has(tld.toLowerCase())) return 0;
    if (/^\d+(\.\d+)?x$/i.test(labels[0])) return 0;
    return at + 1 + domain.length;
  }

  function hasDigitAndLetter(v) { return /\d/.test(v) && /[A-Za-z]/.test(v); }
  // A value that looks generated or chosen: a digit, a symbol, or a capital after the first letter.
  function strongValue(v) { return /\d/.test(v) || /[^A-Za-z]/.test(v) || /[A-Z]/.test(v.slice(1)); }
  function trimValue(v) { return v.replace(/[.,;:)\]}]+$/, ''); }

  function secretValue(v, sep) {
    v = trimValue(v);
    if (v.length < 3 || /^[*•·xX#.-]+$/.test(v)) return 0;
    if (sep === '=') return v.length;
    if (strongValue(v) && v.length >= 4) return v.length;
    if (v.length >= 6 && !NOT_SECRET.has(v.toLowerCase())) return v.length;
    return 0;
  }

  // Value spans of labelled secrets and key shapes, kind 'secret'.
  function runSecrets(out, text, from, to) {
    let m;
    RE_SECRET_LABEL.lastIndex = from;
    while ((m = RE_SECRET_LABEL.exec(text)) && m.index < to) {
      const len = secretValue(m[2], m[1]);
      if (len) { const s = m.index + m[0].length - m[2].length; out.push({ start: s, end: s + len, kind: 'secret' }); }
    }
    RE_SECRET_IS.lastIndex = from;
    while ((m = RE_SECRET_IS.exec(text)) && m.index < to) {
      const v = trimValue(m[1]);
      if (v.length >= 4 && strongValue(v)) { const s = m.index + m[0].length - m[1].length; out.push({ start: s, end: s + v.length, kind: 'secret' }); }
    }
    RE_SECRET_NEAR.lastIndex = from;
    while ((m = RE_SECRET_NEAR.exec(text)) && m.index < to) {
      if (hasDigitAndLetter(m[1])) { const s = m.index + m[0].length - m[1].length; out.push({ start: s, end: s + m[1].length, kind: 'secret' }); }
    }
    RE_BEARER.lastIndex = from;
    while ((m = RE_BEARER.exec(text)) && m.index < to) {
      if (hasDigitAndLetter(m[1])) { const s = m.index + m[0].length - m[1].length; out.push({ start: s, end: s + m[1].length, kind: 'secret' }); }
    }
    run(out, RE_KEY_SHAPE, text, from, to, 'secret', (v) => v.startsWith('sk-') ? hasDigitAndLetter(v.slice(3)) : true);
  }

  // ---------- IP addresses, labelled phones, @handles ----------
  function runIps(out, text, from, to) {
    let m;
    RE_IPV4.lastIndex = from;
    while ((m = RE_IPV4.exec(text)) && m.index < to) {
      const parts = m[0].split('.');
      if (parts[0] === '0' || parts[3] === '0') continue; // networks and versions such as 1.109.2.0
      if (NOT_IP_BEFORE.test(text.slice(Math.max(0, m.index - 16), m.index))) continue;
      out.push({ start: m.index, end: m.index + m[0].length, kind: 'ip' });
    }
    if (text.indexOf(':') < 0) return;
    RE_IPV6.lastIndex = from;
    while ((m = RE_IPV6.exec(text)) && m.index < to) if (validIpv6(m[0])) out.push({ start: m.index, end: m.index + m[0].length, kind: 'ip' });
  }

  function validIpv6(v) {
    const dbl = v.indexOf('::');
    if (dbl >= 0 && v.indexOf('::', dbl + 1) >= 0) return false;
    if (dbl < 0) {
      const g = v.split(':');
      return g.length === 8 && g.every((x) => /^[0-9A-Fa-f]{1,4}$/.test(x));
    }
    const g = (v.slice(0, dbl) + ':' + v.slice(dbl + 2)).split(':').filter(Boolean);
    if (g.length < 2 || g.length > 7 || !g.every((x) => /^[0-9A-Fa-f]{1,4}$/.test(x))) return false;
    if (/^:[^:]|[^:]:$/.test(v)) return false;
    return g.some((x) => x.length >= 3 || /[A-Fa-f]/.test(x)); // "1::2" is not an address
  }

  function runLabelledPhones(out, text, from, to) {
    let m;
    RE_PHONE_LABEL.lastIndex = from;
    while ((m = RE_PHONE_LABEL.exec(text)) && m.index < to) {
      if (m[1] && NOT_PHONE_KEY.test(m[1])) continue;
      const v = m[2];
      const end = m.index + m[0].length;
      if (/[\w]/.test(text[end] || '')) continue;
      const digits = v.replace(/\D/g, '').length;
      if (digits < 5 || digits > 15) continue;
      out.push({ start: end - v.length, end, kind: 'phone' });
    }
  }

  function runAtHandles(out, text, from, to) {
    let m;
    RE_AT_HANDLE.lastIndex = from;
    while ((m = RE_AT_HANDLE.exec(text)) && m.index < to) {
      const h = m[1];
      if (!/[A-Za-z]/.test(h) || AT_SKIP.has(h.toLowerCase())) continue;
      out.push({ start: m.index + 1, end: m.index + 1 + h.length, kind: 'name' });
    }
  }

  // Host spans [start, end) of URL-like tokens in text (lazily, only when a learned word matched).
  function hostSpans(text) {
    const spans = [];
    RE_HOST.lastIndex = 0;
    let m;
    while ((m = RE_HOST.exec(text))) {
      if (!TLDS.has(m[2].toLowerCase()) && m[0] === m[1]) continue;
      const s = m.index + m[0].length - m[1].length;
      spans.push([s, s + m[1].length]);
    }
    return spans;
  }

  const WORDCH = /[\p{L}\p{N}]/u;
  // A match never starts or ends inside a word: "Gen" in "Generation" or "job" in "jobs" are left alone.
  function insideWord(text, m) {
    return (m.start > 0 && WORDCH.test(text[m.start - 1]) && WORDCH.test(text[m.start])) ||
      (m.end < text.length && WORDCH.test(text[m.end]) && WORDCH.test(text[m.end - 1]));
  }

  // ---------- common words and site words ----------
  function commonWord(w) {
    const set = root.ABX && root.ABX.commonWords;
    return !!(set && set.has(w));
  }
  // May this learned word be blurred on its own? At least 5 letters (or any digit), not a common English word,
  // not a label of a host in the session (site: Set of lower-case labels such as "google", "gemini").
  function wordOk(word, site) {
    const t = String(word == null ? '' : word).trim().toLowerCase();
    if (!t || t.length > 64) return false;
    const digit = /\d/.test(t);
    const letters = (t.match(/\p{L}/gu) || []).length;
    if (!digit && letters < 5) return false;
    if (digit && t.length < 4) return false;
    if (commonWord(t)) return false;
    if (site && typeof site.has === 'function' && site.has(t)) return false;
    return true;
  }
  // Host labels of URLs as site words: "https://mail.google.com/x" -> mail, google (TLDs and www dropped).
  function siteWords(urls) {
    const out = new Set();
    for (const u of listOf(urls)) {
      let h = '';
      try { h = new URL(String(u)).hostname; } catch { continue; }
      for (const l of h.toLowerCase().split('.')) if (l && l !== 'www' && !TLDS.has(l)) { out.add(l); for (const p of l.split('-')) if (p.length >= 3) out.add(p); }
    }
    return out;
  }

  // ---------- typed values (keyed token hashes, REVIEW 8.9) ----------
  // At capture each eligible typed value becomes keyed hashes of its tokens and, for a long note, its
  // complete text. The value is never kept. HMAC-SHA-256 with a per-session key,
  // truncated to 64 bits. Pure JS and synchronous: the replay blur scans text synchronously and
  // crypto.subtle is missing on plain-http pages.
  const K256 = new Int32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
    0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
    0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
    0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
  const H0 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const W64 = new Int32Array(64);

  function compress(h, b, o) {
    const w = W64;
    for (let i = 0; i < 16; i++) w[i] = (b[o + 4 * i] << 24) | (b[o + 4 * i + 1] << 16) | (b[o + 4 * i + 2] << 8) | b[o + 4 * i + 3];
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h[0], bb = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (hh + S1 + ((e & f) ^ (~e & g)) + K256[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & bb) ^ (a & c) ^ (bb & c))) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = bb; bb = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + bb) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
  }
  // SHA-256 of bytes, continuing from state h after `pre` bytes were already compressed (HMAC pads).
  function sha256From(h0, bytes, pre) {
    const h = h0.slice();
    const n = bytes.length;
    const total = Math.ceil((n + 9) / 64) * 64;
    const b = new Uint8Array(total);
    b.set(bytes);
    b[n] = 0x80;
    const bits = (n + pre) * 8;
    b[total - 4] = (bits >>> 24) & 255; b[total - 3] = (bits >>> 16) & 255; b[total - 2] = (bits >>> 8) & 255; b[total - 1] = bits & 255;
    b[total - 5] = Math.floor(bits / 4294967296) & 255;
    for (let o = 0; o < total; o += 64) compress(h, b, o);
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) { out[4 * i] = h[i] >>> 24; out[4 * i + 1] = (h[i] >>> 16) & 255; out[4 * i + 2] = (h[i] >>> 8) & 255; out[4 * i + 3] = h[i] & 255; }
    return out;
  }
  function sha256(bytes) { return sha256From(H0, bytes, 0); }

  const utf8 = (s) => new TextEncoder().encode(s);
  function fromB64(s) {
    const bin = atob(String(s).replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function toB64url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // HMAC-SHA-256 keyed by a base64 key; the two padded key blocks are compressed once per key.
  function hmacFor(keyB64) {
    let k = fromB64(keyB64);
    if (k.length > 64) k = sha256(k);
    const pad = (x) => { const b = new Uint8Array(64); for (let i = 0; i < 64; i++) b[i] = (k[i] || 0) ^ x; const h = H0.slice(); compress(h, b, 0); return h; };
    const inner = pad(0x36), outer = pad(0x5c);
    return (msg) => sha256From(outer, sha256From(inner, utf8(msg), 64), 64);
  }
  const TYPED_BYTES = 8; // 64-bit tags

  function newTypedKey() {
    const b = new Uint8Array(32);
    root.crypto.getRandomValues(b);
    return toB64url(b);
  }

  // Tokens of a text: runs between whitespace and quote/bracket/separator characters, with punctuation trimmed
  // at both ends; norm is NFKC lower case. [{ s, e, n }] with positions in text.
  const RE_TYPED_TOKEN = /[^\s"'<>()[\]{},;=&?|`\\]+/g;
  const EDGE_L = /^[\p{P}\p{S}]+/u, EDGE_R = /[\p{P}\p{S}]+$/u;
  function typedTokens(text, from = 0, to = text.length, max = Infinity) {
    const out = [];
    RE_TYPED_TOKEN.lastIndex = from;
    let m;
    while ((m = RE_TYPED_TOKEN.exec(text)) && m.index < to && out.length < max) {
      let raw = m[0], s = m.index;
      const l = EDGE_L.exec(raw);
      if (l) { raw = raw.slice(l[0].length); s += l[0].length; }
      const r = EDGE_R.exec(raw);
      if (r) raw = raw.slice(0, raw.length - r[0].length);
      if (!raw) continue;
      out.push({ s, e: s + raw.length, n: raw.normalize('NFKC').toLowerCase(), raw });
    }
    return out;
  }
  const numericTok = (raw) => /^\+?[\d().-]*\d[\d().-]*$/.test(raw);
  const glyphs = (s) => [...s].length;
  const LONG_TYPED_MIN = 128;
  const ANCHOR_WORDS = 5;
  const ANCHOR_LIMIT = 128;
  const ANCHOR_PRESENT = 'a:present';
  const NOTE_WORDS = /[\p{L}\p{N}\p{M}]+/gu;

  function longTypedValue(value) {
    return value.trim().normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
  }

  // Keyed hashes of one typed value (capture side). Never called for password fields (see content.js).
  // 't:' each token of 3+ characters, 'd:' the digits of a phone-like value or token (5-15 digits),
  // 'w:' the whole value as its tokens of 3+ characters joined by one space (multi-token values only),
  // 'e:' the complete normalized long value; 'a:' bounded word runs across a long value, excluding its start.
  function typedHashes(keyB64, value) {
    const full = String(value == null ? '' : value);
    const v = full.slice(0, 2000);
    if (!keyB64 || !full.trim()) return [];
    const mac = hmacFor(keyB64);
    const tags = new Set();
    const tag = (s) => tags.add(toB64url(mac(s).subarray(0, TYPED_BYTES)));
    if (full.length >= LONG_TYPED_MIN) {
      const whole = longTypedValue(full);
      if (whole.length >= LONG_TYPED_MIN) {
        tag('e:' + whole);
        const words = whole.match(NOTE_WORDS) || [];
        const last = words.length - ANCHOR_WORDS;
        const n = Math.min(last, ANCHOR_LIMIT);
        if (n > 0) {
          tag(ANCHOR_PRESENT);
          for (let i = 0; i < n; i++) {
            const start = n === 1 ? last : 1 + Math.floor(i * (last - 1) / (n - 1));
            tag('a:' + words.slice(start, start + ANCHOR_WORDS).join(' '));
          }
        }
      }
    }
    const tokens = typedTokens(v, 0, v.length, 65);
    const toks = tokens.slice(0, full !== v && tokens.length <= 64 ? -1 : 64).filter((t) => glyphs(t.n) >= 3);
    for (const t of toks) {
      tag('t:' + t.n);
      if (numericTok(t.raw)) { const d = t.raw.replace(/\D/g, ''); if (d.length >= 5 && d.length <= 15) tag('d:' + d); }
    }
    if (full === v && tokens.length <= 64 && toks.length >= 2) tag('w:' + toks.map((t) => t.n).join(' '));
    if (full === v && /^[\s\d().+-]+$/.test(v)) { const d = v.replace(/\D/g, ''); if (d.length >= 5 && d.length <= 15) tag('d:' + d); }
    return [...tags];
  }

  // Which typed fields may be hashed: never passwords (by type, autocomplete or name), one-time codes or card
  // fields (short, guessable secrets: a hash with the stored key would confirm a guess). f: { type, autocomplete, name, id }.
  const NO_HASH_FIELD = /pass(?:word|wd|code|phrase)?|pwd|secret|otp|one-?time|token|pin(?:code)?$|cvv|cvc|card-?num|cc-?num/i;
  const NO_HASH_LABEL = /\b(?:pass(?:word|code|phrase)|pin|otp|one[- ]?time|verification|security code|(?:sms|auth\w*|access|confirmation|login|sign[- ]?in|2fa|mfa) code|code|card(?: number)?|credit|debit|cvc|cvv|csc|expir\w*|exp(?:iry)? date|mm ?\/ ?yy|iban|account (?:number|no)|routing|sort code|ssn|social security|tax id|national id|passport)\b/i;
  function typedFieldAllowed(f) {
    const type = String((f && f.type) || '').toLowerCase();
    if (type === 'password' || type === 'hidden' || type === 'file') return false;
    const ac = String((f && f.autocomplete) || '').toLowerCase();
    if (/password|one-time-code|cc-/.test(ac)) return false;
    if (NO_HASH_FIELD.test(String((f && f.name) || '')) || NO_HASH_FIELD.test(String((f && f.id) || ''))) return false;
    // a field named only by what the page shows next to it ("Verification code", "Card number")
    if (NO_HASH_LABEL.test(String((f && f.label) || ''))) return false;
    // a short numeric field is a code or a PIN until proven otherwise
    const im = String((f && f.inputmode) || '').toLowerCase();
    const ml = Number(f && f.maxlength);
    if ((im === 'numeric' || im === 'decimal' || type === 'number') && ml > 0 && ml <= 8) return false;
    return true;
  }

  // Replay side: { key, h } (h: array or Set of tags) -> matcher with a bounded memo of token -> tag hit.
  const typedCache = new WeakMap();
  function typedMatcher(t) {
    if (!t || !t.key || !t.h) return null;
    let mm = typedCache.get(t);
    const size = sizeOf(t.h);
    if (mm && mm.size === size) return mm;
    if (!size) return null;
    const set = t.h instanceof Set ? t.h : new Set(t.h);
    const mac = hmacFor(t.key);
    const memo = new Map();
    const hasUncached = (s) => set.has(toB64url(mac(s).subarray(0, TYPED_BYTES)));
    mm = {
      size,
      hasUncached,
      has(s) {
        let r = memo.get(s);
        if (r === undefined) {
          if (memo.size > 50000) memo.clear();
          r = hasUncached(s);
          memo.set(s, r);
        }
        return r;
      },
    };
    typedCache.set(t, mm);
    return mm;
  }

  function redactLongTyped(text, typed) {
    if (typeof text !== 'string' || !text || !typed) return text;
    if (typed.overflow) return /\S/.test(text) ? PLACEHOLDER.typed : text;
    if (text.length < 2 * ANCHOR_WORDS - 1) return text;
    const matcher = typedMatcher(typed);
    if (!matcher) return text;
    const anchored = matcher.has(ANCHOR_PRESENT);
    if (!anchored && text.length < LONG_TYPED_MIN) return text;
    const whole = longTypedValue(text);
    if (whole.length >= LONG_TYPED_MIN && matcher.hasUncached('e:' + whole)) return PLACEHOLDER.typed;
    if (!anchored) return text;
    const run = [];
    for (const m of whole.matchAll(NOTE_WORDS)) {
      run.push(m[0]);
      if (run.length < ANCHOR_WORDS) continue;
      if (matcher.hasUncached('a:' + run.join(' '))) return PLACEHOLDER.typed;
      run.shift();
    }
    return text;
  }

  const RUN_GAP = /^[\s.,:;\-–—/()]{0,3}$/;
  // Page tokens whose keyed hash is a typed token. A common English word or site word alone stays visible;
  // inside a run that is a whole typed value ("Round Two Tester") it is hidden with the run.
  function runTyped(out, text, from, to, c) {
    const mm = c.typed;
    const toks = typedTokens(text, from, to, 4000);
    const n = toks.length;
    if (!n) return;
    const hit = new Uint8Array(n), strong = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const t = toks[i];
      if (glyphs(t.n) < 3) continue;
      if (numericTok(t.raw)) {
        const d = t.raw.replace(/\D/g, '');
        if ((c.typedStrict || d.length >= 5) && (mm.has('t:' + t.n) || (d.length >= 5 && d.length <= 15 && mm.has('d:' + d)))) strong[i] = hit[i] = 1;
      } else if (mm.has('t:' + t.n)) {
        hit[i] = 1;
        if (c.typedStrict || (!commonWord(t.n) && !(c.site && c.site.has(t.n)))) strong[i] = 1;
      }
    }
    const gapOk = (i) => RUN_GAP.test(text.slice(toks[i - 1].e, toks[i].s));
    for (let i = 0; i < n; i++) {
      if (hit[i]) {
        // whole values: consecutive hit tokens (short tokens in between are skipped)
        const parts = [toks[i].n];
        for (let j = i + 1; j < n && j - i <= 10 && gapOk(j); j++) {
          if (glyphs(toks[j].n) < 3) continue;
          if (!hit[j]) break;
          parts.push(toks[j].n);
          if (mm.has('w:' + parts.join(' '))) for (let k = i; k <= j; k++) strong[k] = 1;
        }
      }
      if (numericTok(toks[i].raw)) {
        // phone-like runs typed as one value: "555 0100" for a typed "5550100"
        let d = toks[i].raw.replace(/\D/g, '');
        for (let j = i + 1; j < n && j - i <= 5 && gapOk(j) && numericTok(toks[j].raw); j++) {
          d += toks[j].raw.replace(/\D/g, '');
          if (d.length > 15) break;
          if (d.length >= 5 && mm.has('d:' + d)) for (let k = i; k <= j; k++) strong[k] = 1;
        }
      }
    }
    for (let i = 0; i < n; i++) {
      if (!strong[i]) continue;
      let j = i;
      while (j + 1 < n && strong[j + 1] && /^\s{1,3}$/.test(text.slice(toks[j].e, toks[j + 1].s))) j++;
      out.push({ start: toks[i].s, end: toks[j].e, kind: 'typed' });
      i = j;
    }
  }

  // ---------- profile links (names, round 3) ----------
  // Anchor hrefs that open a person's profile on a known social site -> the handle, else null.
  const PROFILE_RESERVED = new Set(('about explore home i login logout signup settings notifications messages search compose hashtag ' +
    'tos privacy help features topics orgs organizations marketplace pricing sponsors issues pulls trending collections events ' +
    'enterprise security team teams customer-stories readme site contact new codespaces apps login join reels reel direct accounts ' +
    'p stories tv share intent jobs feed mynetwork company school groups learning premium sales legal policies terms').split(' '));
  function profileHandle(href) {
    let u;
    try { u = new URL(String(href || '')); } catch (e) { return null; }
    if (!/^https?:$/.test(u.protocol)) return null;
    const host = u.hostname.toLowerCase().replace(/^(?:www|m|mobile)\./, '');
    let pattern;
    if (/(?:^|\.)linkedin\.com$/.test(host)) pattern = /^\/in\/([^/]{2,100})\/?/;
    else if (/^threads\.(?:net|com)$/.test(host)) pattern = /^\/@([\w.]{1,30})\/?$/;
    else if (host === 'github.com') pattern = /^\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/?$/;
    else if (host === 'x.com' || host === 'twitter.com') pattern = /^\/@?([A-Za-z0-9_]{1,15})\/?$/;
    else if (host === 'instagram.com') pattern = /^\/([A-Za-z0-9_.]{1,30})\/?$/;
    else return null;
    let path = u.pathname;
    if (path.includes('%')) {
      try { path = decodeURIComponent(path); } catch { /* match against the original path */ }
    }
    const m = pattern.exec(path);
    if (!m || PROFILE_RESERVED.has(m[1].toLowerCase())) return null;
    return m[1];
  }

  // ---------- self identifiers ----------
  // The local part of an account email ("tovanmirello" from tovanmirello@gmail.test) is also the user's handle on
  // other sites (x.com/Tovanmirello). Role and common words never become terms, nor anything under 5 letters
  // unless it has a digit (round 3: "black", "job" and "google" were learned and blurred everywhere).
  const COMMON_LOCAL = new Set(('info admin administrator support hello help contact contacts sales team mail email noreply no-reply ' +
    'donotreply do-not-reply notifications notification notify news newsletter newsletters office billing accounts account service ' +
    'services feedback jobs careers hr marketing press media webmaster postmaster hostmaster root abuse security privacy legal test ' +
    'testing user users demo example sample mailer-daemon alerts alert updates update orders order reply replies receipts receipt ' +
    'invoice invoices enquiries enquiry inquiries inquiry hey welcome members member staff student students customer customers ' +
    'care hola deals offers promo promotions shop store bounce bounces digest calendar drive docs home mobile online community ' +
    'events event partners partner developer developers dev ops it finance accounting payments payment hiring recruit recruiting ' +
    'me you name first last firstname lastname yourname username user1 your mine').split(' '));
  const MIN_SELF = 5;

  function selfOk(t, site) {
    if (t.length < 4 || t.length > 64) return false;
    if (COMMON_LOCAL.has(t)) return false;
    if ((t.match(/[a-z]/g) || []).length < 2) return false;
    if (/^[0-9a-f]{12,}$/.test(t)) return false; // tracking ids, not people
    return wordOk(t, site);
  }

  // Blur terms for one email address: its local part (before any +tag), plus the same with its separators
  // dropped or swapped (jane.doe -> janedoe, jane_doe, jane-doe) and without trailing digits.
  function selfTermsFromEmail(email) {
    const at = String(email || '').indexOf('@');
    if (at < 1) return [];
    const local = email.slice(0, at).split('+')[0].toLowerCase().replace(/^[._-]+|[._-]+$/g, '');
    const out = new Set();
    const add = (t) => { if (selfOk(t)) out.add(t); };
    if (!selfOk(local)) return [];
    add(local);
    if (/[._-]/.test(local)) {
      add(local.replace(/[._-]+/g, ''));
      for (const sep of ['.', '_', '-']) add(local.replace(/[._-]+/g, sep));
    }
    const bare = local.replace(/\d+$/, '');
    if (bare !== local && bare.length >= 6) add(bare);
    return [...out];
  }

  // Self identifiers from texts the session already holds (tab titles, URLs): every valid email's terms.
  function selfIdentifiers(texts) {
    const out = new Set();
    for (const raw of listOf(texts)) {
      if (typeof raw !== 'string' || !raw) continue;
      let t = raw.length > MAX_SCAN ? raw.slice(0, MAX_SCAN) : raw;
      if (/%40/i.test(t)) t = t.replace(/%40/gi, '@');
      if (t.indexOf('@') < 0) continue;
      const ms = [];
      run(ms, RE_EMAIL, t, 0, t.length, 'email', (m) => validEmail(m));
      for (const m of ms) for (const x of selfTermsFromEmail(t.slice(m.start, m.end))) out.add(x);
    }
    return [...out];
  }

  function validToken(t) {
    let digits = 0, letters = 0;
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (c >= 48 && c <= 57) digits++;
      else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) letters++;
    }
    if (digits < 2 || letters < 2) return false;
    if (t.indexOf('-') < 0 && t.indexOf('_') < 0) return true;
    // hyphenated prose ("state-of-the-art-2026-edition") is not a key; keys have a long mixed segment
    return t.split(/[-_]/).some((p) => p.length >= 12 && /\d/.test(p) && /[A-Za-z]/.test(p));
  }

  // ---------- terms and names ----------
  const compiled = new WeakMap();
  const EMPTY = Object.freeze({});

  function esc(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function listOf(x) {
    if (!x) return [];
    if (typeof x === 'string') return [x];
    return Array.from(x);
  }

  function wordRegex(list) {
    const items = [...new Set(list.map((s) => String(s).replace(/\s+/g, ' ').trim()).filter((s) => s.length >= 2))]
      .sort((a, b) => b.length - a.length)
      .map((s) => esc(s).replace(/ /g, '\\s+'));
    if (!items.length) return null;
    return new RegExp('(?<![\\p{L}\\p{N}_])(?:' + items.join('|') + ')(?![\\p{L}\\p{N}_])', 'giu');
  }

  function sizeOf(x) { return !x ? 0 : typeof x === 'string' ? 1 : x.size !== undefined ? x.size : x.length; }

  function compile(opts) {
    if (!opts || typeof opts !== 'object') opts = EMPTY;
    const studioPage = opts.studioPage === true;
    const terms = opts.terms, names = opts.names === false ? null : opts.knownNames, self = opts.self;
    const site = opts.site ? (opts.site instanceof Set ? opts.site : new Set(listOf(opts.site))) : null;
    const tSize = sizeOf(terms), nSize = sizeOf(names), sSize = sizeOf(self), amounts = !!opts.amounts;
    const typedSize = opts.typed && opts.typed.h ? sizeOf(opts.typed.h) : 0, siteSize = sizeOf(opts.site), typedStrict = !!opts.typedStrict;
    let c = compiled.get(opts);
    if (c && c.terms === terms && c.names === names && c.self === self && c.tSize === tSize && c.nSize === nSize && c.sSize === sSize &&
      c.amounts === amounts && c.typedSize === typedSize && c.siteSize === siteSize && c.typedStrict === typedStrict && c.studioPage === studioPage) return c;
    c = {
      terms, names, self, tSize, nSize, sSize, amounts, typedSize, siteSize, site, typedStrict,
      nameHeur: opts.names !== false, studioPage,
      termRe: wordRegex(listOf(terms)),
      // a learned name of one word is used on its own only when it passes wordOk ("Google" or "Job" do not)
      nameRe: wordRegex(listOf(names).filter((n) => isNameLike(n) && nameOk(n, site) && !(studioPage && PAGE_LABEL.test(n)))),
      selfRe: wordRegex(listOf(self).map((s) => String(s).toLowerCase()).filter((s) => selfOk(s, site))),
      typed: typedMatcher(opts.typed),
    };
    if (opts !== EMPTY) compiled.set(opts, c);
    return c;
  }

  // Text that may join a session's name list: 1-4 words, starts with a capital, no digits or symbols.
  function isNameLike(s) {
    s = String(s == null ? '' : s).trim();
    if (s.length < 3 || s.length > 60) return false;
    if (/[\d@<>{}[\]|\\/=_:;!?#]/.test(s)) return false;
    if (!/^\p{Lu}/u.test(s)) return false;
    const words = s.split(/\s+/);
    if (words.length > 4) return false;
    if (words.some((w) => NOT_NAME.has(w.toLowerCase()))) return false;
    return true;
  }

  // A learned name may be matched anywhere in the session: one word must pass wordOk; several words must not all be
  // common words ("Job Alerts", "Black Box").
  function nameOk(s, site) {
    const words = String(s).trim().toLowerCase().split(/\s+/);
    if (words.length === 1) return wordOk(words[0], site);
    return words.some((w) => !commonWord(w.replace(/[^\p{L}\p{N}]/gu, '')) && !(site && site.has(w)));
  }

  function cleanName(s) {
    s = String(s == null ? '' : s).replace(/^From:\s*/i, '').replace(/\s+/g, ' ').trim();
    return isNameLike(s) ? s : null;
  }

  function studioName(s) {
    const name = cleanName(s);
    return name && !PAGE_LABEL.test(name) && !RE_COMPANY_HINT.test(name) ? name : null;
  }

  // ---------- scanning ----------
  // check(match, start, out) -> true keep | number new length | false/0 drop | null (pushed its own spans)
  function run(out, re, text, from, to, kind, check) {
    re.lastIndex = from;
    let m;
    while ((m = re.exec(text))) {
      if (m.index >= to) break;
      if (!m[0]) { re.lastIndex++; continue; }
      let e = m.index + m[0].length;
      if (check) {
        const r = check(m[0], m.index, out, text);
        if (r === null) continue;
        if (!r) continue;
        if (typeof r === 'number') e = m.index + r;
      }
      out.push({ start: m.index, end: e, kind });
      if (kind === 'term') re.lastIndex = m.index + (m[0].codePointAt(0) > 0xffff ? 2 : 1);
    }
  }

  // A book number with a valid ISBN checksum is not a card or an account number when it is labelled as one ("ISBN
  // 9780199389414", "ISBN-10: 0471958697") or written as an ISBN-13 is, in five hyphenated groups ("978-90-04-39360-8",
  // the form reference lists put in a link of its own, away from the label). An unlabelled run of digits stays hidden.
  function isbnAt(text, s, m) {
    const d = m.replace(/[ -]/g, '');
    const labelled = /\bISBN(?:-?1[03])?:?\s*$/i.test(String(text || '').slice(Math.max(0, s - 12), s));
    if (!labelled && !/^97[89]-\d{1,5}-\d{1,7}-\d{1,7}-\d$/.test(m)) return false;
    if (d.length === 13 && /^97[89]/.test(d)) {
      let sum = 0;
      for (let i = 0; i < 13; i++) sum += (d.charCodeAt(i) - 48) * (i % 2 ? 3 : 1);
      return sum % 10 === 0;
    }
    if (d.length === 10) {
      let sum = 0;
      for (let i = 0; i < 10; i++) sum += (d.charCodeAt(i) - 48) * (10 - i);
      return sum % 11 === 0;
    }
    return false;
  }

  function checkCard(m, s, o, text) {
    const d = m.replace(/[ -]/g, '');
    if (isbnAt(text, s, m)) return false;
    if (d.length >= 13 && luhn(d) && !/^(\d)\1+$/.test(d)) return true;
    const parts = m.split(/[ -]/);
    let acc = '', len = 0;
    for (let i = 0; i < parts.length - 1; i++) {
      acc += parts[i]; len += parts[i].length + (i ? 1 : 0);
      if (acc.length >= 13 && acc.length <= 19 && luhn(acc)) { o.push({ start: s, end: s + len, kind: 'card' }); break; }
    }
    return null;
  }

  function checkIban(m) {
    const want = IBAN_LEN[m.slice(0, 2)];
    if (!want) return false;
    let compact = '', end = 0;
    for (let i = 0; i < m.length && compact.length < want; i++) {
      if (m[i] !== ' ') compact += m[i];
      end = i + 1;
    }
    if (compact.length !== want || !mod97(compact)) return false;
    if (/[A-Za-z0-9]/.test(m[end] || '') && m[end - 1] !== ' ' && m[end] !== ' ') return false;
    return end;
  }

  const isContact = m => m.kind === 'email' || m.kind === 'phone';

  function scanWindow(text, from, to, c, out, hasDigit, secrets) {
    if (hasDigit) {
      if (text.indexOf('@') >= 0) run(out, RE_EMAIL, text, from, to, 'email', (m) => validEmail(m));
      if (text.indexOf('%40') >= 0) run(out, RE_EMAIL_ENC, text, from, to, 'email', (m) => { const v = validEmail(m.replace(/%40/i, '@')); return v ? v + 2 : v; });
      run(out, RE_CARD, text, from, to, 'card', checkCard);
      run(out, RE_IBAN, text, from, to, 'iban', checkIban);
      if (!c.studioPage) run(out, RE_PHONE, text, from, to, 'phone', (m, s, o) => { phonesIn(m, s, o); return null; });
      if (c.amounts) run(out, RE_AMOUNT, text, from, to, 'amount');
      if (!c.studioPage) {
        run(out, RE_ADDRESS, text, from, to, 'address');
        run(out, RE_ADDRESS_PK, text, from, to, 'address');
        run(out, RE_UUID, text, from, to, 'id');
      }
      run(out, RE_HEX, text, from, to, 'id', (m) => /\d/.test(m) && /[a-fA-F]/.test(m));
      run(out, RE_TOKEN, text, from, to, 'id', validToken);
      if (!c.studioPage) {
        run(out, RE_ACCOUNT, text, from, to, 'account', (m, s, o, t) => !compactDate(m) && !isbnAt(t, s, m));
        runIps(out, text, from, to);
        if (RE_PHONE_HINT.test(text)) runLabelledPhones(out, text, from, to);
      }
    } else if (text.indexOf('@') >= 0) {
      run(out, RE_EMAIL, text, from, to, 'email', (m) => validEmail(m));
    }
    if (secrets) runSecrets(out, text, from, to);
    if (c.termRe) run(out, c.termRe, text, from, to, 'term');
    if (c.selfRe) run(out, c.selfRe, text, from, to, 'handle');
    if (c.nameRe) run(out, c.nameRe, text, from, to, 'name');
    if (c.studioPage && c.nameHeur && RE_COMPANY_HINT.test(text)) {
      run(out, RE_COMPANY, text, from, to, 'name', (m, start) => {
        let name = m;
        while (PAGE_LABEL.test(name) && /[ \t]/.test(name)) name = name.replace(/^\S+[ \t]+/, '');
        if (/[ \t]/.test(name)) {
          out.push({ start: start + m.length - name.length, end: start + m.length, kind: 'name', company: true });
        }
        return null;
      });
    }
    if (c.nameHeur && text.indexOf('@') >= 0) runAtHandles(out, text, from, to);
    if (c.typed) runTyped(out, text, from, to, c);
    // a name written right beside an email or a phone number is blurred with it
    if (c.nameHeur && (text.indexOf('@') >= 0 || hasDigit)) {
      const anchors = out.filter(isContact);
      if (anchors.length) for (const n of nearEmails(text, anchors)) {
        if (n.start >= from && n.start < to && !(c.studioPage && PAGE_LABEL.test(n.name))) out.push(n);
      }
    }
  }

  // Drop matches that start or end inside a word, and learned-word matches inside a URL's host.
  function guard(text, cands) {
    let hosts = null;
    return cands.filter((m) => {
      if (insideWord(text, m)) return false;
      if (!SOFT.has(m.kind)) return true;
      if (!hosts) hosts = text.indexOf('.') >= 0 ? hostSpans(text) : [];
      for (const [s, e] of hosts) if (m.start < e && m.end > s) return false;
      return true;
    });
  }

  function resolve(cands, out, offset) {
    cands.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || PRIORITY[a.kind] - PRIORITY[b.kind]);
    for (const m of cands) {
      const start = m.start + offset, end = m.end + offset;
      if (end <= start) continue;
      const last = out[out.length - 1];
      if (last && start < last.end) {
        if ((last.kind === 'term' || last.company) && isContact(m)) {
          const contacts = last.contacts ??= [];
          if (!contacts.length || start >= contacts.at(-1).end) contacts.push({ start, end, kind: m.kind });
        }
        if (end > last.end && (last.kind === 'term' || m.kind === 'term' || last.company || m.company)) {
          if (isContact(last)) last.contacts = [{ ...last }];
          last.end = end;
          last.kind = 'term';
        }
      } else out.push({ start, end, kind: m.kind, ...(m.company && { company: true }) });
    }
    return out;
  }

  // Scan text[offset, offset + MAX_SCAN). Returned positions are absolute. Longer text: call again
  // with offset += MAX_SCAN (the replay blur does this across time slices), or use findAll.
  function findSensitive(text, opts, offset, out = []) {
    if (typeof text !== 'string' || !text) return out;
    const c = compile(opts);
    const from = Math.max(0, offset | 0);
    const to = Math.min(text.length, from + MAX_SCAN);
    if (from >= to) return out;
    const sliceStart = Math.max(0, from - CONTEXT);
    const slice = sliceStart === 0 && to + OVERLAP >= text.length ? text : text.slice(sliceStart, Math.min(text.length, to + OVERLAP));
    // Fast path: no digit, no '@', no secret word and no term/name/self hit -> nothing to find.
    const hasDigit = RE_FAST.test(slice);
    const secrets = RE_SECRET_HINT.test(slice);
    if (!hasDigit && !secrets && !c.typed && !(c.studioPage && c.nameHeur && RE_COMPANY_HINT.test(slice))) {
      let hit = false;
      if (c.termRe) { c.termRe.lastIndex = 0; hit = c.termRe.test(slice); }
      if (!hit && c.selfRe) { c.selfRe.lastIndex = 0; hit = c.selfRe.test(slice); }
      if (!hit && c.nameRe) { c.nameRe.lastIndex = 0; hit = c.nameRe.test(slice); }
      if (!hit) return out;
    }
    const cands = [];
    scanWindow(slice, from - sliceStart, to - sliceStart, c, cands, hasDigit, secrets);
    return resolve(guard(slice, cands), out, sliceStart);
  }

  // Whole string, in bounded windows.
  function findAll(text, opts) {
    if (typeof text !== 'string' || !text) return [];
    if (text.length <= MAX_SCAN) return findSensitive(text, opts);
    const out = [];
    for (let o = 0; o < text.length; o += MAX_SCAN) findSensitive(text, opts, o, out);
    return out;
  }

  // Drop header/greeting words at the edges: "From Jane Doe" -> "Jane Doe".
  function trimName(raw) {
    const parts = raw.split(/([ \t]+)/);
    let i = 0, j = parts.length - 1, offset = 0;
    while (i <= j && NOT_NAME.has(parts[i].toLowerCase())) { offset += parts[i].length + (parts[i + 1] || '').length; i += 2; }
    while (j >= i && NOT_NAME.has(parts[j].toLowerCase())) j -= 2;
    const kept = parts.slice(i, j + 1);
    const words = kept.filter((w, k) => k % 2 === 0).length;
    if (words < 2 || words > 3) return null;
    return { name: kept.join(''), offset };
  }

  function nearEmails(text, emails) {
    const out = [];
    for (const e of emails) {
      const bFrom = Math.max(0, e.start - 80);
      const mb = RE_NAME_BEFORE.exec(text.slice(bFrom, e.start));
      if (mb) {
        const t = trimName(mb[1]);
        if (t) {
          const s = bFrom + mb.index + mb[0].indexOf(mb[1]) + t.offset;
          out.push({ start: s, end: s + t.name.length, kind: 'name', name: t.name });
        }
      }
      const ma = RE_NAME_AFTER.exec(text.slice(e.end, e.end + 80));
      if (ma) {
        const t = trimName(ma[1]);
        if (t) {
          const s = e.end + ma[0].length - ma[1].length + t.offset;
          out.push({ start: s, end: s + t.name.length, kind: 'name', name: t.name });
        }
      }
    }
    return out;
  }

  // Capitalised 2-3 word names right before or after an email: "Jane Doe <jane@x.test>", "jane@x.test (Jane Doe)".
  // Returns [{ start, end, kind: 'name', name }].
  function namesNearEmails(text) {
    if (typeof text !== 'string' || text.indexOf('@') < 0) return [];
    const t = text.length > MAX_SCAN ? text.slice(0, MAX_SCAN) : text;
    const emails = [];
    run(emails, RE_EMAIL, t, 0, t.length, 'email', (m) => validEmail(m));
    return nearEmails(t, emails);
  }

  function redactText(text, opts, char) {
    if (typeof text !== 'string' || !text) return text;
    const ch = char === undefined || char === null || char === '' ? '•' : String(char)[0];
    const ms = findAll(text, opts);
    if (!ms.length) return text;
    let out = '', last = 0;
    for (const m of ms) { out += text.slice(last, m.start) + ch.repeat(m.end - m.start); last = m.end; }
    return out + text.slice(last);
  }

  function placeholderText(text, opts) {
    if (typeof text !== 'string' || !text) return text;
    const ms = findAll(text, opts);
    if (!ms.length) return text;
    let out = '', last = 0;
    for (const m of ms) { out += text.slice(last, m.start) + PLACEHOLDER[m.kind]; last = m.end; }
    return out + text.slice(last);
  }

  // DOM name heuristics (REVIEW 8.2, list 1-3). Selectors only; the DOM layers walk the page.
  const PERSON_SELECTORS = [
    '[email]', '[data-hovercard-id]', '[data-hovercard-owner-id]', '[data-name]',
    '[itemtype*="Person"] [itemprop="name"]', '[aria-label^="From:"]',
  ].join(',');
  const AVATAR_SELECTORS = [
    '[class*="avatar" i] img', '[class*="profile-photo" i] img', '[class*="profile-pic" i] img', '[class*="user-photo" i] img',
    '[role*="avatar" i] img', 'img[class*="avatar" i]', 'img[class*="profile" i]', 'img[class*="photo" i]',
    'img[alt*="profile" i]', 'img[alt*="avatar" i]',
  ].join(',');
  const NAME_AUTOCOMPLETE = ['name', 'given-name', 'family-name', 'additional-name', 'nickname', 'username'];
  const NAME_AUTOCOMPLETE_SELECTOR = NAME_AUTOCOMPLETE.map((a) => '[autocomplete~="' + a + '" i]').join(',');

  const nameHeuristics = { PERSON_SELECTORS, AVATAR_SELECTORS, NAME_AUTOCOMPLETE, NAME_AUTOCOMPLETE_SELECTOR, namesNearEmails, cleanName, isNameLike };

  root.ABX = root.ABX || {};
  root.ABX.detect = {
    MAX_SCAN, KINDS, PLACEHOLDER,
    findSensitive, findAll, redactText, placeholderText, namesNearEmails, isNameLike, cleanName, studioName,
    selfIdentifiers, selfTermsFromEmail, MIN_SELF, wordOk, nameOk, siteWords, profileHandle,
    typedHashes, typedTokens, typedFieldAllowed, redactLongTyped, newTypedKey, TYPED_BYTES, sha256, hmacFor,
    PERSON_SELECTORS, AVATAR_SELECTORS, NAME_AUTOCOMPLETE, NAME_AUTOCOMPLETE_SELECTOR, nameHeuristics,
    _internal: { luhn, mod97 },
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
