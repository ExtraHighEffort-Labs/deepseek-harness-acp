import { randomUUID } from 'node:crypto';
import { AgentApp, RequestError } from '@agentclientprotocol/sdk/experimental/v2';
import pkg from '../../package.json' with { type: 'json' };
import { DSH_VERSION, InstallationError, installation } from '../installation.js';
import { directory, fullyQualified } from '../input.js';
import { log } from '../log.js';
import { sessionStorage } from '../session-files.js';
import { registerAdmin } from './admin.js';
import { createAuth } from './auth.js';
import { bindServers, commands, mcpEntries } from './config.js';
import { contentCapabilities } from './content.js';
import { normalizeRoots } from './roots.js';
import { searchOptions } from './recall.js';
import { SessionResources } from './resources.js';
import { historyKey, pageRequest } from './pages.js';
import { Session } from './session.js';
import { databaseRetries, retryIndex, SessionIndex } from './store.js';
import { systemPromptCapabilities, validateSystemPrompt } from './system-prompt.js';

// Check the whole setup before a session is created or claimed. Each resume
// replaces all of it, and a part that the client leaves out means none.
function workspace(params) {
  const cwd = directory(params.cwd);
  return { cwd, setup: {
    servers: mcpEntries(params.mcpServers, cwd),
    additionalDirectories: normalizeRoots(params.additionalDirectories, cwd),
    systemPrompt: validateSystemPrompt(params.systemPrompt),
  } };
}

