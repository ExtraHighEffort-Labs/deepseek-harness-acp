import { syncTitle } from './admin/title.js';
import { linkRecord, outcome, savedLinks } from './history.js';
import { readPage } from './pages.js';
import { replayPrompts } from './images.js';
import { permissionState } from './permissions.js';
import { presentation } from './presentation.js';
import { installRequiredRead } from './required-read.js';
import { installRecallTools, savedResult } from './recall.js';
import { installRoots } from './roots.js';
import { installSystemPrompt } from './system-prompt.js';
import { association, installTeamwork, taskSummary, teammateRecord } from './teamwork.js';
import { observeJobs, savedOutputs } from './terminals.js';
import { cancelEvidence, cancelRecord } from './tool-cancel.js';

const displayRecord = 'plugin:deepseek-harness-acp/display';
const usageRecord = 'plugin:deepseek-harness-acp/usage';

// Filter here, inside the private Harness process. Replay never needs
// request headers, developer messages, synthetic context, or model errors.
// `prompts` holds the direct user prompts, rebuilt from this session's own log,
// and `outputs` what its commands printed, if their tool results don't have it.
function historical(event, pluginRecordOf, prompts, outputs, links) {
  const { type, data, surfaceOp, seq } = event;
  if (surfaceOp && surfaceOp !== 'append') return;
  switch (type) {
    case 'user/message': {
      const content = prompts.get(seq);
      if (!content) return;
      return { type, seq, data: { id: data.id, content, fields: links.get(data.id) } };
    }
    case 'assistant/message':
      return { type, seq, data: { message: { content: data.message.content.filter(b =>
        b.type === 'text' || b.type === 'reasoning').map(({ type, text }) => ({ type, text })) } } };
    case 'tool/result': {
      const { isError, toolCallId, content } = data.message;
      return { type, seq, data: { message: { isError, toolCallId, content: content.filter(b => b.type === 'text') },
        ...(data.error && { error: { code: data.error.code } }) } };
    }
    case 'turn/start':
    case 'turn/end':
    case cancelRecord:
      return cancelEvidence(event, pluginRecordOf);
    case 'step/start':
    case 'assistant/attempt':
      return { type, seq, data: {} };
    case 'tool/call':
      return { type, seq, data, saved: outputs.get(seq) };
    case 'todo/write':
      return { type, seq, data };
    case 'team/task':
      return { type, seq, data: { task: taskSummary(data.task) } };
    case 'team/mode':
      return { type, seq, data: { enabled: data.enabled } };
    case teammateRecord: {
      const child = association(pluginRecordOf(event)?.data);
      if (child) return { type: 'acp/teammate', seq, data: child };
      break;
    }
    case 'job/settled': {
      // How a job ended, and why. A client's cancel names its own reason.
      const { jobId, status, detail, toolCall } = data;
      return { type, seq, data: { jobId, status, detail, toolCall: toolCall && { callId: toolCall.callId } } };
    }
    case displayRecord: {
      const record = pluginRecordOf(event);
      if (typeof record?.data?.callId === 'string' &&
          (record.data.diff?.type === 'diff' || record.data.terminal?.exitStatus)) {
        return { type: 'acp/presentation', seq, data: record.data };
      }
      break;
    }
  }
}

// Report the native meter's current context, not a sum of successive calls.
// An unavailable measurement must never interrupt a turn or imply zero cost.
function usage(scope, session, reported) {
  if (!reported) return;
  let used, size;
  try {
    size = session.requestContext()?.contextWindow;
    used = scope.get('tokenMeter')?.measure(session)?.totalTokens;
  } catch { /* Some custom profiles have no token meter. */ }
  if (!Number.isSafeInteger(used) || used < 0) used = reported.totalTokens;
  if (!Number.isSafeInteger(used) || used < 0) return;
  return { used, size: Number.isSafeInteger(size) && size > 0 ? size : null };
}

