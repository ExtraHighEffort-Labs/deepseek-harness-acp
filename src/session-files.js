import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { installation } from './installation.js';
import { directory } from './input.js';
import { harnessHome } from './v2/auth/billing.js';
import { SessionIndex } from './v2/store.js';
import { pageRequest } from './v2/pages.js';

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

export async function sessionStorage(manifest, request) {
  // Isolate the native storage services and their output. No prompt, tool
  // invocation or permission setting is dispatched by this command.
  const child = fork(new URL('./session-file-worker.js', import.meta.url), [manifest], {
    cwd: request.cwd ?? process.cwd(), env: process.env, windowsHide: true, execArgv: [],
    stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
  });
  const closed = once(child, 'exit');
  const timer = setTimeout(() => child.kill(), 120000);
  try {
    const reply = once(child, 'message');
    child.send(request, () => {});
    const [answer] = await Promise.race([reply, closed.then(() => [])]);
    if (!answer || answer.failure) throw new Error(answer?.failure ?? 'Session storage worker unavailable.');
    return answer.result;
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    const stop = setTimeout(() => child.kill(), 6000);
    try { await closed; } finally { clearTimeout(stop); }
  }
}
