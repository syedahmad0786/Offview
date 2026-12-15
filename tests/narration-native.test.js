import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { installedVoices, synthesize } from '../agent/narration.mjs';

const pcm = Buffer.from('0000b6044afb0000', 'hex');
const text = `Don't run $(cmd); "Démo" & <speak>日本語</speak> [[slnc 10000]]`;
const catalog = Buffer.from(`Pty Language Age/Gender VoiceName File Other Languages
 5  af    --/M  Afrikaans          gmw/af
 2  en-us --/M  English_(America)  gmw/en-US  (en 3)
 5  yue   --/M  Cantonese          sit/yue
 5  yue   --/M  Cantonese_Latin    sit/yue-Latn-jyutping`);

function wave({ samples = pcm, streamed = false, channels = 1 } = {}) {
  const fmt = Buffer.from('524946460000000057415645666d742010000000010001002256000044ac000002001000', 'hex');
  fmt.writeUInt16LE(channels, 22);
  const padding = streamed ? Buffer.alloc(0) : Buffer.from('JUNK\x01\0\0\0x\0');
  const header = Buffer.from('data\0\0\0\0');
  const size = streamed ? 0x7ffff000 : samples.length;
  header.writeUInt32LE(size, 4);
  fmt.writeUInt32LE(size + 36 + padding.length, 4);
  return Buffer.concat([fmt, padding, header, samples]);
}

test('missing local engines report no voices and cannot synthesize', async () => {
  for (const platform of ['win32', 'linux', 'darwin', 'other']) {
    const opts = { platform, exists: () => false, run: async () => { throw new Error('unavailable'); } };
    assert.deepEqual(await installedVoices(opts), []);
    await assert.rejects(synthesize('missing', text, opts), /unavailable|not installed/i);
  }
});

test('Windows sends literal Unicode and the chosen id over stdin, and returns raw PCM', async () => {
  const en = { id: 'TTS_MS_EN-US_ZIRA_11.0', name: 'Microsoft Zira Desktop', lang: 'en-US' };
  const fr = { id: 'fr', name: 'Hortense', lang: 'fr-FR' };
  const requests = [];
  const opts = { platform: 'win32', run: async (file, args, input) => {
    assert.match(file, /WindowsPowerShell[/\\]v1\.0[/\\]powershell\.exe$/i);
    assert.ok(!args.join(' ').includes(text) && !args.join(' ').includes(en.id));
    const request = JSON.parse(input);
    requests.push(request);
    return request.voiceId ? pcm : Buffer.from(JSON.stringify([fr, en]));
  } };
  assert.deepEqual(await installedVoices(opts), [en, fr]);
  assert.deepEqual(await synthesize(en.id, text, opts), { pcm, sampleRate: 22050 });
  assert.deepEqual(requests, [{}, { voiceId: en.id, text }]);
});

test('eSpeak uses the selected installed file, not a language guess, and strips the streamed WAV header', async () => {
  const calls = [];
  const opts = { platform: 'linux', exists: file => file === '/usr/bin/espeak',
    run: async (file, args, input) => {
      assert.equal(file, '/usr/bin/espeak');
      if (args.includes('--voices')) return catalog;
      calls.push({ args, input });
      return wave({ streamed: true });
    } };
  const list = await installedVoices(opts);
  assert.deepEqual(list[0], { id: 'gmw/en-US', name: 'English (America)', lang: 'en-US' });
  assert.equal(new Set(list.map(v => v.id)).size, 4);
  await assert.rejects(synthesize('not installed', text, opts), /not installed/i);
  const line = '🌎'.repeat(120);
  assert.deepEqual(await synthesize(list[0].id, line, opts), { pcm, sampleRate: 22050 });
  assert.equal(calls.length, 1);
  const [{ args, input }] = calls;
  assert.equal(args[args.indexOf('-v') + 1], list[0].id);
  assert.ok(args.includes('--stdin') && args.includes('--stdout') && !args.join(' ').includes(line));
  assert.equal(input, line);
  await synthesize(list[0].id, text, opts);
  assert.equal(calls[1].input, text.replace('[[', '[ ['));
});

test('say accepts multi-word installed voices, skips padded chunks, and removes output even on error', async () => {
  const outputs = [];
  const opts = { platform: 'darwin', run: async (file, args, input) => {
    assert.equal(file, '/usr/bin/say');
    if (args.includes('?')) return Buffer.from('Céline   fr_FR  # Bonjour\nFlo (English (US))   en_US   # Hi');
    assert.equal(args[args.indexOf('-v') + 1], 'Flo (English (US))');
    assert.ok(!args.join(' ').includes(text));
    assert.equal(input, text.replace('[[', '[ ['));
    const out = args[args.indexOf('-o') + 1];
    outputs.push(out);
    writeFileSync(out, wave());
    if (outputs.length > 1) throw new Error('say failed');
  } };
  const [voice] = await installedVoices(opts);
  assert.deepEqual(voice, { id: 'Flo (English (US))', name: 'Flo (English (US))', lang: 'en-US' });
  assert.deepEqual(await synthesize(voice.id, text, opts), { pcm, sampleRate: 22050 });
  await assert.rejects(synthesize(voice.id, text, opts), /failed/);
  assert.equal(outputs.length, 2);
  assert.ok(outputs.every(file => !existsSync(dirname(file))));
});

test('empty, oversized and non-text requests do not start speech', async () => {
  const opts = { platform: 'win32', run: () => assert.fail('unexpected engine invocation') };
  for (const line of [null, 1, '', ' \n', 'x\0y', '🌎'.repeat(120) + 'x']) {
    await assert.rejects(synthesize('test', line, opts), /text/i);
  }
  await assert.rejects(synthesize('', text, opts), /voice/i);
});

test('empty, silent, truncated and non-mono audio is rejected', async () => {
  for (const data of [Buffer.alloc(0), Buffer.alloc(128), Buffer.from([1, 2, 3]), wave()]) {
    await assert.rejects(synthesize('test', text, { platform: 'win32', run: async () => data }), /audio|silent/i);
  }
  for (const data of [Buffer.from('not audio'), wave().subarray(0, -2), wave({ channels: 2 }), wave({ samples: Buffer.alloc(32) })]) {
    const opts = { platform: 'linux', exists: () => true, run: async (_, args) => args.includes('--voices') ? catalog : data };
    await assert.rejects(synthesize('gmw/en-US', text, opts), /audio|silent/i);
  }
});

test('the local engine produces non-silent mono PCM when installed', async t => {
  const voices = await installedVoices();
  if (!voices.length) return t.skip('No local speech voices on this machine');
  const { pcm, sampleRate } = await synthesize(voices[0].id, 'Here is the result.');
  assert.ok(Buffer.isBuffer(pcm) && pcm.length % 2 === 0 && pcm.length > sampleRate / 2);
  assert.notEqual(pcm.toString('ascii', 0, 4), 'RIFF');
  assert.ok(sampleRate >= 8000 && pcm.some(byte => byte !== 0));
  t.diagnostic(`${voices.length} voices; ${voices[0].name}: ${pcm.length} bytes at ${sampleRate} Hz`);
});
