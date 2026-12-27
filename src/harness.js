import { fork } from 'node:child_process';
import { once } from 'node:events';
import { RequestError } from '@agentclientprotocol/sdk';
import { fromHarness } from './installation.js';
import { lineScrubber, log } from './log.js';
import { admitRoute, credentialGuard } from './v2/auth/billing.js';
import { starts } from './v2/resources.js';

export const MODEL = 'deepseek-flash';
const startupTimeout = 30_000;

const refusedPrompt = () => RequestError.invalidParams(undefined,
  'Harness cannot use this system prompt, because its own configuration has a complete one.');

export const refusedEnv = ({ name, home }) => new RequestError(-32603,
  'Harness cannot start, because the .env file in ' + (home ? 'the Harness home' : 'this folder') + ' sets ' + name +
  ', which it does not accept there. Remove that line and start a new session. If Harness needs the setting, ' +
  'add it to the environment of this agent instead.');

// One SDK process per active ACP session. Harness fixes its workspace and
// provider at initialize, so changing cwd on a shared process is unsafe.
export class Harness {
  #child;
  #rpc;
  #closed;
  #closing;
  #active;
  #startup;
  #admission = new AbortController();
  #booted = false;
  #sessionId;
  #checkRoute;
  #submitted = false;
  #controls = new Map();
  #nextKey = 0;

  // onExit runs once the process has ended, also when it ended by itself.
  // questions: a v2 client renders form elicitations, so offer ask_user_question.
  constructor(manifest, cwd, sessionId, config, onJob, onExit, questions = false) {
    this.#sessionId = sessionId;
    this.#startup = starts.run(() => this.#open(manifest, cwd, config, onJob, onExit, questions), this.#admission.signal);
    // Every caller awaits it. A process closed before then needs no report.
    this.#startup.catch(() => {});
  }

