import { resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const limit = 64 * 1024;
const shells = ['pwsh', 'bash'];
const outputRecord = 'plugin:deepseek-harness-acp/output';

// Read the non-consuming output cursor. The model's job_read cursor and
// Harness's decision to promote a command to the background stay untouched.
// The function it returns takes each shell call's end.
export function observeJobs(scope, events, appendPluginRecord) {
  const jobs = scope.get('jobs');
  if (!jobs) return () => {};
  const seen = new Map();
  const calls = new Map();

  // Harness logs a job, with its tool call, just before it announces the job. A
  // teammate's commands and those inside another tool have no terminal in ACP.
  scope.on('session/event', (session, { type, data }) => {
    if (type !== 'job/registered' || !shells.includes(data.kind) || session.header.origin === 'subagent') return;
    const { callId, rootCallId } = data.toolCall ?? {};
    if (callId && callId === rootCallId) calls.set(data.jobId, { session, callId });
  });

  // Harness logs what a command printed only in its tool's result. A command that
  // was stopped or outlasts its tool isn't there, so keep the output for replay.
  function finish(jobId, record) {
    if (!record.exitStatus || (record.call && !record.returned)) return;
    seen.delete(jobId);
    if (!record.unlogged || !record.call) return;
    const output = new StringDecoder('utf8').write(Buffer.concat(record.bytes));
    try { appendPluginRecord(record.call.session, outputRecord, { jobId, output, exitStatus: record.exitStatus }); }
    catch { /* Replay then shows the text of the tool's result. */ }
  }

  jobs.events.subscribe({ owners: 'scope' }, event => {
    if (event.type === 'registered') {
      const { id, owner, kind } = event.job;
      if (owner && shells.includes(kind)) seen.set(id, { owner, cursor: 0, bytes: [], call: calls.get(id) });
      calls.delete(id);
      return;
    }
    if (event.type !== 'output' && event.type !== 'settled') return;
    const jobId = event.type === 'output' ? event.id : event.job.id;
    const record = seen.get(jobId);
    if (!record || record.exitStatus) return;
    const sessionId = record.owner;
    if (record.cursor < limit) {
      const read = jobs.readAt(jobId, record.cursor, sessionId);
      const text = read.chunks.map(c => (c.gapBefore ? '\n[Output gap]\n' : '') + c.text).join('');
      const bytes = Buffer.from(text).subarray(0, limit - record.cursor);
      record.cursor = read.next;
      if (bytes.length) {
        if (record.call) record.bytes.push(bytes);
        events.notify('acp/job', { sessionId, jobId, data: bytes.toString('base64') });
      }
    }
    if (event.type === 'settled') {
      const exitStatus = Number.isInteger(event.job.exitCode) ? { exitCode: event.job.exitCode } : {};
      record.exitStatus = exitStatus;
      record.unlogged ||= event.job.status === 'killed';
      events.notify('acp/job', { sessionId, jobId, exitStatus });
      finish(jobId, record);
    }
  });
  return (session, callId, unlogged) => {
    for (const [jobId, record] of seen) {
      if (record.call?.session !== session || record.call.callId !== callId || record.returned) continue;
      record.returned = true;
      record.unlogged ||= unlogged;
      finish(jobId, record);
    }
  };
}

// The saved outputs, by the sequence number of the tool/call each belongs to.
// Harness can repeat a call ID in a later turn, so go by its unique job ID.
export function savedOutputs(log, pluginRecordOf) {
  const calls = new Map();
  const jobs = new Map();
  const outputs = new Map();
  for (const event of log) {
    const { type, seq, data } = event;
    if (type === 'tool/call') calls.set(data.callId, seq);
    if (type === 'job/registered') jobs.set(data.jobId, calls.get(data.toolCall?.callId));
    if (type !== outputRecord) continue;
    const { jobId, output, exitStatus } = pluginRecordOf(event)?.data ?? {};
    if (jobs.get(jobId) && typeof output === 'string' && exitStatus) outputs.set(jobs.get(jobId), { output, exitStatus });
  }
  return outputs;
}

// Terminal lifetimes can outlast the tool's result and even its foreground
// turn. Live and replayed output use the same bounded byte buffer.
export class DisplayTerminal {
  #bytes = [];
  #size = 0;
  #emit;
  #info;
  #ended = false;
  background = false;

  constructor(tool, cwd, jobId, emit) {
    this.#emit = emit;
    this.jobId = jobId;
    this.terminalId = 'shell:' + tool.toolCallId;
    const args = tool.rawInput;
    this.#info = { sessionUpdate: 'terminal_update', terminalId: this.terminalId, command: args.command,
      cwd: typeof args.workdir === 'string' ? resolve(cwd, args.workdir) : cwd,
      ...(jobId && { capabilities: { cancel: {} } }) };
  }

  start() { this.#emit(this.#info); }

  get exited() { return this.#ended; }
  get reference() { return { type: 'terminal', terminalId: this.terminalId }; }

  output(data) {
    if (this.#ended || !data || this.#size >= limit) return;
    const bytes = Buffer.from(data, 'base64').subarray(0, limit - this.#size);
    this.#size += bytes.length;
    this.#bytes.push(bytes);
    this.#emit({ sessionUpdate: 'terminal_output_chunk', terminalId: this.terminalId, data: bytes.toString('base64') });
  }

  complete(exitStatus, output, cwd) {
    if (this.#ended) return;
    if (!this.#size && output) this.output(Buffer.from(output).toString('base64'));
    this.#ended = true;
    const update = { sessionUpdate: 'terminal_update', terminalId: this.terminalId,
      exitStatus, capabilities: null, ...(cwd && { cwd }) };
    this.#info = { ...this.#info, ...update };
    this.#emit(update);
  }

  snapshot() {
    return { ...this.#info, output: { data: Buffer.concat(this.#bytes, this.#size).toString('base64') } };
  }
}
