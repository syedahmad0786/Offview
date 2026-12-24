import { setTimeout as delay } from 'node:timers/promises';
import { extensionURL, workerURL } from './browser.mjs';
import { Offview, OffviewError } from './client.mjs';
import { agentPermission } from './permission.mjs';
import { readChoices } from './privacy-choices.mjs';
import { taskHost } from './task-host.mjs';
import { MAX_TO_BROWSER, multipartReply } from './wire.mjs';

async function wake(pipe, targets) {
  const page = targets.find(t => t.type === 'page');
  if (!page) return;
  const { sessionId } = await pipe.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  try {
    await pipe.send('ServiceWorker.enable', {}, sessionId);
    await pipe.send('ServiceWorker.startWorker', { scopeURL: extensionURL }, sessionId);
  } finally {
    await pipe.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
}

const restarted = () => Object.assign(new OffviewError('unavailable',
  'The browser worker restarted before it answered. The request may already have run.', 'Check status before sending it again.'), { sent: true, lost: true });

// The yes given at install and the person's site and privacy choices are read once here and hold while this browser
// runs. A recording being recovered was allowed when it started, and records nothing new.
// host: what the browser may ask of this computer, with the shape of taskHost. A browser an agent works in keeps the default.
// chat: { key, coding } of a task started earlier, whose chat log this browser may still ask for after a recovery.
// How long a worker has to be ready for the keeper. It answers before it has opened what it stored and set itself up,
// and only then takes the keeper. That is a quarter of a second, but on a cold disk or a busy computer it has taken
// longer than the 15 seconds given here, and a start failed with nothing wrong. A worker that answers is on its way:
// so the worker of a browser that was just opened is waited for as long as that browser's first launch is. A worker
// that restarts under a recording keeps the short wait, because requests wait behind it.
export const READY_MS = { first: 60000, later: 15000 };

export async function connectWorker(browser, dir, show = false, { host = taskHost, chat, recovering = false, wait = READY_MS } = {}) {
  const { pipe } = browser;
  const permitted = recovering || agentPermission(dir).granted;
  const choices = JSON.stringify(recovering ? null : readChoices(dir));
  let closed = false, current, connecting, next = 0;
  let initial = browser.worker;
  const pending = new Map();
  const chats = new Map(chat?.coding ? [[chat.key, chat.coding]] : []);
  const ownChat = ({ key, kind, log, call }) => {
    const own = chats.get(key);
    return !!own && own.kind === kind && own.log === log && own.call === call;
  };

  function disconnect(link) {
    if (!link || current !== link) return;
    current = null;
    link.host.close();
    link.lose(restarted());
    for (const call of pending.values()) call.finish(restarted());
    pipe.send('Target.detachFromTarget', { sessionId: link.session }).catch(() => {});
  }

  function event({ method, params, sessionId }) {
    const link = current;
    if (!link) return;
    if (method === 'Target.detachedFromTarget' && params.sessionId === link.session ||
        sessionId === link.session && method === 'Inspector.targetCrashed') {
      disconnect(link);
      connection().catch(() => {});
    } else if (sessionId === link.session && method === 'Runtime.bindingCalled' && params.name === 'offviewHost') {
      try { link.host.onBrowser(JSON.parse(params.payload)); } catch { disconnect(link); }
    }
  }

  function onReply(msg) {
    const call = pending.get(msg.id);
    if (!call) return;
    try {
      const text = msg.type === 'part' ? (call.parts ??= multipartReply()).push(msg) : msg.json;
      if (text !== undefined) call.finish(null, JSON.parse(text));
    } catch (error) { call.finish(error); }
  }

  async function attach() {
    const began = Date.now(), deadline = began + wait.later, patient = initial ? began + wait.first : deadline;
    let cause, unready = false;
    while (!closed && Date.now() < deadline) {
      let session = initial;
      initial = null;
      try {
        if (!session) {
          const { targetInfos } = await pipe.send('Target.getTargets');
          await wake(pipe, targetInfos).catch(() => {});
          const { targetInfos: live } = await pipe.send('Target.getTargets', { filter: [{ type: 'service_worker' }] });
          const worker = live.find(t => t.type === 'service_worker' && t.url === workerURL);
          if (!worker) throw new Error('Worker not running.');
          ({ sessionId: session } = await pipe.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true }));
        }
        // Chrome never answers a command whose worker stopped, so every wait on a link also ends when the link is lost.
        const link = { session };
        const lost = new Promise((_, reject) => { link.lose = reject; });
        lost.catch(() => {});
        const command = (method, params) => Promise.race([pipe.send(method, params, session), lost]);
        link.evaluate = expression => Promise.race([browser.evaluate(expression, session), lost]);
        link.send = message => {
          if (current !== link) return false;
          const json = JSON.stringify(message);
          if (Buffer.byteLength(json) > MAX_TO_BROWSER) return false;
          link.evaluate(`ABX.receiveKeeper(${json})`).catch(() => disconnect(link));
          return true;
        };
        link.host = host({ toBrowser: link.send, onReply, ownChat });
        current = link;
        await command('Runtime.enable', {});
        await command('Runtime.addBinding', { name: 'offviewHost' });
        const hello = JSON.stringify(link.host.hello());
        while (current === link && !closed && Date.now() < patient) {
          if (await link.evaluate(`globalThis.ABX?.connectKeeper?.(${hello}, ${!!show}, ${permitted}, ${choices})`) && current === link) return link;
          unready = true;
          await delay(30);
        }
      } catch (error) {
        cause = error;
        if (current?.session === session) disconnect(current);
        if (error.code === 'browser_exception') throw error;
        await delay(100);
      }
    }
    disconnect(current);
    const why = cause?.message || (unready && `It answered, but was not ready after ${Math.round((Date.now() - began) / 1000)} seconds.`);
    throw new Error('Offview could not reach its browser worker.' + (why ? ' ' + why : ''));
  }

  function connection() {
    if (connecting) return connecting;
    if (current) return Promise.resolve(current);
    return connecting = attach().finally(() => { connecting = null; });
  }

  async function transport(req, { timeoutMs, signal }) {
    const link = await connection();
    if (signal?.aborted) throw new Error('Request cancelled.');
    const id = ++next;
    if (req.cmd === 'start' && req.coding) chats.set(req.args.sessionKey, req.coding);
    return new Promise((resolve, reject) => {
      function finish(error, result) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        pending.delete(id);
        if (error) reject(error);
        else resolve(result);
      }
      function cancel() {
        link.send({ type: 'cancel', id });
        finish(new Error(signal?.aborted ? 'Request cancelled.' : 'Offview worker timed out.'));
      }
      const timer = setTimeout(cancel, timeoutMs);
      signal?.addEventListener('abort', cancel, { once: true });
      pending.set(id, { finish });
      if (!link.send({ type: 'req', id, req })) finish(Object.assign(new Error('Offview could not send the request.'), { lost: true }));
    });
  }

  // repeat: ask the new worker after a restart. Only for expressions that are safe to run twice.
  async function evaluate(expression, { repeat = false } = {}) {
    for (let attempt = 0; ; attempt++) {
      const link = await connection();
      try { return await link.evaluate(expression); }
      catch (error) {
        if (error.code === 'browser_exception') throw error;
        disconnect(link);
        if (!repeat || attempt === 2) throw error;
      }
    }
  }

  // Whether the worker answers this within ms. Unlike evaluate it never gives the link up: it is for looking at a
  // worker that may be stuck while another question to it is still open.
  function probe(expression, ms = 3000) {
    const link = current;
    if (!link) return Promise.resolve(false);
    let timer;
    return Promise.race([link.evaluate(expression).then(() => true, () => false), new Promise(resolve => { timer = setTimeout(resolve, ms, false); })])
      .finally(() => clearTimeout(timer));
  }

  pipe.on('event', event);
  pipe.once('close', () => {
    closed = true;
    pipe.off('event', event);
    disconnect(current);
  });
  await connection();
  return { evaluate, probe, client: (sessionKey, options) => new Offview({ agent: 'offview', ...options, dir, transport, sessionKey }) };
}
