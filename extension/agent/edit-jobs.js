import { AgentError } from './protocol.js';

export const EDIT_JOBS = 'abxEditJobs';
const lifetime = 30 * 60 * 1000;
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const digest = async (handle) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(handle))));
const denied = () => new AgentError('forbidden', 'This edit prompt is invalid, expired or no longer active.', 'Ask the person to copy a new prompt in Studio > Edits.');

export function createEditJobs({ storage, getSession, now = Date.now }) {
  let pending = Promise.resolve();
  function serial(fn) {
    const result = pending.then(fn);
    pending = result.catch(() => {});
    return result;
  }
  const read = async () => ((await storage.get(EDIT_JOBS))[EDIT_JOBS] || []).filter((j) => j.expiresAt > now());
  const write = (jobs) => storage.set({ [EDIT_JOBS]: jobs });
  const matches = (s, job) => !!s?.endedAt && !s.discardedAt && !s.pendingScreenTrim && !!s.sourceRevision &&
    s.id === job.id && s.sourceRevision === job.revision;

  async function check(hash, id, consume = false) {
    const jobs = await read();
    const job = jobs.find((j) => j.hash === hash);
    if (!job || (id != null && id !== 'latest' && id !== job.id)) throw denied();
    const session = await getSession(job.id);
    if (!matches(session, job) || job.expiresAt <= now()) throw denied();
    if (consume) await write(jobs.filter((j) => j !== job));
    return session;
  }

  return {
    async issue(id, revision) {
      const editHandle = 'edit~' + hex(crypto.getRandomValues(new Uint8Array(32)));
      const hash = await digest(editHandle);
      return serial(async () => {
        if (!matches(await getSession(id), { id, revision })) throw new AgentError('conflict', 'This recording changed or is still saving. Reload Studio and try again.');
        const jobs = await read();
        const expiresAt = now() + lifetime;
        await write([...jobs.filter((j) => j.id !== id), { id, revision, hash, expiresAt }]);
        return { editHandle, expiresAt, hash };
      });
    },
    revoke(id, hash) {
      return serial(async () => {
        const jobs = await read();
        const keep = jobs.filter((j) => j.id !== id || (hash && j.hash !== hash));
        if (keep.length === jobs.length) return false;
        await write(keep);
        return true;
      });
    },
    active() {
      return serial(read);
    },
    async authorize(cmd, args) {
      if (!['media.storyboard', 'direction.schema', 'media.direct'].includes(cmd) || args.sessionKey != null) throw denied();
      if (cmd === 'media.direct' && (args.render !== false || !args.direction)) {
        throw new AgentError('forbidden', 'An edit prompt can only save a draft. Pass a direction and render: false.');
      }
      const hash = await digest(args.editHandle);
      const session = await serial(() => check(hash, args.id));
      return {
        session,
        verify: () => serial(() => check(hash, session.id)),
        save: (saveRow) => serial(async () => {
          await check(hash, session.id, true);
          return saveRow();
        }),
      };
    },
  };
}
