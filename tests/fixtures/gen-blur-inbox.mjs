// Generates tests/fixtures/blur-inbox.html (a static Gmail-like inbox, 200 rows) and
// tests/fixtures/blur-inbox.json (the planted sensitive and must-stay-clear strings).
// Static on purpose: replay iframes run no scripts, so the page must not need any.
// Run: node tests/fixtures/gen-blur-inbox.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const PEOPLE = [
  ['Jane Doe', 'jane.doe@acme.test'], ['Ali Raza', 'ali.raza@brightpath.test'], ['Maria Garcia', 'maria.garcia@contoso.test'],
  ['Omar Farooq', 'omar@farooq-legal.test'], ['Sophie Turner', 'sophie.t@northwind.co.test'], ['Hamza Sheikh', 'hamza.sheikh@gmail.test'],
  ['Priya Nair', 'priya@lumen.test'], ['Daniel Kim', 'dkim@fabrikam.test'], ['Ayesha Khan', 'ayesha.khan@clinicplus.test'],
  ['Lucas Silva', 'lucas@silvaimoveis.com.test'],
];
const PHONES = ['+92 300 1234567', '0300-1234567', '(415) 555-0132', '+1 415 555 0132', '+44 20 7946 0958', '415.555.0132'];
const SECRETS = [
  ['card', '4111 1111 1111 1111'], ['iban', 'PK36 SCBL 0000 0011 2345 6702'], ['account', '12345678901'],
  ['id', '550e8400-e29b-41d4-a716-446655440000'], ['id', 'sk_live_51HxYzAbCdEf12345678'], ['address', '221B Baker Street'],
  ['address', 'House 12, Street 5, Sector F-7/2'],
];
const CLEAR = ['2026-12-09', '09/12/2026', '9 Dec 2026', '09.12.2026', '14:35', '10:30:00', '2:05 PM', '$1,234.56', 'PKR 12,000',
  'v1.109.2.0', 'v2.3', '45%', '2026', '12 items', '10-20', '3 Steps Ahead'];
const SUBJECTS = ['Quarterly report', 'Invoice for December', 'Re: onboarding call', 'Pipeline update', 'Contract draft',
  'Your order has shipped', 'Weekly sync notes', 'Lead follow-up', 'Agent run summary', 'Renewal reminder'];

