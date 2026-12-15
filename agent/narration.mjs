import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { powershellPath } from './winacl.mjs';

const maxBytes = 8 * 1024 * 1024;
const espeakStreamSize = 0x7ffff000;
const sampleRate = 22050;
const speech = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$request = ConvertFrom-Json -InputObject $reader.ReadToEnd()
$synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()
$stream = [IO.MemoryStream]::new()
try {
  $voices = @(foreach ($voice in $synth.GetInstalledVoices()) {
    if ($voice.Enabled) {
      $info = $voice.VoiceInfo
      @{ id = $info.Id; name = $info.Name; lang = $info.Culture.Name }
    }
  })
  if ($request.voiceId) {
    $selected = $voices | Where-Object { $_.id -ceq $request.voiceId }
    if (!$selected) { exit 2 }
    $synth.SelectVoice($selected.name)
    $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(${sampleRate},
      [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
    $synth.SetOutputToAudioStream($stream, $format)
    $synth.Speak([string]$request.text)
    $bytes = $stream.ToArray()
  } else {
    $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $voices -Compress))
  }
  [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
} finally {
  $synth.Dispose()
  $stream.Dispose()
}`;

function invoke(file, args, input) {
  return new Promise((resolve, reject) => {
    const options = { encoding: 'buffer', windowsHide: true, timeout: 15000, killSignal: 'SIGKILL', maxBuffer: maxBytes };
    const child = execFile(file, args, options, (error, out) => {
      if (!error) return resolve(out);
      if (error.code === 'ENOENT') return reject(new Error('Local speech is unavailable.'));
      if (error.code === 2 && file === powershellPath()) return reject(new Error('The selected voice is not installed.'));
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new Error('Speech audio is too large.'));
      reject(new Error(error.killed ? 'Local speech timed out.' : 'Local speech failed.'));
    });
    child.stdin.on('error', () => reject(new Error('Could not send text to the local voice.')));
    child.stdin.end(input);
  });
}

function windows(run, request) {
  return run(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', speech], JSON.stringify(request));
}

function language(tag) {
  try { return Intl.getCanonicalLocales(tag.replaceAll('_', '-'))[0]; }
  catch { return tag.match(/^[a-z]{2,3}\b/i)?.[0] || 'und'; }
}

async function unixVoices(platform, run, exists) {
  const mac = platform === 'darwin';
  const file = mac ? '/usr/bin/say' : platform === 'linux' &&
    ['/usr/bin/espeak-ng', '/usr/local/bin/espeak-ng', '/usr/bin/espeak', '/usr/local/bin/espeak'].find(exists);
  if (!file) return { voices: [] };
  const out = await run(file, mac ? ['-v', '?'] : ['--voices']);
  const voices = [];
  for (const line of out.toString().split(/\r?\n/)) {
    if (mac) {
      const match = line.trim().match(/^(.+?)\s+([\w-]+)\s+#/);
      if (match) voices.push({ id: match[1], name: match[1], lang: language(match[2]) });
    } else {
      const match = line.match(/^\s*\d+\s+([\w-]+)\s+\S+\s+(\S+)\s+(\S+)/);
      if (match) voices.push({ id: match[3], name: match[2].replaceAll('_', ' ').trim(), lang: language(match[1]) });
    }
  }
  return { file, voices };
}

export async function installedVoices({ platform = process.platform, run = invoke, exists = existsSync } = {}) {
  try {
    const voices = platform === 'win32' ? JSON.parse(await windows(run, {})) : (await unixVoices(platform, run, exists)).voices;
    const rank = ({ lang }) => lang === 'en-US' ? 0 : /^en(?:-|$)/i.test(lang) ? 1 : 2;
    return voices.sort((a, b) => rank(a) - rank(b));
  } catch {
    return [];
  }
}

function isWave(bytes) {
  return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE';
}

function audio(pcm, rate) {
  if (!pcm.length || pcm.length % 2 || isWave(pcm) || rate < 8000 || rate > 96000) throw new Error('Invalid or empty speech audio.');
  const first = pcm.readInt16LE();
  for (let i = 2; i < pcm.length; i += 2) {
    if (Math.abs(pcm.readInt16LE(i) - first) > 32) return { pcm, sampleRate: rate };
  }
  throw new Error('The local voice returned silent audio.');
}

function wave(bytes) {
  if (!isWave(bytes)) throw new Error('Invalid speech audio.');
  let rate;
  for (let i = 12; i + 8 <= bytes.length;) {
    const id = bytes.toString('latin1', i, i + 4);
    const size = bytes.readUInt32LE(i + 4);
    i += 8;
    if (id === 'data' && rate) {
      const end = size === espeakStreamSize ? bytes.length : i + size;
      if (end <= bytes.length) return audio(bytes.subarray(i, end), rate);
    }
    if (i + size > bytes.length) break;
    if (id === 'fmt ') {
      if (size < 16 || bytes.readUInt16LE(i) !== 1 || bytes.readUInt16LE(i + 2) !== 1 || bytes.readUInt16LE(i + 14) !== 16) break;
      rate = bytes.readUInt32LE(i + 4);
    }
    i += size + (size % 2);
  }
  throw new Error('Expected 16-bit mono speech audio.');
}

async function say(run, file, voice, text) {
  const dir = await mkdtemp(join(tmpdir(), 'offview-speech-'));
  const out = join(dir, 'line.wav');
  try {
    await run(file, ['-v', voice, '-o', out, '--file-format=WAVE', `--data-format=LEI16@${sampleRate}`, '--channels=1', '-f', '-'], text);
    if ((await stat(out)).size > maxBytes) throw new Error('Speech audio is too large.');
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function synthesize(voiceId, text, { platform = process.platform, run = invoke, exists = existsSync } = {}) {
  if (typeof voiceId !== 'string' || voiceId.length > 512 || !voiceId.trim()) throw new Error('Choose an installed voice.');
  if (typeof text !== 'string' || text.length > 240 || !text.trim() || /[\0-\x08\x0b\x0c\x0e-\x1f]/.test(text)) {
    throw new Error('Provide 1–240 characters of plain text.');
  }
  if (platform === 'win32') return audio(await windows(run, { voiceId, text }), sampleRate);
  const { file, voices } = await unixVoices(platform, run, exists);
  if (!file) throw new Error('Local speech is unavailable.');
  const voice = voices.find(v => v.id === voiceId);
  if (!voice) throw new Error('The selected voice is not installed.');
  const plain = text.replace(/\[(?=\[)/g, '[ ');
  return wave(platform === 'darwin' ? await say(run, file, voice.id, plain)
    : await run(file, ['-v', voice.id, '-b', '1', '--stdin', '--stdout'], plain));
}
