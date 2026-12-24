import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cwd = import.meta.dirname;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'encoder-'));
const run = (tool, ...args) => execFileSync(tool, args, { cwd, stdio: 'inherit', timeout: 30000 });
try {
  const exe = path.join(dir, 'test.exe');
  run('cc', '-shared', '-fPIC', 'fake-mft.c', '-o', path.join(dir, 'fake.so'));
  run('mcs', '-unsafe', '-langversion:5', '../../agent/window-encoder.cs', 'window-encoder-test.cs', '-out:' + exe);
  fs.writeFileSync(exe + '.config', `<configuration>
    <dllmap dll="mfplat.dll" target="fake.so"/>
    <dllmap dll="ole32.dll" target="fake.so"/>
  </configuration>`);
  run('mono', exe);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
