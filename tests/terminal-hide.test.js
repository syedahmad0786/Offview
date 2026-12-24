import test from 'node:test';
import assert from 'node:assert/strict';
import { hideBack, typedKeys, createHider, hideKeys, hideTyped, knownSecrets } from '../agent/terminal-hide.mjs';

const KEY = 'sk-madeup-A1b2C3d4E5f6G7h8I9j0K1l2', GH = 'ghp_' + 'MadeUp0123456789abcdefABCDEF01234567', KNOWN = 'made-up-pass-phrase-77';
const TOKEN = 'ab12'.repeat(16);
const BLOCK = 'RSA PRIV' + 'ATE KEY-----', PEM = '-----BEGIN ' + BLOCK + '\nTWFkZXVwIGtleQ==\nbW9yZSBtYWRlIHVw\n-----END RSA PRIVATE KEY-----';
const plain = s => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const cases = {
  shape: [`key ${KEY} end\n`, [KEY]],
  'in quotes': [`{"a":"${GH}"}\n`, [GH]],
  colours: [`x \x1b[1m${KEY.slice(0, 9)}\x1b[31m${KEY.slice(9)}\x1b[0m done\n`, [KEY]],
  known: [`value ${KNOWN} there\n`, [KNOWN]],
  labelled: ['password: hunter2-made-up\nnext\n', ['hunter2-made-up']],
  assigned: ['export API_TOKEN=madeupvalue123\n', ['madeupvalue123']],
  header: ['> Authorization: Basic bWFkZTp1cA==\n> Accept: */*\n', ['bWFkZTp1cA==']],
  address: ['git clone https://me:madeup-pw-1@example.test/x.git\n', ['madeup-pw-1']],
  pem: [`before\n${PEM}\nafter\n`, ['TWFkZXVwIGtleQ==', 'bW9yZSBtYWRlIHVw']],
  offview: [`{"address":"ws://127.0.0.1:41234/${'0f'.repeat(32)}","token":"${TOKEN}"}\n`, [TOKEN, '0f'.repeat(32)]],
  asked: ['[sudo] password for ada: made-up 9 up\r\nnext\n', ['made-up 9']],
  'asked twice, with no end': ['[sudo] password for ada: made-up 9 up\nPassword for bob: other 8 up', ['made-up 9', 'other 8', '8 up']],
  'asked with no end': ['Enter passphrase: made-up 9 up', ['made-up 9', '9 up']],
  'asked for a key': ["Enter passphrase for key '/home/ada/.ssh/id': made-up 9 up\nnext\n", ['made-up 9']],
  'asked with an address': ["Password for 'https://ada@git.example': made-up-9\nnext\n", ['made-up-9']],
  'asked again': ['Retype new password (min 8): made-up 9 up\nnext\n', ['made-up 9']],
  'a variable': ['PGPASSWORD=made-up-9 psql\n', ['made-up-9']],
  'JSON in JSON': ['{"body":"{\\"password\\":\\"made-up-9\\"}"}\n', ['made-up-9']],
  'a character nobody sees': [`x ${GH.slice(0, 12)}\x00${GH.slice(12, 20)}\u200b${GH.slice(20)} y\n`, [GH, GH.slice(12, 20), GH.slice(20)]],
  'end of output': [`last ${KEY}`, [KEY]],
};

for (const [name, [text, secrets]] of Object.entries(cases)) {
  test(`${name}: the same words are hidden wherever the output is cut`, () => {
    const whole = hideKeys(text, { known: [KNOWN] });
    for (const s of secrets) assert.ok(!plain(whole).includes(s), whole);
    assert.match(whole, /\[secret\]/);
    for (let cut = 1; cut < text.length; cut++) {
      const h = createHider({ known: [KNOWN] });
      assert.equal(h.push(text.slice(0, cut)) + h.push(text.slice(cut)) + h.end(), whole, `cut at ${cut}`);
    }
    const h = createHider({ known: [KNOWN] });
    let out = '';
    for (const ch of text) { out += h.push(ch); for (const s of secrets) assert.ok(!plain(out).includes(s.slice(0, 8)), out); }
    assert.equal(out + h.end(), whole, 'one character at a time');
  });
}

