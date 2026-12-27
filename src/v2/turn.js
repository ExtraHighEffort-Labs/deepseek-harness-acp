import { relative } from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import { options } from '../tools.js';
import { PromptTurn, stop } from '../turn.js';
import { askQuestions, ordinary } from './questions.js';

const reviews = [
  { optionId: 'approve-plan', name: 'Approve and begin implementation', kind: 'allow_once' },
  { optionId: 'keep-planning', name: 'Keep planning', kind: 'reject_once' },
];

export class V2Turn extends PromptTurn {
  #session;
  #finished = false;
  #approvals = new Map();
  #questions = new Map();
  #waiting = 0;
  #reason;
  #steering = new Map();
  #retries = 0;
  #compactions = [];
  #requiredRead;
  #readCompleted = false;
  #readRetried = false;
  // For a cancelled turn, replay must know which tool results were already
  // visible when the client stopped it. The worker stores just this position.
  seen = -1;

  constructor(session, submission) {
    super(id => session.insert(submission, id));
    this.#session = session;
    this.#requiredRead = submission.requiredRead;
  }

  get requiredFile() {
    return this.#requiredRead && relative(this.#session.cwd, this.#requiredRead);
  }

  queueSteering(id) {
    if (this.#steering.size >= 64) throw RequestError.invalidRequest(undefined, 'Too many steering messages this turn.');
    this.#steering.set(id, 'queued');
  }

  withdrawSteering(id) { this.#steering.delete(id); }

  event(method, params) {
    const { transcript } = this.#session;
    if (method === 'acp/delta') {
      // Until the read, use the committed assistant/message. A discarded
      // attempt must never stream a guessed answer into the transcript.
      if (this.#requiredRead && !this.#readCompleted) return;
      if (!this.signal.aborted) transcript.delta(params.type === 'reasoning-delta' ? 'reasoning' : 'text', params.text);
      return;
    }
    if (method === 'acp/read-retry') {
      this.#readRetried = true;
      this.#session.notice('Required read skipped', 'Retrying once to read the requested file before answering.');
      return;
    }
    if (method === 'acp/dispatch') return transcript.dispatch(params.callId);
    if (method === 'acp/usage') return transcript.usage(params);
    if (method === 'acp/team') return this.#session.teammates.event(params);
    if (method === 'acp/display') return transcript.display(params.callId, params.detail);
    if (method === 'user-question.cancelled') {
      this.#questions.get(params.requestId)?.abort();
      return;
    }
    if (method !== 'session.event') return;
    if (!this.signal.aborted) this.seen = params.event.seq;
    const { data, type, surfaceOp } = params.event;
    switch (type) {
      case 'user/message':
        if (surfaceOp === 'append' && data.source?.kind === 'user' && this.#steering.has(data.id)) {
          this.#steering.set(data.id, 'inserted');
          transcript.user(data.id, data.content);
        } else this.userMessage(data, surfaceOp);
        break;
      case 'llm/retry':
        if (['TRANSPORT', 'TIMEOUT'].includes(data.failure?.code)) {
          this.#session.notice('Model connection interrupted', 'Harness is retrying the current step on the same route.');
        }
        break;
      case 'llm/retry-started':
        this.#retries++;
        break;
      case 'compaction/start':
        if (data.turn != null) this.#session.notice('Compacting context', 'Harness is summarizing earlier steps.', 'info');
        break;
      case 'compaction/summary':
        this.#compactions.push({ items: data.shadowedSeqs.length, omitted: data.omittedSeqs?.length ?? 0,
          shortened: !!data.toolResultLimits, outcome: 'summarized' });
        break;
      case 'compaction/end': {
        if (data.turn == null) break;
        let item = this.#compactions.at(-1);
        if (item?.outcome !== 'summarized') this.#compactions.push(item = {});
        item.outcome = data.error == null ? 'compacted' : 'failed';
        this.#session.notice(item.outcome === 'failed' ? 'Automatic compaction failed' : 'Context compacted',
          item.outcome === 'failed' ? 'Check the context meter before continuing.' :
              'Use /result to retrieve original tool output from this session.', data.error == null ? 'info' : 'warning');
        break;
      }
      case 'tool/result': {
        const call = transcript.event(params.event, this.signal.aborted);
        if (this.#requiredRead) {
          if (call?.name === 'read' && call.status === 'completed' &&
              call.locations?.[0]?.path === this.#requiredRead) this.#readCompleted = true;
        }
        break;
      }
      case 'approval/asked':
        this.#approvals.set(data.id, { ...data, controller: new AbortController() });
        break;
      case 'approval/decided':
        this.#approvals.get(data.id)?.controller.abort();
        this.#approvals.delete(data.id);
        break;
      case 'plan/mode':
        this.#session.modeChanged(data.active);
        break;
      case 'turn/end':
        this.#reason = data.reason;
        break;
      default:
        transcript.event(params.event, this.signal.aborted);
    }
  }

  async #ask(tool, title, description, choices, controller) {
    const signal = AbortSignal.any([this.signal, controller.signal]);
    if (signal.aborted) return;
    const session = this.#session;
    return this.#hold(async () => {
      await session.drain();
      if (signal.aborted) return;
      const { outcome } = await session.client.request('session/request_permission', {
        sessionId: session.sessionId, title, description, options: choices,
        // T3 prefers the subject's title. For plan review, this must be the
        // native question rather than the internal name of the tool.
        ...(tool && { subject: { type: 'tool_call', toolCall: { ...tool, title } } }),
      }, { cancellationSignal: signal, stopWaitingOnCancel: true });
      if (!signal.aborted && outcome.outcome === 'selected') {
        return choices.find(o => o.optionId === outcome.optionId)?.kind;
      }
    }).catch(() => undefined); // Unavailable or invalid decisions grant nothing.
  }

  async permission({ callId, toolName, reason }) {
    const tool = this.#session.transcript.call(callId);
    const pending = [...this.#approvals.values()].find(a =>
      !a.claimed && a.callId === callId && a.toolName === toolName && a.reason === reason);
    if (!pending || (callId !== undefined && tool?.name !== toolName)) return { outcome: 'cancelled' };
    pending.claimed = true;
    if (reason && !this.signal.aborted) this.#session.sandboxNotice(reason);
    const kind = await this.#ask(tool, tool?.title ?? 'Permission for ' + toolName, reason, options, pending.controller);
    return { outcome: kind === 'allow_once' ? 'allowed-once' : kind === 'reject_once' ? 'rejected' : 'cancelled' };
  }

  // The client's permission policy is independent of the Harness preset.
  // Give it a veto before submitting any unrestricted turn, even on resume.
  async confirmFullAccess() {
    const kind = await this.#ask(undefined, 'Allow Harness full access for this turn?',
      'Harness can run commands and change files outside the workspace without further sandbox approval.',
      options, new AbortController());
    if (this.signal.aborted) throw RequestError.requestCancelled();
    if (kind !== 'allow_once') throw RequestError.invalidRequest(undefined,
      'Full access was not approved. Select Read-only or Workspace write under Harness permissions.');
  }

  // Reports requires_action while any prompt of this turn waits for the user.
  async #hold(wait) {
    if (this.#finished) return;
    if (++this.#waiting === 1) this.#session.state('requires_action');
    try { return await wait(); }
    finally {
      if (--this.#waiting === 0 && !this.#finished && !this.signal.aborted && !this.#reason) {
        this.#session.state('running');
      }
    }
  }

  // An ordinary ask_user_question batch becomes a form elicitation. A batch
  // with an intent, such as plan review, never takes this path.
  async #ordinary(questions, requestId) {
    const controller = new AbortController();
    this.#questions.set(requestId, controller);
    try {
      return await askQuestions(this.#session, questions,
        AbortSignal.any([this.signal, controller.signal]), wait => this.#hold(wait));
    } finally {
      this.#questions.delete(requestId);
    }
  }

  async question({ questions, requestId }) {
    if (ordinary(questions)) return this.#ordinary(questions, requestId);
    const question = questions[0];
    const intent = question?.intent;
    const tool = this.#session.transcript.call(intent?.callId);
    if (questions.length !== 1 || intent?.kind !== 'plan-review' || tool?.name !== 'exit_plan_mode' ||
        question.options.length !== 2 || !question.options.some(o => o.label === intent.approve)) {
      return { cancelled: true };
    }
    const controller = new AbortController();
    this.#questions.set(requestId, controller);
    try {
      const kind = await this.#ask(tool, question.question, question.detail, reviews, controller);
      if (!kind) return { cancelled: true };
      const label = kind === 'allow_once' ? intent.approve : question.options.find(o => o.label !== intent.approve)?.label;
      if (!label) return { cancelled: true };
      return { answers: [{ id: question.id, selected: [label] }] };
    } finally {
      this.#questions.delete(requestId);
    }
  }

  // `failure` is a RequestError meant for the client, or any other truthy value
  // for a failure whose details stay private.
  finish(failure) {
    this.#finished = true;
    for (const { controller } of this.#approvals.values()) controller.abort();
    for (const controller of this.#questions.values()) controller.abort();
    this.#session.transcript.finish(this.signal.aborted);
    const status = this.#outcome(failure);
    const meta = {};
    if (this.#steering.size) {
      const deliveries = Array.from(this.#steering, ([messageId, state]) => ({
        messageId, state: state === 'queued' ? (this.#reason ? 'not_inserted' : 'unknown') : state,
      }));
      meta['deepseek-harness-acp/steering'] = deliveries;
      if (deliveries.some(row => row.state !== 'inserted')) {
        this.#session.notice('Steering not confirmed', 'Check the transcript before sending missing instructions again.');
      } else if (status.stopReason !== 'end_turn') {
        this.#session.notice('Steering inserted', 'The correction is in the conversation, but the turn did not finish.');
      }
    }
    if (this.#requiredRead) meta['deepseek-harness-acp/readCompleted'] = this.#readCompleted;
    if (this.#readRetried) meta['deepseek-harness-acp/readRetried'] = true;
    if (this.#retries) meta['deepseek-harness-acp/retries'] = this.#retries;
    if (this.#compactions.length) meta['deepseek-harness-acp/compactions'] = this.#compactions;
    const code = this.#reason?.error?.code;
    if (['TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED'].includes(code)) meta['deepseek-harness-acp/transport'] = code;
    return Object.keys(meta).length ? { ...status, _meta: meta } : status;
  }

  #outcome(failure) {
    if (this.signal.aborted) return { stopReason: 'cancelled' };
    try {
      if (failure instanceof RequestError) throw failure;
      if (failure || !this.inserted) {
        throw new RequestError(-32603, 'Harness could not finish the turn. Check the installed runtime and model configuration.');
      }
      const stopReason = stop(this.#reason);
      if (stopReason === 'end_turn' && this.#requiredRead && !this.#readCompleted) {
        throw new RequestError(-32603, 'The required file read did not complete. Treat this answer as unverified.');
      }
      if (stopReason === 'end_turn' && [...this.#steering.values()].includes('queued')) {
        throw new RequestError(-32603, 'The turn ended before all steering messages were inserted.');
      }
      return { stopReason };
    } catch (error) {
      const { code, message } = error instanceof RequestError ? error : RequestError.internalError();
      return { stopReason: 'error', error: { code, message } };
    }
  }
}