const rows = [];
const sensitive = new Set();
const clear = new Set();
const uncaught = [];
for (let i = 0; i < 200; i++) {
  const [name, email] = PEOPLE[i % PEOPLE.length];
  const phone = PHONES[i % PHONES.length];
  const [, secret] = SECRETS[i % SECRETS.length];
  const fp = [CLEAR[i % CLEAR.length], CLEAR[(i * 7 + 3) % CLEAR.length]];
  sensitive.add(email); sensitive.add(name); sensitive.add(phone); sensitive.add(secret);
  fp.forEach((c) => clear.add(c));
  const subject = pick(SUBJECTS);
  const hh = String(8 + (i % 10)).padStart(2, '0'), mm = String((i * 13) % 60).padStart(2, '0');
  rows.push(`<tr class="row${i % 3 ? '' : ' unread'}">
  <td class="who"><span class="avatar"><img alt="${esc(name)}" src="data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='28' height='28'%3E%3Ccircle cx='14' cy='14' r='14' fill='%23${(0x3b82f6 + i * 9973).toString(16).slice(-6)}'/%3E%3C/svg%3E"></span><span class="sender" email="${esc(email)}" name="${esc(name)}">${esc(name)}</span></td>
  <td class="subj"><b>${esc(subject)}</b> <span class="snip">- Reach me at <span class="ph">${esc(phone)}</span>; ref <span class="sec">${esc(secret)}</span>. Updated <span class="fp">${esc(fp[0])}</span>, see <span class="fp">${esc(fp[1])}</span>.</span></td>
  <td class="when"><span class="fp">${hh}:${mm}</span></td>
</tr>`);
  clear.add(`${hh}:${mm}`);
}

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Inbox (200) - fixture</title>
<style>
  body { margin: 0; font: 13px/1.4 system-ui, sans-serif; color: #1f1d1a; background: #f6f3ee; }
  header { display: flex; gap: 16px; align-items: center; padding: 10px 16px; background: #fff; border-bottom: 1px solid #e5e0d8; }
  header .me { margin-left: auto; display: flex; gap: 8px; align-items: center; }
  main { display: grid; grid-template-columns: 1fr 300px; gap: 12px; padding: 12px; }
  table { width: 100%; border-collapse: collapse; background: #fff; }
  td { padding: 6px 8px; border-bottom: 1px solid #efebe4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 560px; }
  tr.unread b, tr.unread .sender { font-weight: 700; }
  .who { width: 210px; } .when { width: 60px; text-align: right; color: #6b645a; }
  .avatar img { width: 22px; height: 22px; border-radius: 50%; vertical-align: middle; margin-right: 8px; }
  .snip { color: #6b645a; }
  aside { background: #fff; padding: 12px; border: 1px solid #e5e0d8; border-radius: 8px; align-self: start; }
  aside h3 { margin: 0 0 8px; font-size: 13px; }
  aside dd { margin: 0 0 8px; }
  label { display: block; margin-top: 8px; font-size: 12px; color: #6b645a; }
  input { width: 100%; box-sizing: border-box; padding: 4px 6px; }
  footer { padding: 8px 16px; color: #6b645a; }
</style>
</head>
<body>
<header>
  <strong>Inbox</strong><span>200 conversations</span><span class="fp-h">Last sync 14:35</span>
  <span class="me"><span class="avatar"><img alt="Tovan Mirello" src="data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='28' height='28'%3E%3Ccircle cx='14' cy='14' r='14' fill='%23e8590c'/%3E%3C/svg%3E"></span><span id="me-email">tovan@offview.test</span></span>
</header>
<main>
<table id="inbox"><tbody>
${rows.join('\n')}
</tbody></table>
<aside id="contact">
  <h3>Contact</h3>
  <dl>
    <dt>From</dt><dd id="c-from">Jane Doe &lt;jane.doe@acme.test&gt;</dd>
    <dt>Phone</dt><dd>+44 20 7946 0958</dd>
    <dt>Card</dt><dd>5500 0000 0000 0004</dd>
    <dt>IBAN</dt><dd>GB82 WEST 1234 5698 7654 32</dd>
    <dt>Address</dt><dd>1600 Pennsylvania Avenue NW</dd>
    <dt>Record</dt><dd>507f1f77bcf86cd799439011</dd>
    <dt>Note</dt><dd id="c-note">Spoke with Zainab Malik about the renewal.</dd>
    <dt>Build</dt><dd class="fp-a">Chrome 159.0.8154.6, 12.5% faster, pages 10-20</dd>
  </dl>
  <label>Full name<input id="f-name" autocomplete="name" value="Jane Doe"></label>
  <label>Work email<input id="f-email" type="email" value="jane.doe@acme.test"></label>
  <label>Search<input id="f-search" value="quarterly report 2026"></label>
  <label>Password<input id="f-pass" type="password" value="hunter2hunter2"></label>
</aside>
</main>
<footer>Offview fixture v1.109.2.0 - 9 Dec 2026 - 200 rows</footer>
<script>
  // Standalone only (replay iframes run no scripts): ?mutate rewrites 50 snippets every 100 ms.
  if (location.search.includes('mutate')) {
    const snips = [...document.querySelectorAll('.snip .ph')];
    let k = 0;
    setInterval(() => {
      for (let j = 0; j < 50; j++) {
        const el = snips[(k + j) % snips.length];
        el.firstChild.data = (k + j) % 2 ? '+92 321 765432' + (j % 10) : 'call at 14:' + String(j).padStart(2, '0');
      }
      k += 50;
    }, 100);
  }
</script>
</body>
</html>
`;

fs.writeFileSync(path.join(dir, 'blur-inbox.html'), html);
// Extra plants outside the rows.
['+44 20 7946 0958', '5500 0000 0000 0004', 'GB82 WEST 1234 5698 7654 32', '1600 Pennsylvania Avenue NW', '507f1f77bcf86cd799439011',
  'tovan@offview.test'].forEach((s) => sensitive.add(s));
['200 conversations', 'Last sync 14:35', 'Chrome 159.0.8154.6', '12.5%', 'pages 10-20', 'v1.109.2.0', '9 Dec 2026', '200 rows'].forEach((s) => clear.add(s));
uncaught.push({ text: 'Zainab Malik', why: 'a name in free text with no markup and no nearby email is not detected' });
fs.writeFileSync(path.join(dir, 'blur-inbox.json'), JSON.stringify({
  sensitive: [...sensitive], clear: [...clear], uncaught,
  elements: { blurred: ['#f-name', '.avatar img'], fieldValueBlurred: ['#f-email'], notBlurred: ['#f-search'] },
}, null, 2) + '\n');
console.log(`rows ${rows.length}, sensitive ${sensitive.size}, clear ${clear.size}`);
