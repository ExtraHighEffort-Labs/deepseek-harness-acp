import { isAbsolute, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sessionStorage } from '../session-files.js';
import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '@agentclientprotocol/sdk';
import { Harness } from '../harness.js';
import { log } from '../log.js';
import { bindServers, commands, configOptions, defaults, select } from './config.js';
import { contentLayout, hasImages, materializeContent, prepareContent, refusedImage, requireVision } from './content.js';
import { formsSupported } from './questions.js';
import { SessionResources } from './resources.js';
import { linkDetails } from './history.js';
import { historyKey } from './pages.js';
import { retryIndex } from './store.js';
import { resultOptions, searchOptions } from './recall.js';
import { normalizeRoots } from './roots.js';
import { Transcript } from './transcript.js';
import { Teammates } from './teammates.js';
import { V2Turn } from './turn.js';

// The client gets each prompt back as a user_message. Both have to fit in one
// ACP message, which the SDK limits to 32 MiB unless a client raises it.
const maxPromptBytes = 32 * 1024 * 1024 - 64 * 1024;
const noSetup = Object.freeze({ servers: [], additionalDirectories: [], systemPrompt: undefined });

function requiredRead(meta, cwd) {
  const file = meta?.['deepseek-harness-acp/requiredRead'];
  if (file === undefined) return;
  if (typeof file === 'string' && file.trim() && file.length <= 4096 && !file.includes('\0') &&
      !isAbsolute(file) && !/^[a-z]:/i.test(file)) {
    const path = resolve(cwd, file);
    const rel = relative(cwd, path);
    if (rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) return path;
  }
  throw RequestError.invalidParams(undefined, 'A required read needs a workspace-relative file path.');
}

export class Session {
  #commandController;
  #models = [];
  #manifest;
  #index;
  #resources;
  // The client's complete setup: MCP servers, extra roots and system prompt.
  // Only this process and Harness's own log hold it, never the index or a reply.
  #setup;
  #harness;
  #opening;
  #history;
  #permissions;
  #settingsChanged = false;
  #t3 = false;
  #boardPending = false;
  // MCP servers that Harness could not reach and the client has not heard of.
  #missing = 0;
  #writes = Promise.resolve();
  #status = { sessionUpdate: 'state_update', state: 'idle', background: [] };
  #queue = [];
  #pending = new Map();
  #unwritten = new Map();
  #storageWarning = false;
  #active;
  #running;
  #closing;
  #recorded;
  #dirtySettings = false;
  #dirtyIndex = false;
  #retryTimer;
  #retryDelay = 250;
  // Setup, setting and title changes run one at a time and in order. A prompt
  // waits for every change that came before it was sent to Harness.
  #changes = Promise.resolve();
  #changing = 0;

