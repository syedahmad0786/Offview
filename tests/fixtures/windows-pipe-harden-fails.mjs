// Preload for the Windows native smoke (node --import): the host's access-list step takes four seconds and then
// reports failure, so the smoke can watch what the host does before the list is settled and after it is refused.
import { registerHooks } from 'node:module';

const real = 'export async function hardenPipe(';
const standIn = "export async function hardenPipe() { await new Promise((done) => setTimeout(done, 4000)); return { ok: false, state: 'unknown', detail: 'forced by the fixture' }; }\nasync function realHardenPipe(";
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith('/agent/winacl.mjs')) return result;
    const source = Buffer.from(result.source).toString('utf8');
    if (!source.includes(real)) throw new Error('hardenPipe was not found in ' + url);
    return { ...result, source: source.replace(real, standIn) };
  },
});
