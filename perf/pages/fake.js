// Deterministic fake data shared by the perf pages (browser) and the server (node).
// Every name, email and phone number here is invented; they exist so the privacy blur can be exercised.
(function (root) {
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const FIRST = ['Amira', 'Bilal', 'Chloe', 'Daniel', 'Elena', 'Farah', 'George', 'Hina', 'Ivan', 'Julia', 'Kamran', 'Laila',
    'Mateo', 'Nadia', 'Omar', 'Priya', 'Quinn', 'Rania', 'Samuel', 'Tara', 'Usman', 'Vera', 'Wei', 'Ximena', 'Yusuf', 'Zara',
    'Aisha', 'Ben', 'Carmen', 'Dmitri', 'Esther', 'Fatima', 'Hugo', 'Ines', 'Jonas', 'Keiko', 'Lucas', 'Maya', 'Noah', 'Olga'];
  const LAST = ['Ahmed', 'Bennett', 'Castillo', 'Dubois', 'Evans', 'Fischer', 'Garcia', 'Hassan', 'Ivanova', 'Jensen', 'Khan',
    'Lopez', 'Morrison', 'Nakamura', 'Okafor', 'Patel', 'Qureshi', 'Rossi', 'Schmidt', 'Tanaka', 'Usman', 'Varga', 'Wright',
    'Xu', 'Yilmaz', 'Zimmerman', 'Bernard', 'Costa', 'Novak', 'Silva'];
  const COMPANY = ['Northwind Labs', 'Acme Robotics', 'Bluefin Health', 'Copperleaf Realty', 'Driftwood Media', 'Evergreen Dental',
    'Foxglove Studio', 'Granite Logistics', 'Harbor Legal', 'Ironbark Fitness', 'Juniper Foods', 'Kestrel Analytics'];
  const DOMAINS = ['gmail.com', 'outlook.com', 'yahoo.com', 'proton.me', 'northwind.io', 'acme.dev', 'bluefin.health'];
  const WORDS = ('quarterly report invoice meeting agenda follow up proposal contract renewal onboarding launch campaign budget ' +
    'review draft feedback schedule call demo pricing update shipment order refund ticket support account access password ' +
    'reminder webinar newsletter offer discount team offsite hiring candidate interview payroll tax filing deadline project ' +
    'roadmap sprint release notes bug fix design mockup analytics dashboard leads pipeline deal closed won lost').split(' ');
  function make(seed) {
    const r = rng(seed);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
    const person = () => {
      const first = pick(FIRST); const last = pick(LAST);
      const email = (first + '.' + last).toLowerCase() + (r() < 0.3 ? int(1, 99) : '') + '@' + pick(DOMAINS);
      const phone = r() < 0.5
        ? `+1 (${int(201, 989)}) ${int(200, 999)}-${String(int(0, 9999)).padStart(4, '0')}`
        : `+44 7${int(100, 999)} ${String(int(0, 999999)).padStart(6, '0')}`;
      return { first, last, name: first + ' ' + last, email, phone, company: pick(COMPANY) };
    };
    const sentence = (lo, hi) => { const n = int(lo, hi); const w = []; for (let i = 0; i < n; i++) w.push(pick(WORDS)); const s = w.join(' '); return s[0].toUpperCase() + s.slice(1); };
    return { r, pick, int, person, sentence };
  }
  const api = { rng, make, FIRST, LAST, COMPANY };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FakeData = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