// An unmetered turn leaves the last reading on screen. Measuring the whole
// session again would include newer input, even after a failed turn.
function readings(scope, session, pluginRecordOf) {
  let seq, reported, saved, inserted = false, stopReason;
  function observe(event) {
    const { type, surfaceOp, data } = event;
    if (surfaceOp && surfaceOp !== 'append') return;
    if (type === 'assistant/message' && surfaceOp === 'append' && data.usage) {
      seq = event.seq;
      reported = data.usage;
      saved = undefined;
    } else if (type === usageRecord) {
      saved = pluginRecordOf(event)?.data;
    } else if (type === 'turn/start') inserted = false;
    else if (type === 'user/message' && data.source?.kind === 'user') {
      inserted = true;
      stopReason = undefined;
    } else if (type === 'turn/end' && inserted) {
      stopReason = outcome(data.reason);
      inserted = false;
    }
  }
  function append(events) {
    const meter = reported && saved && saved.seq === seq && Number.isSafeInteger(saved.used) && saved.used >= 0 &&
      (saved.size === null || (Number.isSafeInteger(saved.size) && saved.size > 0))
      ? { used: saved.used, size: saved.size, turnUsage: addUsage(undefined, saved.turnUsage) } : usage(scope, session, reported);
    if (meter) events.push({ type: 'acp/usage', data: meter });
    if (stopReason) events.push({ type: 'acp/outcome', data: { stopReason } });
  }
  return { observe, append };
}

// A state-only resume needs the current board, child associations, and exact
// evidence for any unconfirmed receipts. Leave transcript content in Harness.
async function overview(scope, session, pluginRecordOf, pending) {
  const wanted = new Set(pending);
  const inserted = [];
  const state = new Map();
  const latest = readings(scope, session, pluginRecordOf);
  const count = session.seq;
  for (let from = 0; from < count; from += 128) {
    for (const event of await session.readEvents(from, Math.min(from + 128, count))) {
      const { type, surfaceOp, data } = event;
      if (surfaceOp && surfaceOp !== 'append') continue;
      latest.observe(event);
      if (type === 'user/message' && data.source?.kind === 'user' && wanted.has(data.id)) {
        inserted.push({ type, data: { id: data.id } });
      }
      if (!['team/mode', 'team/task', 'todo/write', teammateRecord].includes(type)) continue;
      const entry = historical(event, pluginRecordOf);
      if (entry) state.set(type + ':' + (entry.data.task?.id ?? entry.data.id ?? ''), entry);
    }
  }
  const events = [...state.values()];
  latest.append(events);
  return { count, events, inserted };
}

// Each native assistant message describes one step. Never turn absent
// counters into zero or retain a partial sum as a complete turn total.
export function addUsage(previous, step) {
  const totals = {};
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    const value = step?.[key];
    if (!Number.isSafeInteger(value) || value < 0) continue;
    const sum = (previous ? previous[key] : 0) + value;
    if (Number.isSafeInteger(sum)) totals[key] = sum;
  }
  return totals;
}