  constructor({ manifest, client, index, resources = new SessionResources(), sessionId, cwd, setup,
    config = defaults, started = false,
    updatedAt = new Date().toISOString(), recorded = false, title = null, titledAt = null,
    additionalDirectories = setup?.additionalDirectories ?? [], bindings = new Map() }) {
    this.#manifest = manifest;
    this.client = client;
    this.#index = index;
    this.#resources = resources;
    this.#setup = setup ?? { ...noSetup, additionalDirectories };
    this.bindings = bindings;
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.config = { ...defaults, ...config }; // Older index rows predate the permission picker.
    this.started = started;
    this.updatedAt = updatedAt;
    this.title = title;
    this.titledAt = titledAt;
    // The extra roots that apply, as session/list reports them.
    this.additionalDirectories = additionalDirectories;
    this.#recorded = recorded;
    this.transcript = new Transcript(cwd, update => this.#send(update), () => this.state(this.#status.state));
    this.teammates = new Teammates(sessionId, frame => this.#hold([frame]));
  }

  get closing() { return !!this.#closing; }
  get workerActive() { return !!this.#harness?.usable; }
  get queued() { return this.#queue.length; }
  get cachedBytes() { return this.transcript.bytes + (this.#history?.bytes ?? 0); }
  info() {
    const { sessionId, cwd, updatedAt, title, additionalDirectories } = this;
    return { sessionId, cwd, updatedAt, title, additionalDirectories };
  }
  options() { return { configOptions: configOptions(this.config, this.#permissions?.available, this.#models) }; }
  drain() { return this.#writes; }

  // Read current state on each attempt, so a delayed write cannot overwrite
  // a newer setting with a snapshot from before the wait.
  #store(fields, signal) {
    // A rejected first save has no durable session or inserted turn to
    // recover. Leave it eligible for suspension without publishing a row.
    if (!fields && this.#recorded) this.#dirtyIndex = true;
    return retryIndex(() => {
      const patch = typeof fields === 'function' ? fields() : fields;
      this.#index().save(patch ? { ...this, ...patch } : this);
      this.#recorded = true;
      this.#dirtySettings = false;
      this.#dirtyIndex = false;
    }, signal);
  }

  async #save(required = false) {
    this.updatedAt = new Date().toISOString();
    try {
      await this.#store();
    } catch (error) {
      log.error('session/storage-failed', error, { sessionId: this.sessionId });
      if (required || !this.#recorded) throw RequestError.internalError(undefined, this.#dirtySettings
        ? 'The settings changed in this session but could not be saved. Retry the setting before continuing.'
        : 'Could not save the session in the local index. Retry when it is writable.');
      this.#warnStorage();
    }
  }

  #warnStorage(error) {
    if (error) log.error('session/storage-failed', error, { sessionId: this.sessionId });
    if (this.#storageWarning) return;
    this.#storageWarning = true;
    this.#send({ sessionUpdate: 'notice', severity: 'error',
      title: 'Could not update the local session index',
      description: 'Settings or retry identifiers may be unavailable after a restart.' });
  }

  #send(update) { return this.#hold([update]); }

  // Writes the updates that `batch` holds or resolves to. Every later update
  // waits for them, also while `batch` is still pending.
  #hold(batch) {
    this.#writes = this.#writes.then(async () => {
      for (const row of await batch) {
        const params = row.sessionUpdate ? { sessionId: this.sessionId, update: row } : row;
        await this.client.notify('session/update', params);
      }
    }).catch(() => this.cancel());
    return this.#writes;
  }

  state(state, fields) {
    this.#status = { sessionUpdate: 'state_update', state, background: this.transcript.background(), ...fields };
    this.#send(this.#status);
  }

  notice(title, description, severity = 'warning') {
    this.#send({ sessionUpdate: 'notice', severity, title, description });
  }

  cancelTeammate(id) {
    const runId = this.teammates.running(id);
    if (runId) void this.#harness?.interruptTeammate(id, runId).catch(() => {});
  }

  // T3's file and shell dialogs show paths or the command and omit the
  // description. Keep the native reason on the permission request too.
  sandboxNotice(reason) {
    if (!this.#t3 || !reason) return;
    const mode = /^escalate sandbox to (workspace-write|danger-full-access)(?=:| )/.exec(reason)?.[1];
    if (!mode) return;
    const full = mode === 'danger-full-access';
    this.#send({ sessionUpdate: 'notice', severity: full ? 'warning' : 'info',
      title: full ? 'Harness requests full access' : 'Harness requests workspace write access',
      description: reason });
  }

  #announce() {
    if (this.#settingsChanged) {
      this.#settingsChanged = false;
      this.#send({ sessionUpdate: 'config_option_update', ...this.options() });
    }
    const count = this.#missing;
    this.#missing = 0;
    if (count) this.#send({ sessionUpdate: 'notice', severity: 'warning',
      title: 'Some MCP tools are unavailable',
      description: 'Harness could not connect to ' + count + ' client-provided server(s), or already has a server ' +
        'with the same name.' });
  }

  #alive(signal) {
    if (signal?.aborted) throw RequestError.requestCancelled();
    if (this.#closing) throw RequestError.sessionNotFound(this.sessionId);
  }

  async #links(messages) {
    let links = new Map();
    if (this.#recorded) {
      const warn = () => this.#send({ sessionUpdate: 'notice', severity: 'warning',
        title: 'Some attachments could only be restored as text. Run --doctor to check the session index.' });
      try { links = await retryIndex(() => this.#index().links(this.sessionId, warn, messages)); }
      catch { warn(); }
    }
    for (const [id, { layout }] of this.#unwritten) links.set(id, layout);
    return links;
  }

  async #open(setup, replay, signal) {
    // Only a client that declared form elicitation is offered ask_user_question.
    const questions = await formsSupported(this.client);
    this.#t3 = (await this.client.initialized)?.request?.info?.name === 't3-code';
    this.#alive(signal);
    const worker = this.#harness = new Harness(this.#manifest, this.cwd, this.sessionId, this.config,
      event => {
        this.transcript.job(event);
        if (event.exitStatus) this.#idle();
      }, () => {
        // A worker that ended by itself takes its running jobs along.
        if (this.#harness === worker) void this.#retire();
      }, questions);
    this.#missing = await worker.prepare(this.started, this.config, setup.servers, setup.additionalDirectories,
      setup.systemPrompt);
    // A native session can also have been changed in dsh web. Never turn a
    // cached value from the ACP index into a fresh grant on worker startup.
    const before = this.options();
    this.#models = await worker.models().catch(() => []);
    const permissions = this.#permissions = await worker.permissions();
    if (!permissions.isDefault || this.config.permissions !== 'default') {
      this.config.permissions = permissions.current;
    }
    this.#settingsChanged = !isDeepStrictEqual(before, this.options());
    await this.#syncTitle();
    this.#history = undefined;
    if (this.started) {
      let events, inserted;
      if (replay) {
        events = inserted = await worker.history();
      } else {
        const pending = this.#recorded
          ? await retryIndex(() => this.#index().pendingMessages(this.sessionId)) : [];
        const state = await worker.overview(pending);
        ({ events, inserted } = state);
        this.#history = { worker, count: state.count };
      }
      if (this.#recorded) {
        try { await retryIndex(() => this.#index().recover(this.sessionId, inserted)); }
        catch (error) { this.#warnStorage(error); } // Unresolved keys remain blocked.
      }
      this.transcript.restore(events, replay ? await this.#links() : new Map());
      const outcome = events.find(e => e.type === 'acp/outcome');
      if (outcome && this.#status.state === 'idle') this.#status = { ...this.#status, ...outcome.data };
      this.teammates.restore(events);
    }
    // Changing the switch can create a native session before the first ACP
    // prompt. Its team/mode event happened before any live turn was attached.
    else this.transcript.showTeam(this.config.teamwork);
  }

  // Resolves once a worker runs this session with `setup`, which the session
  // already uses unless a change is applying a new one. Rejects with an error
  // for the client and leaves no worker behind.
  #ready(setup = this.#setup, replay = false, signal) {
    if (signal?.aborted) return Promise.reject(RequestError.requestCancelled());
    if (this.#closing) return Promise.reject(RequestError.sessionNotFound(this.sessionId));
    if (this.#opening) return this.#opening;
    if (this.#harness?.usable) return Promise.resolve();
    const opening = this.#opening = this.#start(setup, replay, signal).finally(() => {
      if (this.#opening === opening) this.#opening = undefined;
      this.#idle();
    });
    // Every caller gets the error. An open that nobody waits for any more needs no report.
    opening.catch(() => {});
    return opening;
  }

  async #start(setup, replay, signal) {
    await this.#retire(); // A worker that has ended.
    this.#alive(signal);
    // Only the request that started this worker may abandon its open. A
    // cancelled request waiting for a shared worker leaves that worker alone.
    const abort = () => { void this.#retire(); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await this.#open(setup, replay, signal);
      this.#alive(signal);
    } catch (error) {
      await this.#retire();
      if (signal?.aborted) throw RequestError.requestCancelled();
      log.error('session/open-failed', error, { sessionId: this.sessionId });
      if (error instanceof RequestError) throw error;
      throw new RequestError(-32603, 'Harness could not open this session. Check its installation and model configuration.');
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  async #retire() {
    this.#resources.active(this);
    const worker = this.#harness;
    if (!worker) return;
    await worker.close();
    if (this.#harness === worker) {
      this.#harness = undefined;
      this.#history = undefined;
      this.transcript.retire();
    }
  }

  #canSuspend() {
    return this.#harness?.usable && !this.#closing && !this.#opening && !this.#changing &&
      !this.#running && !this.#active && !this.#queue.length && !this.teammates.busy &&
      !this.transcript.background().length && !this.#dirtySettings && !this.#dirtyIndex && !this.#unwritten.size;
  }

  #idle() {
    if (this.#closing || this.#running || this.#changing || this.#opening || this.#queue.length) return;
    if (this.#unwritten.size || this.#dirtySettings || (this.#recorded && this.#dirtyIndex)) {
      this.#scheduleRecovery();
      return;
    }
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#retryDelay = 250;
    this.#storageWarning = false;
    if (this.#canSuspend()) this.#resources.idle(this);
  }

  // One synchronous batch per timer tick. No worker call, prompt submission
  // or outstanding asynchronous write can race a close or a later setting.
  #scheduleRecovery() {
    if (this.#retryTimer) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (this.#closing || this.#running || this.#changing || this.#opening || this.#queue.length) return;
      try {
        const index = this.#index();
        if (this.#dirtySettings || this.#dirtyIndex) {
          index.save(this);
          this.#recorded = true;
          this.#dirtySettings = this.#dirtyIndex = false;
        }
        let remaining = 16;
        for (const [id, { key, layout }] of this.#unwritten) {
          index.remember(this.sessionId, key, id, layout);
          this.#unwritten.delete(id);
          if (!--remaining) break;
        }
        this.#retryDelay = 250;
      } catch {
        this.#retryDelay = Math.min(this.#retryDelay * 2, 30000);
      }
      this.#idle();
    }, this.#retryDelay).unref();
  }

  suspend() {
    if (!this.#canSuspend()) return;
    this.#history = undefined;
    this.transcript.dropHistory();
    // Opening again waits for the retiring worker and restores the native
    // session, permissions and client setup. The index claim stays here.
    void this.#retire().catch(error => log.error('session/suspend-failed', error, { sessionId: this.sessionId }));
  }

  // Match the native title, which dsh web can change too. If the worker cannot
  // do it now, the next open tries again with the title from the index.
  async #syncTitle() {
    try {
      const { title, titledAt } = await this.#harness.title(this.title, this.titledAt);
      if (title === this.title) return;
      Object.assign(this, { title, titledAt });
      if (this.#recorded) await this.#store();
    } catch (error) {
      // A title never blocks a prompt.
      log.warn('session/title-sync-failed', { sessionId: this.sessionId, error });
    }
  }

  // Runs `work` after all earlier changes. A failure that a close caused
  // reports the session as gone.
  #change(work, signal) {
    this.#alive(signal);
    this.#resources.active(this);
    this.#changing++;
    // Reject a withdrawn queue entry immediately. Keep its place in the
    // chain so later changes cannot overtake earlier work.
    const waiting = signal && Promise.withResolvers();
    const withdraw = () => waiting.reject(RequestError.requestCancelled());
    signal?.addEventListener('abort', withdraw, { once: true });
    const result = this.#changes.then(() => {
      signal?.removeEventListener('abort', withdraw);
      this.#alive(signal);
      return work();
    }).catch(error => {
      if (signal?.aborted && !error?.rollbackFailed) throw RequestError.requestCancelled();
      throw this.#closing ? RequestError.sessionNotFound(this.sessionId) : error;
    });
    this.#changes = result.then(() => {}, () => {}).finally(() => {
      this.#changing--;
      this.#pump();
    });
    return waiting ? Promise.race([result, waiting.promise]) : result;
  }

  // Makes `setup` the session's own, completely, or changes nothing.
  async #apply(setup, replay, signal) {
    await this.#opening?.catch(() => {});
    this.#alive(signal);
    if (setup.servers.length) {
      const bindings = new Map(this.bindings);
      setup = { ...setup, servers: bindServers(setup.servers, bindings) };
      if (bindings.size > this.bindings.size) {
        // Reserve names before exposing them in this worker. Never reuse a
        // previous tool name after a partial setup failure.
        if (this.#recorded) await retryIndex(() => this.#index().bind(this.sessionId, bindings), signal);
        this.#alive(signal);
        this.bindings = bindings;
      }
    }
    const worker = this.#harness;
    if (worker?.usable) {
      const configure = next => worker.configure({}, { servers: next.servers,
        directories: next.additionalDirectories, systemPrompt: next.systemPrompt });
      try {
        const missing = await configure(setup);
        // The worker may already have replaced its roots and MCP servers.
        // Restore the last accepted setup before allowing another turn.
        if (signal?.aborted) {
          try { await configure(this.#setup); }
          catch { await this.#retire(); }
          throw RequestError.requestCancelled();
        }
        this.#missing = missing;
      } catch (error) {
        log.error('session/setup-failed', error, { sessionId: this.sessionId });
        // Harness refused the system prompt and kept the earlier setup.
        if (error instanceof RequestError) throw error;
        // Anything else may have changed part of it, such as granted roots. A
        // new worker starts from what the session has stored.
        await this.#retire();
        this.#alive();
        throw new RequestError(-32603, 'Harness could not apply the session setup.');
      }
    } else if (this.started || setup.systemPrompt || this.config.permissions !== 'default' || this.config.teamwork) {
      // Opening applies the setup. Only Harness can tell whether it uses a system prompt.
      await this.#ready(setup, replay, signal);
    }
    this.#alive(signal);
    const moved = !isDeepStrictEqual(this.additionalDirectories, setup.additionalDirectories);
    this.#setup = setup;
    this.additionalDirectories = setup.additionalDirectories;
    if (moved && this.#recorded) {
      // Not activity, so the session keeps its place in the list.
      try { await this.#store(); } catch (error) { this.#warnStorage(error); }
    }
  }

  // Snapshot live rows immediately, even while a prompt is running. A worker
  // opened without replay holds only the old log boundary. Fetch exactly that
  // prefix once, without reviving old board entries or replacing live terminals.
  #snapshot() {
    const current = this.transcript.snapshot();
    const history = this.#history;
    return async () => {
      if (!history) return current;
      if (!history.rows) {
        const events = await history.worker.history(history.count);
        const prior = new Transcript(this.cwd, () => {});
        prior.restore(events, await this.#links());
        history.rows = prior.snapshot().filter(row => !['team', 'todos'].includes(row.plan?.planId));
        history.bytes = prior.bytes;
      }
      return [...history.rows, ...current];
    };
  }

  // ACP's resume replaces the whole setup. Updates wait from the moment the
  // request arrives: a replay is complete, and nothing live comes between its
  // parts. A resume that fails sends nothing at all.
  async resume(setup, replay, signal, page) {
    if (page && (this.#active || this.transcript.background().length)) {
      throw RequestError.invalidRequest(undefined, 'Page history only when the session is idle.');
    }
    let pageInfo;
    const release = Promise.withResolvers();
    const written = this.#hold(release.promise);
    // A worker that runs now keeps the transcript current. Each later event
    // comes after the release, so it is not part of this snapshot.
    const snapshot = replay && !page && this.#harness?.usable && !this.#opening ? this.#snapshot() : undefined;
    let children = this.#harness?.usable && !this.#opening ? this.teammates.snapshot(replay) : undefined;
    try {
      await this.#change(async () => {
        // Validate an older page before replacing this client's setup. A bad
        // cursor must not revoke its extra folders or start new MCP servers.
        const previous = this.options().configOptions;
        let part;
        if (page?.before) {
          if (!this.started) throw RequestError.invalidParams(undefined, 'Invalid history cursor.');
          const cold = !this.#harness?.usable;
          try {
            await this.#ready(noSetup, false, signal);
            part = await this.#harness.historyPage(page);
            if (part.invalid) throw RequestError.invalidParams(undefined, 'Invalid history cursor.');
          } catch (error) {
            if (cold) await this.#retire();
            throw error;
          }
        }
        await this.#apply(setup, replay && !page, signal);
        children ??= this.teammates.snapshot(replay);
        let rows;
        if (page) {
          part ??= this.started ? await this.#harness.historyPage(page) : { events: [], page: { count: 0 } };
          pageInfo = part.page;
          const prior = new Transcript(this.cwd, () => {});
          const ids = part.events.filter(e => e.type === 'user/message').map(e => e.data.id);
          prior.restore(part.events, await this.#links(ids));
          rows = [...prior.snapshot(), ...this.transcript.backgroundSnapshot()];
        } else if (replay) rows = await (snapshot ?? this.#snapshot())();
        this.#alive(signal);
        release.resolve([
          ...replay ? [...rows, ...children.history, { sessionUpdate: 'replay_complete' }] : this.transcript.backgroundSnapshot(),
          ...children.current,
          this.#status,
          // A null title would clear the name that a client shows.
          { sessionUpdate: 'session_info_update', ...(this.title && { title: this.title }), updatedAt: this.updatedAt },
        ]);
        // Resume already carries the discovered catalog. Avoid appending a
        // duplicate update after the replay's terminal state and session info.
        const nonModel = options => options.filter(option => option.configId !== 'model');
        if (isDeepStrictEqual(nonModel(previous), nonModel(this.options().configOptions))) {
          this.#settingsChanged = false;
        }
        this.#announce();
      }, signal);
    } finally {
      release.resolve([]);
    }
    await written;
    return { ...this.options(), availableCommands: commands, ...(pageInfo && { _meta: { [historyKey]: pageInfo } }) };
  }

  // Starts the worker now. Use it when only Harness can check the setup.
  open(signal) { return this.#ready(this.#setup, false, signal); }

  async configure(params, signal) {
    // Write the update before the response. Outside the change, because a resume
    // that came later holds the updates until it is done.
    const settings = await this.#change(async () => {
      select(this.config, params, this.#models);
      const { configId, value } = params;
      const restart = ['teamwork', 'auto_compact', 'history_search'].includes(configId);
      const prior = this.config[configId];
      if (this.config[configId] === value) {
        if (this.#dirtySettings) {
          await this.#save(true);
          this.#announce();
        }
        return this.options();
      }
      if (configId === 'permissions' || restart) {
        // An existing approval must be answered or cancelled under the policy
        // that asked it. Do not change the permissions of in-flight work.
        if (this.#active) throw RequestError.invalidRequest(undefined,
          'Wait for the current turn to finish before changing this setting.');
        if (configId === 'permissions') await this.#ready(this.#setup, false, signal);
      }
      await this.#opening?.catch(() => {});
      // The SDK admits images asynchronously, then captures the first step's
      // model before appending the message. A switch in that gap would silently
      // replace the picture with a placeholder on a text-only model.
      const item = this.#active?.item;
      if (configId === 'model' && item?.admittingImage && !item.inserted) await item.promise.catch(() => {});
      this.#alive(signal);
      const worker = this.#harness;
      if (restart) {
        // The selected plugins and model tools belong to the private worker.
        if (this.transcript.background().length) throw RequestError.invalidRequest(undefined,
          'Finish background commands before changing this setting.');
        await this.#retire();
        this.#alive(signal);
        const previous = this.config;
        this.config = { ...previous, [configId]: value };
        try { await this.#ready(this.#setup, false, signal); }
        catch (error) { this.config = previous; throw error; }
      } else if (worker?.usable) {
        // Only this setting. Harness can change the mode by itself during a turn.
        try {
          if (configId === 'permissions') this.#permissions = await worker.permissions(value);
          else await worker.configure({ [configId]: value });
        }
        catch (error) {
          log.error('session/configure-failed', error, { sessionId: this.sessionId, configId });
          // A worker that did not answer is in an unknown state. Start a new one.
          if (!error?.reported || configId === 'permissions') await this.#retire();
          if (configId === 'permissions') throw RequestError.invalidRequest(undefined,
            'Harness could not apply that permission preset. Check the configured presets.');
          throw RequestError.invalidParams(undefined, 'Harness could not apply this setting.');
        }
      } else if (configId === 'permissions') {
        throw RequestError.internalError();
      }
      // The SQLite commit is the point of no return. While waiting for
      // another writer, a turn finishing concurrently still sees the old pick.
      const updatedAt = new Date().toISOString();
      const candidate = () => ({ config: { ...this.config, [configId]: value },
        updatedAt: this.updatedAt > updatedAt ? this.updatedAt : updatedAt });
      try {
        this.#alive(signal);
        await this.#store(candidate, signal);
      } catch (error) {
        if (signal?.aborted || this.#closing) {
          this.config = { ...this.config, [configId]: prior };
          try {
            if (restart) await this.#retire();
            else if (configId === 'permissions') this.#permissions = await worker.permissions(prior);
            else if (worker?.usable) await worker.configure({ [configId]: prior });
          } catch {
            await this.#retire();
            throw Object.assign(RequestError.internalError(undefined,
              'The previous setting could not be confirmed. Reopen the session and check its settings.'), { rollbackFailed: true });
          }
          throw error;
        }
        // A real disk failure keeps the worker's selection pending, just as
        // before. It must be saved before the next prompt can be submitted.
        Object.assign(this, candidate());
        this.#dirtySettings = this.#settingsChanged = true;
        throw RequestError.internalError(undefined,
          'The settings changed in this session but could not be saved. Retry the setting before continuing.');
      }
      Object.assign(this, candidate());
      if (configId === 'teamwork') {
        // T3 treats board updates between turns as requests to run again.
        if (this.#t3) this.#boardPending = true;
        else this.transcript.showTeam(value, true);
      }
      const options = this.options();
      this.#settingsChanged = false;
      this.#send({ sessionUpdate: 'config_option_update', ...options });
      return options;
    }, signal);
    await this.drain();
    return settings;
  }

  // Index the title first. A client may only hear success once it is stored.
  async setTitle(title, signal) {
    const result = await this.#change(async () => {
      await this.#opening?.catch(() => {});
      this.#alive(signal);
      const next = { title, titledAt: Date.now() };
      await this.#store(next, signal);
      Object.assign(this, next);
      if (this.#harness?.usable) await this.#syncTitle();
      this.#send({ sessionUpdate: 'session_info_update', title: this.title });
      return this.title;
    }, signal);
    await this.drain();
    return result;
  }

  modeChanged(active) {
    const mode = active ? 'plan' : 'default';
    if (this.config.mode === mode) return;
    this.config = { ...this.config, mode };
    // The turn saves the current mode before reporting idle.
    this.#send({ sessionUpdate: 'config_option_update', ...this.options() });
  }

  async steer(prompt) {
    const text = prompt?.[0]?.text;
    if (!Array.isArray(prompt) || prompt.length !== 1 || prompt[0]?.type !== 'text' ||
        typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 65536) {
      throw RequestError.invalidParams(undefined, 'Steering requires one nonempty text block up to 64 KiB.');
    }
    if (!this.#harness || !this.#active?.item.inserted || this.#active.turn.signal.aborted || this.#closing) {
      return { outcome: 'promptRequired', reason: 'noRunningTurn' };
    }
    const turn = this.#active.turn;
    const messageId = 'steer-' + randomUUID();
    turn.queueSteering(messageId);
    try {
      const receipt = await this.#harness.steer(text, messageId);
      if (receipt.outcome === 'promptRequired') turn.withdrawSteering(messageId);
      return receipt;
    } catch (error) {
      if (error instanceof RequestError) turn.withdrawSteering(messageId);
      throw error;
    }
  }

  branch(messageId, signal) {
    return this.#change(async () => {
      if (this.#active || this.#commandController || !this.started || this.#queue.length) {
        throw RequestError.invalidRequest(undefined, 'Fork a saved session after its turn finishes.');
      }
      const result = await sessionStorage(this.#manifest, { branch: true, sessionId: this.sessionId,
        cwd: this.cwd, messageId });
      if (result.invalid) throw RequestError.invalidParams(undefined, 'Unknown or incomplete turn.');
      return result;
    }, signal);
  }

  workspace(action = 'status', signal) {
    if (!['status', 'save', 'restore', 'clear'].includes(action)) throw RequestError.invalidParams();
    return this.#change(async () => {
      if (action !== 'status' && (this.#active || this.transcript.background().length || this.teammates.busy)) {
        throw RequestError.invalidRequest(undefined, 'Wait for the workspace to become idle.');
      }
      const workspace = { cwd: this.cwd, action, directories: this.#setup.additionalDirectories };
      const result = await sessionStorage(this.#manifest, { workspace }, { signal });
      if (result.conflict) throw RequestError.invalidRequest(undefined, 'Check and reapprove the workspace folders.');
      if (action === 'restore' || action === 'clear') {
        const additionalDirectories = normalizeRoots(result.saved, this.cwd);
        await this.#apply({ ...this.#setup, additionalDirectories }, false, signal);
      }
      return { ...result, active: this.additionalDirectories };
    }, signal);
  }

  toolResult(params, signal) {
    const options = resultOptions(params);
    return this.#change(async () => {
      let result = { items: [] };
      if (this.started) {
        await this.#ready(this.#setup, false, signal);
        result = await this.#harness.toolResult(options);
      } else if (options.seq != null) throw RequestError.invalidParams();
      if (result.invalid) throw RequestError.invalidParams(undefined, 'No such tool result or page.');
      return result;
    }, signal);
  }

  async #command(item) {
    const { key, command: [, command, value] } = item;
    const controller = this.#commandController = item.controller = new AbortController();
    const { signal } = controller;
    let reserved = false;
    try {
      if (key != null) {
        if (!this.#recorded) await this.#save(true);
        await retryIndex(() => this.#index().reserve(this.sessionId, key, []), signal);
        reserved = true;
      }
      const messageId = await this.#execute(command, value, signal);
      if (reserved) {
        await retryIndex(() => this.#index().remember(this.sessionId, key, messageId, []));
        this.#pending.delete(key);
      }
      item.inserted = true;
      item.resolve({ messageId });
    } catch (error) {
      // Never run a potentially billable compaction again after an uncertain outcome.
      if (reserved && command !== 'compact') {
        await retryIndex(() => this.#index().withdraw(this.sessionId, key)).catch(e => this.#warnStorage(e));
      }
      this.#reject(item, signal.aborted ? RequestError.requestCancelled() : error);
    } finally {
      this.#commandController = undefined;
    }
  }

  async #execute(command, value, signal) {
    let output, compact;
    if (command === 'search') {
      const search = { cwd: this.cwd, options: searchOptions({ query: value }) };
      await retryIndex(this.#index, signal);
      output = JSON.stringify(await sessionStorage(this.#manifest, { search }, { signal }));
    }
    if (command === 'workspace') output = JSON.stringify(await this.workspace(value, signal));
    if (command === 'result') {
      if (value != null && !/^\d+(?:[ \t]+\d+)?$/.test(value)) throw RequestError.invalidParams();
      const [seq, offset] = value?.split(/[ \t]+/).map(Number) ?? [];
      output = JSON.stringify(await this.toolResult({ seq, offset }, signal));
    }
    if (command === 'skills' || command === 'compact') {
      output = await this.#change(async () => {
        try {
          await this.#ready(this.#setup, false, signal);
          if (command === 'compact' && !this.started) return { outcome: 'empty', items: 0, retried: false };
          return await this.#harness.command(command, signal);
        } catch (error) {
          if (signal.aborted) throw RequestError.requestCancelled();
          if (error.timeout) await this.#retire();
          throw error;
        }
      }, signal);
    }
    if (command === 'compact') {
      compact = output;
      output = ({
        compacted: 'Compacted ' + compact.items + ' history items.',
        empty: 'No compactable history yet.',
        summary: 'Harness could not produce a useful summary.',
        busy: 'Compaction needs an idle session.',
        cancelled: 'Compaction cancelled.',
      })[compact.outcome] ?? 'Compaction did not finish. Check history before trying again.';
    }
    if (command === 'model') {
      await this.#change(async () => {
        await this.#ready(this.#setup, false, signal);
        this.#models = await this.#harness.models().catch(() => this.#models);
        this.#alive(signal);
        this.#settingsChanged = true;
        this.#announce();
      }, signal);
    }
    if ((command === 'model' && value) || command === 'plan') {
      await this.configure({ configId: command === 'model' ? 'model' : 'mode', type: 'id',
        value: command === 'model' ? value : value ?? 'plan' }, signal);
    }
    const { model, mode, thought_level, permissions } = this.config;
    const messageId = randomUUID();
    this.state('running');
    this.#send({ sessionUpdate: 'user_message', messageId,
      content: [{ type: 'text', text: '/' + command + (value ? ' ' + value : '') }] });
    const text = output ?? (command === 'model'
      ? model + ' · ' + this.options().configOptions.find(o => o.configId === 'model').options.map(o => o.value).join(', ')
      : [model, mode, thought_level, permissions].join(' · '));
    this.#send({ sessionUpdate: 'agent_message_chunk', messageId: randomUUID(), content: { type: 'text', text } });
    const status = { stopReason: 'end_turn' };
    if (compact) {
      status._meta = { 'deepseek-harness-acp/compact': compact };
      if (compact.outcome === 'cancelled') status.stopReason = 'cancelled';
      else if (!['compacted', 'empty'].includes(compact.outcome)) {
        status.stopReason = 'error';
        status.error = { code: -32603, message: output };
      }
    }
    this.state('idle', status);
    return messageId;
  }

  prompt({ prompt, idempotencyKey: key, _meta }, signal) {
    if (signal.aborted) throw RequestError.requestCancelled();
    this.#alive();
    const match = prompt.length === 1 && prompt[0].type === 'text' &&
      (/^\/(status|model|plan|compact|skills)(?:[ \t]+(\S+))?$/.exec(prompt[0].text.trim()) ??
        /^\/(search|result|workspace)(?:\s+([\s\S]+))?$/.exec(prompt[0].text.trim()));
    let item;
    if (key != null) {
      item = this.#pending.get(key);
      if (!item) {
        const unsaved = this.#unwritten.entries().find(([, record]) => record.key === key);
        const messageId = unsaved?.[0] ?? (this.#recorded && this.#index().lookup(this.sessionId, key));
        if (messageId) return { messageId };
      }
    }
    if (!item) {
      const bytes = Buffer.byteLength(JSON.stringify(prompt));
      if (bytes > maxPromptBytes) {
        throw RequestError.invalidParams(undefined, 'A prompt can have at most 32 MiB.');
      }
      // Only after the lookup, so a retry keeps its message ID even after the
      // model changed. While a change runs the model can still take pictures, so
      // the check before sending decides.
      const queuedBytes = this.#running || this.#changing || this.#queue.length ? bytes : 0;
      if (queuedBytes) this.#resources.reserve(this.#queue.length, queuedBytes);
      try {
        const config = this.#changing ? { ...this.config, inputModalities: ['text', 'image'] } : this.config;
        if (match && ['status', 'compact', 'skills'].includes(match[1]) && match[2]) throw RequestError.invalidParams();
        const read = requiredRead(_meta, this.cwd);
        if (match && read) throw RequestError.invalidParams(undefined, 'A slash command cannot require a file read.');
        item = { command: match, requiredRead: read, content: prepareContent(prompt, config), prompt, key, queuedBytes,
          ...Promise.withResolvers(), inserted: false };
      } catch (error) {
        this.#resources.release(queuedBytes);
        throw error;
      }
      this.#resources.active(this);
      if (key != null) this.#pending.set(key, item);
      this.#queue.push(item);
      this.#pump();
    }
    const withdraw = () => {
      if (item.inserted) return;
      if (item.controller) item.controller.abort();
      else if (this.#active?.item === item) this.#active.turn.cancel();
      else {
        const at = this.#queue.indexOf(item);
        if (at >= 0) this.#reject(this.#dequeue(at), RequestError.requestCancelled());
      }
    };
    signal.addEventListener('abort', withdraw, { once: true });
    return item.promise.finally(() => signal.removeEventListener('abort', withdraw));
  }

  insert(item, messageId) {
    // A user/message append is the insertion point. A subsequent provider
    // failure must never turn this successful response into a request error.
    item.inserted = true;
    if (item.key != null) this.#pending.delete(item.key);
    item.resolve({ messageId });
    this.transcript.user(messageId, item.prompt);
    if (this.#boardPending) {
      this.#boardPending = false;
      this.transcript.showTeam(this.config.teamwork, true);
    }
    const layout = contentLayout(item.content);
    const fields = linkDetails(item.prompt);
    if (fields.length) {
      item.display = this.#harness.linkDetails(messageId, fields).catch(error => this.#warnStorage(error));
    }
    // Retries can arrive before SQLite is writable. Immediately make them
    // observe this insertion, then wait for persistence before reporting idle.
    // Message IDs also distinguish multiple unkeyed attachments. No prompt
    // content is needed to retry a failed layout write.
    if (item.key != null || layout.length) this.#unwritten.set(messageId, { key: item.key, layout });
    item.saved = retryIndex(() => this.#index().remember(this.sessionId, item.key, messageId, layout))
      .then(() => this.#unwritten.delete(messageId), error => this.#warnStorage(error));
  }

  // A writer can acquire the index between reservation and enqueue. Retry at
  // turn end and close, even if neither receipt write could run at insertion.
  async #flushReceipts() {
    for (const [messageId, { key, layout }] of this.#unwritten) {
      try {
        await retryIndex(() => this.#index().remember(this.sessionId, key, messageId, layout));
        this.#unwritten.delete(messageId);
      } catch (error) {
        this.#warnStorage(error);
        break;
      }
    }
  }

  #reject(item, error) {
    if (item.key != null) this.#pending.delete(item.key);
    item.reject(error);
  }

  #dequeue(at = 0) {
    const [item] = this.#queue.splice(at, 1);
    this.#resources.release(item.queuedBytes);
    return item;
  }

  #pump() {
    if (this.#running || this.#closing || this.#changing) return;
    if (!this.#queue.length) return this.#idle();
    this.#running = this.#run(this.#dequeue()).finally(() => {
      this.#running = undefined;
      this.#pump();
    });
  }

  // The blocks for Harness, once every earlier change applies. Undefined when
  // the turn was cancelled first.
  async #materialize(item, signal) {
    const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    const visual = hasImages(item.content);
    let blocks, model;
    for (;;) {
      while (this.#changing && !signal.aborted) await Promise.race([this.#changes, aborted]);
      if (signal.aborted) return;
      await Promise.race([this.#ready(), aborted]);
      if (signal.aborted) return;
      this.#announce();
      if (this.#changing) continue;
      if (blocks && (!visual || model === this.config.model)) {
        item.admittingImage = visual;
        return blocks;
      }
      // The model may have changed while the prompt waited. The route that runs
      // it knows best whether it takes pictures.
      model = this.config.model;
      let inputModalities;
      if (visual) inputModalities = await Promise.race([this.#harness?.inputModalities(model).catch(() => {}), aborted]);
      if (signal.aborted) return;
      const config = { ...this.config, model, inputModalities: inputModalities ?? undefined };
      // A later model needs its own vision check, but the transcript of a
      // recording in the same prompt is independent of the model.
      if (blocks) requireVision(config);
      else blocks = await materializeContent(item.content, { signal, cwd: this.cwd, config });
    }
  }

  async #run(item) {
    if (item.command) return this.#command(item);
    const turn = new V2Turn(this, item);
    const { signal } = turn;
    this.#active = { turn, item };
    this.state('running');
    // Harness ends a cancelled turn by itself. A worker that does not is retired.
    let guard, submitted = false, failure;
    const arm = () => {
      if (submitted && signal.aborted) guard ??= setTimeout(() => { void this.#retire(); }, 5000);
    };
    signal.addEventListener('abort', arm, { once: true });
    try {
      const blocks = await this.#materialize(item, signal);
      if (blocks && !signal.aborted && this.#permissions?.full) await turn.confirmFullAccess();
      if (blocks && !signal.aborted) {
        // Store the session before Harness can hold anything of it.
        if (!this.started || !this.#recorded || this.#dirtySettings) {
          const previous = this.started;
          this.started = true;
          try { await this.#save(true); }
          catch (error) { this.started = previous; throw error; }
        }
        submitted = true;
        await this.#harness.run(turn, blocks, item.key == null ? undefined : {
          beforeSubmit: async () => {
            await retryIndex(() => this.#index().reserve(this.sessionId, item.key, contentLayout(item.content)), signal);
            item.reserved = true;
          },
          onDispatch: () => { item.dispatched = true; },
          onReceipt: messageId => {
            item.queued = retryIndex(() => this.#index().queued(this.sessionId, item.key, messageId))
              .catch(error => this.#warnStorage(error));
          },
        });
      }
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(guard);
      signal.removeEventListener('abort', arm);
      // Harness permanently closes delegation on a drained root. Reopen the
      // same session on demand so the next turn gets a working team again.
      if (submitted && signal.aborted && this.config.teamwork) await this.#retire();
    }
    if (failure && !(failure instanceof RequestError)) {
      log.error('session/turn-failed', failure, { sessionId: this.sessionId });
      // Harness refuses a damaged picture before inserting anything. Its worker can go on.
      const refused = !item.inserted && refusedImage(failure);
      if (refused) failure = refused;
      else await this.#retire();
    }
    await Promise.all([item.queued, item.saved, item.display]);
    this.teammates.finish(signal.aborted);
    const status = turn.finish(failure);
    if (!item.inserted) {
      // A clean SDK wait discarded any unused inbox entry. A decoder refusal
      // precedes enqueueing. A lost worker, in contrast, may have run the prompt.
      if (item.reserved && (!item.dispatched || !failure || failure.code === -32602)) {
        try { await retryIndex(() => this.#index().withdraw(this.sessionId, item.key)); }
        catch (error) { this.#warnStorage(error); }
      }
      this.#reject(item, signal.aborted ? RequestError.requestCancelled() :
        failure instanceof RequestError ? failure : new RequestError(-32603, 'Harness did not insert this prompt.'));
    }
    if (this.#recorded && item.inserted) {
      await this.#flushReceipts();
      await this.#save();
      this.#send({ sessionUpdate: 'session_info_update', updatedAt: this.updatedAt });
    }
    this.#active = undefined;
    this.state('idle', status);
    await this.drain();
  }

  cancel() {
    this.#commandController?.abort();
    for (const item of this.#queue.splice(0)) {
      this.#resources.release(item.queuedBytes);
      this.#reject(item, RequestError.requestCancelled());
    }
    this.#active?.turn.cancel();
  }

  async stopTerminal(terminalId) {
    const jobId = this.transcript.liveJob(terminalId);
    if (!jobId || !await this.#harness?.stopJob(jobId).catch(() => false)) {
      throw RequestError.invalidParams(undefined, 'Unknown or finished terminal.');
    }
    return {};
  }

  async cancelTool(toolCallId) {
    const worker = this.#harness;
    const stop = (jobId, reason) => worker?.usable ? worker.stopJob(jobId, reason) : false;
    if (!await this.transcript.cancelTool(toolCallId, stop)) {
      throw RequestError.invalidParams(undefined, 'Unknown, finished or non-cancellable tool call.');
    }
    return {};
  }

  close(preserveEmpty = false) {
    if (!this.#closing) {
      this.#closing = this.#dispose(preserveEmpty);
      this.#closing.catch(() => {});
    }
    return this.#closing;
  }

  async #dispose(preserveEmpty) {
    clearTimeout(this.#retryTimer);
    this.#resources.active(this);
    try {
      this.cancel();
      // While a worker opens, no turn is in Harness yet. Stop the open, and the
      // turn and changes that wait for it end at once.
      if (this.#opening) await this.#retire();
      await this.#running;
      // Changes can also wait for a worker that runs. Without it they end at once.
      if (this.#changing) await this.#retire();
      await this.#changes;
      await this.#opening?.catch(() => {});
      await this.#retire();
      await this.drain();
      // Explicit close permits later resume even with an empty history.
      // A discovery probe that just drops stdin leaves no session behind.
      await this.#flushReceipts();
      if (this.#dirtySettings || (preserveEmpty && !this.#recorded)) await this.#save(true);
    } finally {
      // MCP settings can hold secrets. Nothing of the setup outlives the session.
      this.#setup = noSetup;
      if (this.#recorded) await retryIndex(() => this.#index().release(this.sessionId));
    }
  }
}