export function createV2() {
  const app = new AgentApp();
  const account = createAuth(app);
  const sessions = new Map();
  const resources = new SessionResources();
  // New sessions whose system prompt Harness is still checking. Nobody knows them yet.
  const starting = new Set();
  let manifest, storage, client, disposed = false;
  let providerProbe = false;
  const index = () => storage ??= new SessionIndex(manifest, { nonBlocking: true });
  const active = id => {
    const session = sessions.get(id);
    if (!session || session.closing) throw RequestError.sessionNotFound(id);
    return session;
  };
  const connected = signal => {
    if (signal?.aborted) throw RequestError.requestCancelled();
    if (disposed) throw new RequestError(-32603, 'The connection is closing.');
  };
  function parentOf(id) {
    if (!id || sessions.has(id)) return;
    for (const session of sessions.values()) if (session.teammates.has(id)) return session;
  }

  // The SDK would pass a raw error's message to the client. Keep it private.
  const handle = (method, handler, parser) => app.onRequest(method, ...(parser ? [parser] : []), async context => {
    try {
      if (parentOf(context.params?.sessionId)) {
        throw RequestError.invalidParams(undefined, 'This teammate is managed through its parent session.');
      }
      return await handler(context);
    }
    catch (error) {
      if (error instanceof RequestError) throw error;
      // The opt-in log keeps what the client must not see.
      log.error('rpc/handler-failed', error, { method, sessionId: context.params?.sessionId });
      throw RequestError.internalError();
    }
  });

  app.onConnect(connection => { client = connection.client; });
  handle('initialize', ({ params }) => {
    try { manifest = installation(); } catch (error) {
      if (error instanceof InstallationError) throw new RequestError(-32603, error.message);
      throw new RequestError(-32603, 'Install @deepseek-ai/dsh@' + DSH_VERSION + ' globally or set DSH_ACP_ROOT.');
    }
    const { auth, authMethods } = account.initialize(manifest, params.capabilities);
    providerProbe = params.info?.name === 't3-code-provider-test';
    return {
      protocolVersion: 2,
      _meta: { steering: { supported: true, queuedReceipts: true }, 'deepseek-harness-acp/requiredRead': true,
        'deepseek-harness-acp/fork': { by: 'userMessageId' }, 'deepseek-harness-acp/search': { stream: true },
        'deepseek-harness-acp/toolResult': true, 'deepseek-harness-acp/restoreDirectories': true,
        'deepseek-harness-acp/teammateProgress': true },
      info: { name: pkg.name, title: 'DeepSeek Harness', version: pkg.version },
      capabilities: {
        auth,
        session: {
          prompt: contentCapabilities(), mcp: { stdio: {}, http: {} }, title: {}, delete: {},
          additionalDirectories: {}, systemPrompt: systemPromptCapabilities(),
        },
      },
      authMethods,
    };
  });

  async function restoreFolders(cwd, setup, params, signal) {
    if (params.additionalDirectories != null) throw RequestError.invalidParams(undefined, 'Choose saved or explicit directories.');
    const result = await sessionStorage(manifest, { workspace: { cwd, action: 'restore' } }, { signal });
    if (result.conflict) throw RequestError.invalidRequest(undefined, 'Reapprove the workspace folders first.');
    setup.additionalDirectories = normalizeRoots(result.saved, cwd);
  }

  handle('session/new', async ({ params, signal }) => {
    const { cwd, setup } = workspace(params);
    // Discovery stays synchronous unless this client can offer sign-in.
    const admission = account.beforeSession({ cwd, signal });
    if (admission) await admission;
    if (params._meta?.['deepseek-harness-acp/restoreDirectories'] === true) await restoreFolders(cwd, setup, params, signal);
    connected(signal);
    const sessionId = randomUUID();
    const bindings = new Map();
    setup.servers = bindServers(setup.servers, bindings);
    const session = new Session({ manifest, client, index, resources, sessionId, cwd, setup, bindings });
    if (setup.systemPrompt) {
      // Only Harness can tell whether it would use this prompt, so ask it before
      // the session exists. Discovery without one starts nothing.
      starting.add(session);
      try {
        await session.open(signal);
        connected(signal);
      } catch (error) {
        await session.close();
        throw error;
      } finally {
        starting.delete(session);
      }
    }
    sessions.set(sessionId, session);
    // T3's provider probe discards availableCommands in the setup response
    // and waits five seconds for an update. Only that probe needs a second
    // copy. Queue it after the SDK has written the new-session response.
    if (providerProbe) setImmediate(() => {
      if (!disposed && sessions.get(sessionId) === session && !session.closing) {
        void client.notify('session/update', { sessionId,
          update: { sessionUpdate: 'available_commands_update', availableCommands: [] },
        }).catch(() => {});
      }
    });
    return { sessionId, ...session.options(), availableCommands: providerProbe ? [] : commands };
  });

  handle('session/list', ({ params, signal }) => {
    if (params.cwd != null && !fullyQualified(params.cwd)) throw RequestError.invalidParams();
    let cwd = params.cwd;
    if (cwd) {
      // Listing sessions for a since-removed directory is still useful.
      try { cwd = directory(cwd); } catch { /* Keep the supplied absolute path. */ }
    }
    return retryIndex(() => {
      connected();
      const result = index().list(cwd, params.cursor, sessions.values());
      const key = 'deepseek-harness-acp/stats';
      if (params._meta?.[key] === true) {
        const all = [...sessions.values()];
        result._meta = { [key]: { ...resources.stats(), sessions: all.length,
          workers: all.filter(s => s.workerActive).length, queuedPrompts: all.reduce((n, s) => n + s.queued, 0),
          databaseRetries: databaseRetries() } };
      }
      return result;
    }, signal);
  });

  handle('session/resume', async ({ params, signal }) => {
    const { sessionId, replayFrom } = params;
    const options = params._meta?.[historyKey];
    const page = options == null ? undefined : pageRequest(sessionId, options);
    if (page && !replayFrom) throw RequestError.invalidParams(undefined, 'Paged history requires replayFrom.');
    if (replayFrom && replayFrom.type !== 'start') throw RequestError.invalidParams(undefined, 'Unsupported replay cursor.');
    const { cwd, setup } = workspace(params);
    const admission = account.beforeSession({ cwd, signal });
    if (admission) await admission;
    if (params._meta?.['deepseek-harness-acp/restoreDirectories'] === true) await restoreFolders(cwd, setup, params, signal);
    // Repeat the live check after every wait. Claim and registration must
    // remain synchronous, even if another request arrives during a retry.
    function attach() {
      connected(signal);
      const existing = sessions.get(sessionId);
      if (existing?.closing) return close(sessionId).then(() => retryIndex(attach, signal));
      if (existing) {
        if (existing.cwd !== cwd) throw RequestError.invalidParams(undefined, 'Session workspace differs.');
        return existing.resume(setup, !!replayFrom, signal, page);
      }
      const record = index().claim(sessionId, cwd);
      const session = new Session({ manifest, client, index, resources, ...record, recorded: true });
      sessions.set(sessionId, session);
      return session.resume(setup, !!replayFrom, signal, page).catch(async error => {
        if (sessions.get(sessionId) === session) await close(sessionId).catch(() => {});
        throw error;
      });
    }
    return retryIndex(attach, signal);
  });

  handle('session/set_config_option', ({ params, signal }) => active(params.sessionId).configure(params, signal));
  const extension = { parse(params) {
    if (typeof params?.sessionId !== 'string') throw RequestError.invalidParams();
    return params;
  } };
  handle('_session/steering', ({ params }) => active(params.sessionId).steer(params.prompt), extension);
  handle('session/workspace', ({ params, signal }) => active(params.sessionId).workspace(params.action, signal), extension);
  handle('session/tool_result', ({ params, signal }) => active(params.sessionId).toolResult(params, signal), extension);
  for (const method of ['session/search', 'session/searchStream']) {
    handle(method, async ({ params, signal }) => {
      const options = searchOptions(params);
      const cwd = params.sessionId == null ? directory(params.cwd) : active(params.sessionId).cwd;
      if (params.cwd != null && directory(params.cwd) !== cwd) throw RequestError.invalidParams();
      const stream = method === 'session/searchStream';
      const token = params.token;
      if (stream && (typeof token !== 'string' || !token || token.length > 128)) throw RequestError.invalidParams();
      await retryIndex(index, signal);
      const writes = [];
      try {
        return await sessionStorage(manifest, { search: { cwd, options, stream } }, { signal,
          onBatch: items => writes.push(client.notify('_session/search_update', { token, items }).catch(() => false)),
        });
      } finally {
        await Promise.all(writes);
        connected(signal);
      }
    }, { parse(params) {
      if (typeof params?.cwd !== 'string' && typeof params?.sessionId !== 'string') throw RequestError.invalidParams();
      return params;
    } });
  }
  handle('session/fork', ({ params, signal }) => {
    const session = active(params.sessionId);
    if ((params.cwd != null && params.cwd !== session.cwd) ||
        (params.messageId != null && typeof params.messageId !== 'string')) throw RequestError.invalidParams();
    return session.branch(params.messageId, signal);
  }, extension);
  handle('session/prompt', ({ params, signal }) => active(params.sessionId).prompt(params, signal));
  app.onNotification('session/cancel', ({ params: { sessionId } }) => {
    const session = sessions.get(sessionId);
    if (session) session.cancel();
    else parentOf(sessionId)?.cancelTeammate(sessionId);
  });
  handle('terminal/cancel', ({ params }) => active(params.sessionId).stopTerminal(params.terminalId));
  handle('tool_call/cancel', ({ params }) => active(params.sessionId).cancelTool(params.toolCallId));

  async function close(id, preserveEmpty = false) {
    const session = sessions.get(id);
    if (!session) {
      await retryIndex(() => storage?.retryRelease(id));
      return {};
    }
    try {
      await session.close(preserveEmpty);
    } finally {
      if (sessions.get(id) === session) sessions.delete(id);
    }
    return {};
  }

  handle('session/close', ({ params }) => close(params.sessionId, true));
  registerAdmin({ onRequest: handle }, { sessions, index, manifest: () => manifest, close, active });

  return {
    app,
    // Never rejects. Each session releases its claim, even when another fails.
    async dispose() {
      disposed = true;
      const auth = account.dispose().catch(() => {});
      await Promise.allSettled([...starting].map(session => session.close()));
      while (sessions.size) await Promise.allSettled([...sessions.keys()].map(id => close(id)));
      await auth;
      try { storage?.close(); } catch { /* Already closed. */ }
    },
  };
}