test('ordinary output is not changed, and only a possible key waits', () => {
  const text = 'ok 12 - reads sk files\r\n\x1b[32m 50%\x1b[0m ####....\rcommit 8f2c1d6a4b\n\u00e9\u2713 tokens: 40\nsee https://example.test/a?b=c\n';
  assert.equal(hideKeys(text), text);
  const h = createHider();
  assert.equal(h.push('Compiling 12%'), 'Compiling 12%');
  assert.equal(h.push('\rCompiling 13%'), '\rCompiling 13%');
  assert.equal(h.push(' using sk-'), ' using ');
  assert.equal(h.push('ip it\n'), 'sk-ip it\n');
  assert.equal(h.waiting, 0);
});

test('words about passwords are not taken for one', () => {
  const text = 'ok 4 - password reset: works\nChecking password rules: 3 files ok\nnew build of the password page: ok\nPGPASSWORD=$PW psql\nOLDPWD=/work\nBYPASS=enabled COMPASS=north\n';
  assert.equal(hideKeys(text), text);
});

test('a password given to a well-known program is hidden in the command, and nothing else is', () => {
  const P = 'Zebra-made-9up';
  for (const cmd of [`curl -s -u ada:${P} https://x.test`, `curl https://x.test --user "ada:${P}"`, `sshpass -p ${P} ssh h`, `sshpass -p'${P}' ssh h`, `mysql -u root -p${P} db`, `mysqldump -h x -p"${P}" db`,
    `docker login -u ada -p ${P} r.test`, `echo '${P}' | sudo -S ls`, `echo ${P} | docker login -u ada --password-stdin`, `printf "%s\\n" ${P} | sudo -kS id`, `sudo -S ls <<< '${P}'`,
    `openssl enc -pass pass:${P}`, `redis-cli -h x -a ${P} ping`, `ConvertTo-SecureString "${P}" -AsPlainText`, `curl "https://x.test/?a=1&b=2" \\\n  -u ada:${P}`, `bash -c "echo ${P} | sudo -S ls"`, `cd x && podman login r.test -p ${P}; ls`]) {
    const heard = [];
    assert.equal(hideTyped(cmd, v => heard.push(v)), cmd.replace(P, '[secret]'));
    assert.deepEqual(heard, [P], cmd);
  }
  for (const cmd of ['ssh -p 2222 host', 'mkdir -p a/b', 'docker run -p 80:80 x', 'curl -u "$U:$P" x', 'sshpass -p "$PW" ssh h', 'mysql -p db', 'echo hello | sudo tee x', 'git log -p main', 'npm login', 'curl http://localhost:3000/a', 'echo done; sudo -S ls', 'npm run test:pass:12', 'login -p alice', 'su -c "login -p alice"', 'BYPASS=enabled make'])
    assert.equal(hideTyped(cmd), cmd);
  const began = performance.now();
  // four times the length may take about four times as long, not sixteen
  for (const part of ['echo a ', 'curl -u ', 'curl ', 'sudo ', 'sudo -S ', 'login -p', 'docker login ', 'mysql ', 'openssl ', 'echo a | sudo ', 'echo "', "'", '\\\n', 'new password ']) {
    const text = part.repeat(160000 / part.length), t0 = performance.now();
    hideTyped(text);
    assert.ok(performance.now() - t0 < 400, part + performance.now());
  }
  assert.ok(performance.now() - began < 3000, 'long commands stay cheap: ' + (performance.now() - began));
});

test('a value hidden in a command line is known for its output, and the name of a thing is not', () => {
  const P = 'Zebra-made-9up';
  for (const cmd of [`db --password ${P}`, `db --password="${P}" x`, `PGPASSWORD=${P} psql`, `curl postgres://ada:${P}@h/db`, `curl -H "Authorization: Bearer ${P}" https://x.test`, `curl -H 'x-api-key: ${P}' https://x.test`, `mysql -p${P} db`])
    assert.ok(typedKeys(cmd).includes(P), cmd);
  for (const cmd of ['DB_PASSWORD=$MY_PW1 run', 'npx test --password src/auth.test.js', 'git commit -m "password: reset-flow broken"', 'db --password-file /tmp/pw1.txt', 'npm test'])
    assert.deepEqual(typedKeys(cmd), [], cmd);
});