  // False once the process is closing or has ended.
  get usable() { return !this.#closing && !!this.#child?.connected; }

  async #open(manifest, cwd, config, onJob, onExit, questions) {
    const started = performance.now();
    const { JsonRpcLineTransport } = await fromHarness(manifest, 'dsh-sdk-protocol');
    if (this.#closing) throw new Error('Closed during startup');
    const args = config ? [manifest, 'v2', ...(questions ? ['questions'] : []),
      ...(config.teamwork === true ? ['teamwork'] : []),
      ...(config.history_search === true ? ['history-search'] : []),
      ...(config.auto_compact && config.auto_compact !== 'off' ? ['auto-compact=' + config.auto_compact] : [])] : [manifest];
    const watchStderr = log.enabled;
    const unchanged = credentialGuard(manifest);
    const child = this.#child = fork(new URL('./worker.js', import.meta.url), args, {
      // Explicit, so that the child gets exactly what this process uses as its environment.
      cwd, env: process.env, windowsHide: true, execArgv: [],
      stdio: ['pipe', 'pipe', watchStderr ? 'pipe' : 'ignore', 'ipc'],
    });
    log.info('worker/spawn', {
      sessionId: this.#sessionId, workerPid: child.pid, v2: !!config, questions: !!config && questions,
      teamwork: config?.teamwork === true,
    });
    if (watchStderr && child.stderr) this.#watchStderr(child);
    const rpc = this.#rpc = new JsonRpcLineTransport(child.stdout, child.stdin);
    this.#closed = new Promise(resolve => child.once('close', (code, signal) => {
      log.info('worker/exit', {
        sessionId: this.#sessionId, workerPid: child.pid, code, signal, expected: !!this.#closing,
      });
      rpc.close();
      for (const control of this.#controls.values()) control.reject(new Error('Worker closed'));
      resolve();
      onExit?.();
    }));
    child.on('message', reply => {
      if (reply?.type !== 'control') return;
      const control = this.#controls.get(reply.key);
      if (!control) return;
      // The worker answered, so it is still in a known state.
      if (reply.failed) {
        control.summary = reply.error;
        control.reject(Object.assign(new Error('Worker operation failed'), { reported: true }));
      } else control.resolve(reply.result);
    });
    child.on('error', error => {
      log.error('worker/error', error, { sessionId: this.#sessionId, workerPid: child.pid });
      rpc.close();
    });
    child.stdin.on('error', () => rpc.close());
    rpc.onNotification((method, params) => {
      if (params.sessionId !== this.#sessionId) return;
      try {
        if (method === 'acp/job') onJob?.(params);
        else this.#active?.event(method, params);
      } catch (error) {
        // One event that can't be shown must not end the process, which other sessions share.
        log.error('worker/event-failed', error, { sessionId: this.#sessionId, method, type: params.event?.type });
      }
    });
    rpc.onRequest(async (method, params) => {
      if (method === 'user-question/ask') {
        if (config && params.sessionId === this.#sessionId && this.#active) return this.#active.question(params);
        return { cancelled: true };
      }
      if (method === 'approval/request' && params.sessionId === this.#sessionId && this.#active) {
        return this.#active.permission(params);
      }
      return { outcome: 'cancelled' };
    });
    rpc.start();

    const signal = AbortSignal.timeout(startupTimeout);
    const workerPid = child.pid;
    let ready;
    try {
      [ready] = await Promise.race([
        once(child, 'message', { signal }),
        this.#closed.then(() => { throw new Error('Harness exited during startup'); }),
      ]);
      if (ready?.type === 'refused-env') throw refusedEnv(ready);
      if (ready?.type !== 'ready' || !['deepseek-account', 'deepseek-official'].includes(ready.provider)) {
        throw new Error('Missing live plugin or unknown model route');
      }
      this.#booted = true;
      // Before any prompt can run. Throws for a route that the user has not approved.
      this.#checkRoute = () => {
        admitRoute(manifest, ready.provider);
        unchanged();
      };
      this.#checkRoute();
      const result = await rpc.request('initialize', {
        cwd, provider: ready.provider, model: config?.model ?? MODEL, approvalRequests: true,
        ...(config && { reasoningEffort: config.thought_level, capabilities: { userQuestions: true } }),
      }, signal);
      if (result?.serverInfo?.name !== 'deepseek-harness-sdk-runtime') throw new Error('Unexpected runtime');
      log.info('worker/ready', { sessionId: this.#sessionId, workerPid, startupMs: Math.round(performance.now() - started) });
    } catch (error) {
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      log.error('worker/startup-failed', error, {
        sessionId: this.#sessionId, workerPid, ...(timeout && { reason: 'timeout' }),
        ...(ready?.provider && { provider: ready.provider }),
      });
      if (timeout) throw new RequestError(-32603,
        'DeepSeek Harness did not start within 30 seconds. No prompt was sent. Check the installation with --doctor.');
      throw error;
    }
  }

  // Harness prints diagnostics to stderr. Keep a bounded, redacted copy in the
  // log so a failed worker can be understood without the client seeing it.
  #watchStderr(child) {
    const sessionId = this.#sessionId;
    const workerPid = child.pid;
    const maxLine = 2000;
    const maxLines = 200;
    // The most that waits for the end of a line, or of a secret over several lines.
    const maxHeld = 64 * 1024;
    let pending = '';
    let skipping = false;
    let lines = 0;
    let marked = false;
    const scrubber = lineScrubber(text => {
      for (const line of text.split('\n')) {
        if (marked) return;
        marked = lines++ >= maxLines;
        log.warn('worker/stderr', { sessionId, workerPid,
          ...(marked ? { line: '[truncated]', truncated: true } : { line: line.slice(0, maxLine) }) });
      }
    }, maxLines, maxHeld);
    const emit = raw => { if (!marked) scrubber.add(raw); };
    child.stderr.setEncoding('utf8');
    child.stderr.on('error', () => {});
    child.stderr.on('data', chunk => {
      let text = pending + chunk;
      while (text.length) {
        const at = text.indexOf('\n');
        if (skipping) {
          if (at < 0) { text = ''; break; }
          skipping = false;
          text = text.slice(at + 1);
          continue;
        }
        if (at < 0) break;
        emit(text.slice(0, at).replace(/\r$/, ''));
        text = text.slice(at + 1);
      }
      if (!skipping && text.length > maxHeld) {
        emit(text.slice(0, maxHeld));
        skipping = true;
        text = '';
      }
      pending = text;
    });
    child.stderr.on('end', () => {
      if (pending) emit(pending.replace(/\r$/, ''));
      pending = '';
      scrubber.end();
    });
  }

  // Opens the native session and applies the session's complete setup. Resolves
  // with the number of client MCP servers that are unavailable.
  async prepare(resume, config, servers, directories = [], systemPrompt) {
    await this.#startup;
    const open = method => this.#rpc.request(method, { sessionId: this.#sessionId }, AbortSignal.timeout(30_000));
    try {
      await open(resume ? 'session/resume' : 'session/working-directory/get');
    } catch (error) {
      // A session without prompts can still exist natively, for example after
      // Harness checked its system prompt. Resume it, and never replace a log.
      if (resume) throw error;
      await open('session/resume');
      resume = true;
    }
    // Harness restores pending input from a crash. ACP has its own queue and
    // never acknowledged those messages. Do not run them on the next prompt.
    if (resume) await this.#control('discardUninserted');
    return this.configure(config, { servers, directories, systemPrompt });
  }

  // Changes only the settings in `config`. A `setup` replaces the client's MCP
  // servers, extra roots and system prompt together. Harness checks the prompt
  // first and changes nothing if it refuses it.
  async configure(config, setup) {
    const { refused, unavailable = 0 } = await this.#control('configure', { config, ...setup });
    if (refused) throw refusedPrompt();
    return unavailable;
  }

  history(count) { return this.#control('history', { count }); }
  historyPage(page) { return this.#control('history', { page }); }
  toolResult(options) { return this.#control('toolResult', { options }); }
  linkDetails(messageId, fields) { return this.#control('linkDetails', { messageId, fields }); }
  overview(pending) { return this.#control('overview', { pending }); }
  permissions(selection) { return this.#control('permissions', { selection }); }
  interruptTeammate(id, runId) { return this.#control('interruptTeammate', { id, runId }); }
  title(title, titledAt) { return this.#control('title', { title, titledAt }); }
  stopJob(jobId, reason) { return this.#control('stopJob', { jobId, reason }); }
  async command(name, signal) {
    this.#checkRoute();
    const cancel = () => { void this.#control('cancelCommand').catch(() => {}); };
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
    try { return await this.#control(name); }
    finally { signal.removeEventListener('abort', cancel); }
  }

  async models() {
    this.#checkRoute();
    return this.#control('models');
  }
  steer(text, messageId) {
    this.#checkRoute();
    if (!this.#active || this.#active.signal.aborted) return { outcome: 'promptRequired', reason: 'noRunningTurn' };
    this.#active.steered = true;
    return this.#control('steer', { text, messageId });
  }
  inputModalities(model) { return this.#control('inputModalities', { model }); }

  async #control(action, params) {
    if (!this.#child?.connected) throw new Error('Harness unavailable');
    const key = ++this.#nextKey;
    const control = Promise.withResolvers();
    const entry = Object.assign(control, { action, summary: undefined });
    this.#controls.set(key, entry);
    const guard = setTimeout(() => control.reject(Object.assign(new Error('Worker timed out'), { timeout: true })),
      action === 'compact' ? 120_000 : 30_000);
    try {
      this.#child.send({ type: 'control', key, action, sessionId: this.#sessionId, ...params },
        error => { if (error) control.reject(error); });
      return await control.promise;
    } catch (error) {
      log.error(error?.timeout ? 'worker/control-timeout' : 'worker/control-failed', entry.summary ?? error, {
        sessionId: this.#sessionId, workerPid: this.#child?.pid, action,
      });
      throw error;
    } finally {
      clearTimeout(guard);
      this.#controls.delete(key);
    }
  }

  async run(turn, contentBlocks, { onStarting, beforeSubmit, onDispatch, onReceipt } = {}) {
    // A prompt cancelled during the start ends at once. The start goes on for the next one.
    const stopped = Promise.withResolvers();
    turn.signal.addEventListener('abort', stopped.resolve, { once: true });
    if (turn.signal.aborted) return;
    // V1 has no running state. Report a slow boot only while waiting for the
    // worker, never during inference or after the client has cancelled.
    const progress = onStarting && setTimeout(onStarting, startupTimeout / 2);
    try { await Promise.race([this.#startup, stopped.promise]); }
    finally { clearTimeout(progress); }
    if (turn.signal.aborted) return;
    this.#active = turn;
    const sessionId = this.#sessionId;
    const cancel = () => {
      // A prompt receipt means followup() ran. Before then there may be no
      // Agent to cancel, so recheck the signal immediately after the receipt.
      if (this.#submitted && this.#child.connected) {
        this.#child.send({ type: 'cancel', sessionId, seen: turn.seen }, error => {
          if (error) void this.close();
        });
      }
    };
    const requiredFile = turn.requiredFile;
    turn.signal.addEventListener('abort', cancel, { once: true });
    try {
      if (beforeSubmit) {
        await beforeSubmit();
        if (turn.signal.aborted) return;
      }
      if (requiredFile) {
        await this.#control('requiredRead', { file: requiredFile });
        if (turn.signal.aborted) return;
      }
      // Another app can sign in or out while a turn waits for approval or
      // a reservation. Leave no async gap between this check and dispatch.
      try { this.#checkRoute(); }
      catch (error) {
        await this.close();
        throw error;
      }
      onDispatch?.();
      const receipt = await this.#rpc.request('session/prompt', { sessionId, contentBlocks });
      if (!receipt?.messageId) throw new Error('Missing enqueue receipt');
      onReceipt?.(receipt.messageId);
      turn.receipt(receipt.messageId);
      this.#submitted = true;
      if (turn.signal.aborted) cancel();
      // The receipt alone says nothing about text, tools, or the turn result.
      await this.#rpc.request('session/wait', { sessionId });
      // A failed pre-step hook can return the unconsumed message to Harness's
      // durable inbox. Remove it before rejecting this request or starting another.
      if (turn.steered) await this.#control('discardUninserted');
      else if (!turn.inserted) await this.#control('discardUninserted', { messageId: receipt.messageId });
    } finally {
      turn.signal.removeEventListener('abort', cancel);
      this.#submitted = false;
      this.#active = undefined;
      // A cancelled or rejected submission may never start a native step.
      if (requiredFile && !turn.inserted && this.usable) {
        await this.#control('requiredRead').catch(() => this.close());
      }
    }
  }

  close() {
    return this.#closing ??= this.#dispose();
  }

  async #dispose() {
    this.#admission.abort();
    if (!this.#child) await this.#startup.catch(() => {});
    if (!this.#child) return;
    const child = this.#child;
    // Until the profile is ready there is no SDK session to flush and no
    // shutdown handler to answer. A cancelled open can release its claim now.
    if (!this.#booted) {
      child.kill();
      await this.#closed;
      return;
    }
    // Use SDK shutdown to dispose agents and flush session persistence.
    // A child that never became ready can still stop on stdin EOF.
    if (!child.stdin.destroyed) {
      void this.#rpc.request('shutdown', {}, AbortSignal.timeout(4_000))
        .catch(() => child.stdin.end());
    }
    const guard = setTimeout(() => child.kill(), 6_000);
    try { await this.#closed; } finally { clearTimeout(guard); }
  }
}