export function supplement(scope, events, provider, { appendPluginRecord, pluginRecordOf }, sandbox, recall) {
  const registered = new WeakSet();
  const meters = new WeakMap();
  const requireRead = installRequiredRead(scope, (session, usage) => {
    // The discarded response is logged as an attempt, not an assistant message.
    meters.set(session, addUsage(meters.get(session), usage));
    events.notify('acp/read-retry', { sessionId: session.id });
  });
  scope.on('session/event', (session, { type, data, surfaceOp, seq }) => {
    if (type === 'turn/start') meters.delete(session);
    if (type !== 'assistant/message' || surfaceOp !== 'append') return;
    const totals = addUsage(meters.get(session), data.usage);
    meters.set(session, totals);
    const update = usage(scope, session, data.usage);
    if (!update) return;
    update.turnUsage = totals;
    events.notify('acp/usage', { sessionId: session.id, ...update });
    // Harness forbids appending inside a session/event callback. Save only
    // the public token counts and the native message position after publication.
    queueMicrotask(() => {
      try { appendPluginRecord(session, usageRecord, { seq, ...update }); }
      catch { /* Replay can still use the native usage. */ }
    });
  });
  const shellReturned = observeJobs(scope, events, appendPluginRecord);
  const applySystemPrompt = installSystemPrompt(scope);
  const applyRoots = installRoots(scope);
  const team = installTeamwork(scope, events, sandbox, applySystemPrompt, applyRoots, appendPluginRecord);
  // The client system prompt that each live agent uses, to restore after a refusal.
  const prompts = new WeakMap();
  const registrations = new Map();
  async function mount(servers) {
    const manager = scope.get('mcpManager');
    if (!manager) return servers.length;
    const requested = new Map(servers.map(({ name, entry }) => [name, entry]));
    const signal = AbortSignal.timeout(10_000);
    const closing = new Set();
    for (const [name, current] of registrations) {
      if (JSON.stringify(requested.get(name)) !== JSON.stringify(current.entry)) {
        current.dispose();
        registrations.delete(name);
        if (requested.has(name)) closing.add(name);
      }
    }
    // Harness closes the old server later. Until then, a new one with its name
    // would count as connected, and the next prompt would come before its tools.
    if (closing.size) {
      for await (const listed of manager.watch(signal)) {
        if (!listed.some(({ name, status }) => closing.has(name) && status.reason !== 'cleanup')) break;
      }
    }
    for (const [name, entry] of requested) {
      if (registrations.has(name)) continue;
      try { registrations.set(name, { entry, dispose: manager.register(name, entry) }); }
      catch { /* A conflicting or invalid registration is unavailable. */ }
    }
    if (!servers.length) return 0;
    await manager.whenSettled(signal);
    const connected = new Set(manager.list().filter(s => s.status.state === 'connected').map(s => s.name));
    return servers.filter(({ name }) => !registrations.has(name) || !connected.has(name)).length;
  }

  // False, with the earlier prompt back in place, when Harness would ignore this one.
  async function usePrompt(agent, systemPrompt) {
    try {
      await applySystemPrompt(agent, systemPrompt);
    } catch {
      await applySystemPrompt(agent, prompts.get(agent));
      return false;
    }
    prompts.set(agent, systemPrompt);
    return true;
  }

  // Applies only the settings that `config` names. Plan mode can change during a
  // turn, so a model change must never send a mode along.
  function settle(agent, { model, thought_level: effort, mode }) {
    const plan = scope.get('planMode');
    if (mode !== undefined && !plan) throw new Error('Missing plan controller');
    if (model !== undefined || effort !== undefined) {
      const current = agent.model.current();
      const next = { model: model ?? current?.model, reasoningEffort: effort ?? current?.reasoningEffort };
      if (next.model !== current?.model || next.reasoningEffort !== current?.reasoningEffort) {
        agent.model.select({ provider, ...next });
      }
    }
    if (mode !== undefined) plan.set(agent, mode === 'plan');
  }

  let compact;
  // Manual summaries bypass the ordinary model request retry loop.
  // Recover only within the original summary transaction, while Harness
  // still validates the selected span. Never rerun a committed compaction.
  scope.on('compaction/summary-error', ({ session, error, signal }, next) => {
    if (!compact || compact.session !== session || compact.retried || signal?.aborted ||
        provider !== 'deepseek-account' || !['TRANSPORT', 'TIMEOUT'].includes(error?.code)) return next();
    const policy = scope.get('llm').providerRetryPolicy(provider);
    if (policy?.mode !== 'normal' || !policy.maxRetries || !policy.retryableCodes.includes(error.code)) return next();
    compact.retried = true;
    return true;
  });

  async function control({ action, sessionId, ...message }) {
    const agent = scope.agents.get(sessionId);
    if (!agent) throw new Error('Inactive session');
    switch (action) {
      case 'toolResult':
        return savedResult(agent.session, message.options);
      case 'requiredRead':
        requireRead(agent, message.file);
        return {};
      case 'linkDetails':
        appendPluginRecord(agent.session, linkRecord, { messageId: message.messageId, fields: message.fields });
        return {};
      case 'interruptTeammate':
        return team.interrupt(message.id, message.runId);
      case 'stopJob':
        return scope.get('jobs')?.kill(message.jobId, agent.id, message.reason ?? 'Cancelled from ACP') === 'requested';
      case 'overview':
        return overview(scope, agent.session, pluginRecordOf, message.pending);
      case 'history': {
        // A deferred replay reads only the prefix that existed on reconnect.
        const part = message.page && await readPage(agent.session, sessionId, message.page);
        if (part?.invalid) return part;
        const log = part?.log ?? await agent.session.readEvents(0, message.count);
        const current = !part && message.count === undefined;
        const prompts = await replayPrompts(log, scope.get('attachments'));
        const outputs = savedOutputs(log, pluginRecordOf);
        const links = savedLinks(log, pluginRecordOf);
        const result = log.map(event => historical(event, pluginRecordOf, prompts, outputs, links)).filter(Boolean);
        if (current) {
          const latest = readings(scope, agent.session, pluginRecordOf);
          log.forEach(latest.observe);
          latest.append(result);
        }
        return part ? { events: result, page: part.page } : result;
      }
      case 'title':
        return syncTitle(scope.get('sessionTitle'), agent.session, message);
      case 'permissions': {
        const state = permissionState(scope.get('permissionPresets'), agent.session, message.selection);
        // A customized profile can use an unrestricted sandbox without a
        // matching preset. Check the effective mode before admitting a turn.
        const mode = agent.ctx.get('sandboxPolicy')?.resolve({ session: agent.session }).mode;
        if (mode === 'danger-full-access') state.full = true;
        if (message.selection !== undefined) team.limitChildren();
        return state;
      }
      case 'skills': {
        const skills = await scope.get('skills')?.list({ scope: agent, cwd: process.cwd() }) ?? [];
        return skills.filter(s => s.invocation?.userInvocable && /^[a-z0-9-]{1,100}$/i.test(s.name))
          .slice(0, 250).map(s => s.name).join(', ') || 'No user-invocable skills found.';
      }
      case 'cancelCommand':
        compact?.controller.abort();
        return {};
      case 'compact': {
        if (agent.status !== 'idle' || compact) throw new Error('Busy');
        compact = { controller: new AbortController(), session: agent.session, retried: false };
        try {
          const result = await scope.get('compaction').compactNow(agent, compact.controller.signal);
          return { outcome: result ? 'compacted' : 'empty', items: result?.shadowedSeqs.length ?? 0,
            retried: compact.retried };
        } catch (error) {
          const known = ['summary', 'busy', 'changed', 'commit', 'persistence', 'cancelled'];
          const outcome = compact.controller.signal.aborted ? 'cancelled' :
            error.name === 'ManualCompactionError' && known.includes(error.code) ? error.code : 'failed';
          return { outcome, retried: compact.retried };
        } finally { compact = undefined; }
      }
      case 'models': {
        const models = await scope.get('llm').listModels(provider);
        return [...new Set(models.map(m => m.id).filter(id =>
          typeof id === 'string' && /^deepseek-[a-z0-9._-]{1,96}$/i.test(id)))].slice(0, 100);
      }
      case 'steer': {
        if (agent.status !== 'running') return { outcome: 'promptRequired', reason: 'noRunningTurn' };
        const id = message.messageId;
        agent.steer({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: message.text }] });
        return { outcome: 'queued', messageId: id };
      }
      case 'inputModalities': {
        // The provider's own answer. An account can take fewer kinds than the built-in list.
        const info = await scope.get('llm').resolveModelInfo(provider, message.model, AbortSignal.timeout(10_000));
        return info?.inputModalities ?? null;
      }
      case 'configure': {
        const { config = {}, servers, directories = [], systemPrompt } = message;
        // Opening and resuming send the complete setup, which replaces the earlier
        // one. Harness checks the system prompt first, and a refusal changes nothing.
        const complete = Array.isArray(servers);
        if (complete && !await usePrompt(agent, systemPrompt)) return { refused: true };
        settle(agent, config);
        if (!complete) return {};
        if (!registered.has(agent)) {
          installRecallTools(agent, recall);
          registered.add(agent);
        }
        // A failure from here on retires this process, which also revokes every grant.
        await applyRoots(agent, directories);
        await team.configure(agent, { directories, systemPrompt });
        return { unavailable: await mount(servers) };
      }
    }
    throw new Error('Unknown control message');
  }

  scope.effect(() => () => {
    for (const item of registrations.values()) item.dispose();
    registrations.clear();
  });

  scope.on('tools/execute', async (exec, next) => {
    let logged = false;
    let result;
    try {
      result = await next();
      logged = !result.isError && result.value?.kind === 'foreground';
    } finally {
      if (exec.agent) shellReturned(exec.agent.session, exec.callId, !logged);
    }
    if (!exec.parent && exec.agent && !result.isError) {
      // The canonical value may contain both entire files. Derive only the
      // public display data while it is live. Never persist those raw values.
      try {
        const detail = presentation(exec.name, result.value);
        if (detail) {
          const { output, ...snapshot } = detail;
          const session = exec.agent.session;
          events.notify('acp/display', { sessionId: session.id, callId: exec.callId, detail });
          // Persist the bounded card alongside its native tool, without
          // duplicating the command's output or adding model context.
          appendPluginRecord(session, displayRecord, { callId: exec.callId, ...snapshot });
        }
      } catch { /* A display failure must not change a completed tool result. */ }
    }
    return result;
  });
  return control;
}