test('a value learned later is hidden in the pieces that wait, across their cuts and colours', () => {
  const parts = [[0, 'a Kes'], [1, 'tr\x1b[1mel-9174 b '], [2, 'Kestrel-']];
  assert.equal(hideBack(parts, 'Kestrel-9174'), true);
  assert.deepEqual(parts, [[0, 'a [secret]'], [1, '\x1b[1m b '], [2, '[secret]']]);
  assert.equal(hideBack([[0, 'nothing of it']], 'Kestrel-9174'), false);
});

test('a private key hides before its last line has come', () => {
  const h = createHider();
  const early = h.push('a\n' + PEM.slice(0, 60));
  assert.ok(!early.includes('TWFk'));
  assert.ok(!(early + h.end()).includes('TWFk'));
});

test('a long word with no end is hidden rather than kept in memory', () => {
  const h = createHider();
  let out = '';
  for (let i = 0; i < 40; i++) out += h.push(i ? 'a1'.repeat(500) : 'sk-' + 'a1'.repeat(500));
  assert.ok(h.waiting <= 17000);
  assert.ok(!(out + h.end()).includes('a1'.repeat(200)));
});

test('secrets of the environment are known by their names', () => {
  assert.deepEqual(knownSecrets({ OPENAI_API_KEY: 'made-up-value-1', HOME: '/home/me/x', DB_PASSWORD: 'made-up-value-2', TOKEN_COUNT: '12345', KEYBOARD: 'something', SSH_AUTH_SOCK: '/tmp/agent.sock' }), ['made-up-value-1', 'made-up-value-2']);
});

test('link targets and titles are not drawn, so they are not saved', () => {
  const text = `a \x1b]8;;https://x.test/?t=${KEY}&u=${KNOWN}\x07link\x1b]8;;\x1b\\ b\x1b]0;${KNOWN}\x07 \x1bPq${KNOWN}\x1b\\\x1b[1mc\x1b[0m\n`;
  for (let cut = 1; cut < text.length; cut++) {
    const h = createHider({ known: [KNOWN] });
    assert.equal(h.push(text.slice(0, cut)) + h.push(text.slice(cut)) + h.end(), 'a link b \x1b[1mc\x1b[0m\n', `cut at ${cut}`);
  }
  const secret = Buffer.from('made up clipboard '.repeat(2000)).toString('base64');
  for (const [start, stop] of [['\x1b]52;c;', '\x07'], ['\x1b]52;c;', '\x1b\\'], ['\x1bPq', '\x1b\\']]) for (const size of [1, 7, 4095, 4096, 5000, 8192, 1e6]) {
    const h = createHider(), all = 'a ' + start + secret + stop + 'b\nc\n';
    let out = '';
    for (let i = 0; i < all.length; i += size) out += h.push(all.slice(i, i + size));
    assert.equal(out + h.end(), 'a b\nc\n', `${JSON.stringify(start + stop)} in pieces of ${size}`);
  }
  const split = createHider(), around = 'password: hunt' + '\x1b]52;c;' + secret + '\x07' + 'er2-made-up next\n';
  assert.equal([...around.match(/[^]{1,700}/g)].map(p => split.push(p)).join('') + split.end(), 'password: [secret] next\n', 'a held word goes on after it');
  const wrapped = secret.replace(/.{76}/g, '$&\n');
  for (const size of [1000, 8192, 1e7]) {
    const h = createHider(), all = 'a \x1b]52;c;' + wrapped.repeat(size === 8192 ? 40 : 1) + '\x07b\n';
    let out = '';
    for (let i = 0; i < all.length; i += size) out += h.push(all.slice(i, i + size));
    assert.equal(out + h.end(), 'a b\n', 'line ends inside a copied text');
  }
  assert.equal(hideKeys('a \x1b]0;' + 'x'.repeat(9000) + '\nnext\n'), 'a \nnext\n', 'a start with no end costs its line, not the rest');
  for (const open of [`x \x1b]0;${KNOWN}`, `x \x1b]8;;${'a/'.repeat(4000)}${KNOWN}\x07y\n`]) assert.ok(!hideKeys(open, { known: [KNOWN] }).includes(KNOWN));
});
