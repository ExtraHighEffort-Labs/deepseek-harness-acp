import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { installation } from './installation.js';
import { directory } from './input.js';
import { harnessHome } from './v2/auth/billing.js';
import { SessionIndex } from './v2/store.js';
import { pageRequest } from './v2/pages.js';
import { starts } from './v2/resources.js';

export async function sessionCommand([flag, a, b, c, ...extra]) {
  const manifest = installation();
  const usage = new Error('Invalid session command. See --help.');
  if (extra.length || !a && flag !== '--sessions') throw usage;
  if (flag === '--sessions' && b === undefined) {
    if (!existsSync(join(harnessHome(manifest), 'deepseek-harness-acp', 'index.sqlite'))) return { sessions: [] };
    const index = new SessionIndex(manifest, { readOnly: true });
    try { return index.list(undefined, a, []); } finally { index.close(); }
  }
  let request;
  if (flag === '--import-session' && b === '--cwd' && c) {
    request = { file: resolve(a), cwd: directory(resolve(c)) };
  } else if (flag === '--export-session' && b && !c) {
    request = { sessionId: a, file: resolve(b) };
  } else if (flag === '--history') {
    request = { sessionId: a, page: pageRequest(a, { limit: b == null ? 20 : Number(b), cursor: c }) };
  } else throw usage;

  return sessionStorage(manifest, request);
}

export function sessionStorage(manifest, request, { signal = AbortSignal.any([]), onBatch } = {}) {
  // These short-lived SDK processes share the normal startup budget.
  // Rapid client searches must leave the stdio loop free to serve session/list.
  return starts.run(() => runStorage(manifest, request, signal, onBatch), signal);
}

async function runStorage(manifest, request, signal, onBatch) {
  signal?.throwIfAborted();
  // Isolate the native storage services and their output. No prompt, tool
  // invocation or permission setting is dispatched by this command.
  const child = fork(new URL('./session-file-worker.js', import.meta.url), [manifest], {
    cwd: request.cwd ?? process.cwd(), env: process.env, windowsHide: true, execArgv: [],
    stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
  });
  const closed = once(child, 'exit');
  const timer = setTimeout(() => child.kill(), 120000);
  const abort = () => child.kill();
  // Once a registry write has started, let both stores finish. A cancelled
  // read-only operation can discard the SDK process immediately.
  const writable = request.cwd || ['save', 'clear'].includes(request.workspace?.action);
  if (!writable) signal.addEventListener('abort', abort, { once: true });
  try {
    const reply = new Promise((resolve, reject) => {
      child.on('message', answer => {
        if (!answer.batch) return resolve([answer]);
        try { onBatch?.(answer.batch); } catch (error) { reject(error); }
      });
    });
    child.send(request, () => {});
    const [answer] = await Promise.race([reply, closed.then(() => [])]);
    signal?.throwIfAborted();
    if (!answer || answer.failure) throw new Error(answer?.failure ?? 'Session storage worker unavailable.');
    return answer.result;
  } finally {
    signal.removeEventListener('abort', abort);
    clearTimeout(timer);
    child.stdin.end();
    const stop = setTimeout(() => child.kill(), 6000);
    try { await closed; } finally { clearTimeout(stop); }
  }
}
