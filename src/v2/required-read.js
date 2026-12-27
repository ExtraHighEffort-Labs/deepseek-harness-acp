// One SDK worker runs one ACP root and possibly native teammates. Bind the
// requirement to the root's first step, never to the whole conversation.
export function installRequiredRead(scope, onRetry) {
  let current;
  scope.get('systemPrompt').context({
    name: 'acp:required-read', order: 1100, required: true, interpolate: false,
    text: ({ scope: agent }) => {
      if (!current || current.agent !== agent) return '';
      const prefix = current.retried ? 'The last answer was discarded because it skipped the required read. ' : '';
      return prefix + 'For this turn, call the read tool before answering. Pass ' + JSON.stringify(current.file) +
        ' as the literal workspace-relative file_path. Base the answer on the tool result. ' +
        'If the read is denied or fails, report that and do not guess.';
    },
  });

  // DeepSeek Messages rejects named tool choice with thinking enabled. Only
  // constrain a regular request to the official endpoint with a usable read
  // tool. The model supplies its arguments and Harness still decides access.
  function prepare({ hostname, sessionId, purpose, body }) {
    if (!current || current.agent.session.id !== sessionId || purpose != null ||
        hostname !== 'api.deepseek.com' || body.thinking?.type !== 'disabled' ||
        !body.tools?.some(tool => tool.name === 'read' && !tool.defer_loading)) return;
    return { value: { type: 'tool', name: 'read' } };
  }
  let registered = false;

  scope.on('session/event', (session, { type }) => {
    if (current?.agent.session === session && (type === 'step/end' || type === 'turn/end')) current = undefined;
  });
  scope.on('agent/assistant-stream', ({ agent, frame }) => {
    if (current?.agent === agent && frame.type === 'chunk' && frame.chunk.type === 'tool-call-delta') {
      current.called = true;
    }
  });

  // Harness 0.4 can discard an uncommitted answer and resend the same step.
  // Never replay tools, override steering or retry a failed/refused request.
  scope.on('agent/request-finish', ({ agent, step, reason, usage, signal }, next) => {
    const read = current;
    if (!read || read.agent !== agent || step !== 1 || reason.kind !== 'stop' || signal.aborted ||
        read.called || read.retried || agent.inbox.nextStep.length) return next();
    return { kind: 'retry', async beforeResend() {
      read.retried = true;
      onRetry(agent.session, usage);
    } };
  });

  return (agent, file) => {
    current = undefined;
    if (!file || !scope.get('tools').get('read', agent)) return;
    if (!registered) {
      // A customized profile may already own this field. Keep its choice.
      try { scope.get('deepseekLlmApiExtensions')?.register('tool_choice', { prepare }); }
      catch { /* The reminder and final result check still apply. */ }
      registered = true;
    }
    current = { agent, file };
  };
}
