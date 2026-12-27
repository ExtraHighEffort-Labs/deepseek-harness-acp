// Only the board's public summary is needed by ACP. The description, write
// scopes and the messages between workers stay in Harness.
export function taskSummary({ id, subject, status, ownerName }) {
  return { id, subject, status, ownerName };
}

const levels = ['read-only', 'workspace-write', 'danger-full-access'];
export const teammateRecord = 'plugin:deepseek-harness-acp/teammate';

const toolName = name => typeof name === 'string' && /^[\w.-]{1,128}$/.test(name) ? name : 'tool';
export const recentTools = 32;

// Persist a bounded activity summary. The task text, tool inputs and outputs
// and private reasoning remain in the child's own history.
export function association(data) {
  const { id, parent, name, cwd, stop, step, tools } = data ?? {};
  if (![id, parent, name, cwd].every(value => typeof value === 'string' && value)) return;
  const record = { id, parent, name, cwd };
  if (typeof stop === 'string') {
    record.stop = stop;
    if (Number.isSafeInteger(step) && step > 0) record.step = step;
    if (Array.isArray(tools)) record.tools = tools.slice(-recentTools).flatMap(item =>
      typeof item?.toolCallId === 'string' && ['failed', 'cancelled', 'completed'].includes(item.status)
        ? [{ toolCallId: item.toolCallId, name: toolName(item.name), status: item.status }] : []);
  }
  return record;
}

// Each SDK process owns one root. Harness pins the child's sandbox at birth
// and refuses its escalation requests. An old teammate can be woken again
// after a restart, so also cap its old grant at the root's *current* level.
export function installTeamwork(scope, events, sandbox, applyPrompt, applyRoots, appendPluginRecord) {
  const teams = scope.get('agentTeams');
  const enabled = !!sandbox;
  const runs = new Map();
  let root, setup;

  function limitChild(child) {
    const policy = scope.get('sandboxPolicy');
    const ceiling = policy.resolve({ session: root.session }).mode;
    const mode = policy.resolve({ session: child.session }).mode;
    if (!levels.includes(ceiling) || !levels.includes(mode)) throw new Error('Unknown team sandbox');
    if (levels.indexOf(mode) > levels.indexOf(ceiling)) sandbox.setSandboxMode(child.session, ceiling);
  }

  async function prepareChild(child) {
    limitChild(child);
    await applyPrompt(child, setup.systemPrompt);
    await applyRoots(child, setup.directories);
  }

  if (enabled) {
    scope.on('agent/created', async ({ agent }) => {
      if (agent.session.header.origin !== 'subagent') return;
      if (!root || !teams.isEnabled(root)) throw new Error('Teamwork is off');
      await prepareChild(agent);
    });
    function publish(data) {
      events.notify('acp/team', { ...data, sessionId: root.id });
      try { appendPluginRecord(root.session, teammateRecord, association(data)); }
      catch { /* Missing history never interrupts a delegate. */ }
    }
    scope.on('subagent/start', ({ id, parentSessionId: parent, local, runId }) => {
      if (!root || !local) return;
      const agent = scope.agents.get(id);
      if (!agent) return;
      const name = scope.get('subagents').namesOf(agent).self;
      const cwd = scope.get('workingDirectory').get(agent.session);
      const run = { id, parent, name, cwd, runId };
      runs.set(id, { ...run, step: 0, pending: new Map(), tools: [] });
      publish(run);
    });
    function progress(run, change) {
      events.notify('acp/team', { sessionId: root.id, id: run.id, runId: run.runId, ...change });
    }
    function finishTool(run, callId, status) {
      const tool = run.pending.get(callId);
      if (!tool) return;
      run.pending.delete(callId);
      const result = { ...tool, status };
      run.tools.push(result);
      if (run.tools.length > recentTools) run.tools.shift();
      progress(run, { tool: result });
    }
    scope.on('session/event', (session, { type, surfaceOp, data, seq }) => {
      const run = runs.get(session.id);
      if (!run) return;
      if (type === 'step/start') return progress(run, { step: ++run.step });
      if (type === 'tool/call') {
        const tool = { toolCallId: run.runId + ':' + seq, name: toolName(data.name), status: 'in_progress' };
        run.pending.set(data.callId, tool);
        return progress(run, { tool });
      }
      if (type === 'tool/result' && surfaceOp === 'append') {
        return finishTool(run, data.message.toolCallId, data.message.isError ? 'failed' : 'completed');
      }
      if (type !== 'user/message' || surfaceOp !== 'append' ||
          data.source?.kind !== 'agent-message' || run.parent !== data.source.senderSessionId) return;
      // 0.3.0-rc.2 createAgentMessage puts the sender label before the
      // model-authored text and can append private SDK delivery guidance.
      const task = data.content[1];
      if (task?.type === 'text' && task.text) events.notify('acp/team', {
        sessionId: root.id, id: run.id, runId: run.runId, assignment: task.text, messageId: data.id,
      });
    });
    scope.on('subagent/end', ({ id, runId, stopReason, lastAssistantMessage }) => {
      const run = runs.get(id);
      if (!run || run.runId !== runId) return;
      runs.delete(id);
      const answer = lastAssistantMessage?.filter(b => b.type === 'text').map(b => b.text).join('');
      for (const key of run.pending.keys()) finishTool(run, key, stopReason === 'aborted' ? 'cancelled' : 'failed');
      const { pending, ...summary } = run;
      publish({ ...summary, stop: stopReason, answer });
    });
  }

  return {
    interrupt(id, runId) {
      if (!runId || runs.get(id)?.runId !== runId) return false;
      scope.get('subagents').interrupt(id, { kind: 'ancestor', agent: root });
      return true;
    },
    // A permission change can also affect an agent that is still resident.
    // Narrow its sandbox immediately, never expand a previous grant.
    limitChildren() {
      if (!enabled) return;
      for (const child of scope.agents.list()) {
        if (child.session.header.origin === 'subagent') limitChild(child);
      }
    },
    async configure(agent, next) {
      root = agent;
      setup = next;
      if (!teams && !enabled) return;
      if (teams.isEnabled(root) !== enabled) await teams.setEnabled(root, enabled);
      if (!enabled) return;
      for (const name of ['subagent', 'subagent_fork', 'send_message', 'list_agents', 'team_task_create']) {
        if (!scope.get('tools').get(name, root)) throw new Error('Missing team tool');
      }
      for (const child of scope.agents.list()) {
        if (child.session.header.origin === 'subagent') await prepareChild(child);
      }
    },
  };
}
