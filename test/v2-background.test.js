import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { updates, v2 } from '../fixtures/v2-client.js';
import { DisplayTerminal, observeJobs, savedOutputs } from '../src/v2/terminals.js';
import { boundedOutput } from '../src/v2/terminal-output.js';

const timeout = 60_000;
const windows = process.platform === 'win32';
const shell = windows ? 'pwsh' : 'bash';
const replayFrom = { type: 'start' };
const call = (name, args) => 'call ' + JSON.stringify([name, args]);
const command = (win, unix, extra) => call(shell, { command: windows ? win : unix, description: 'Test', ...extra });

// Each terminal and shell call as the client has them after these updates.
function shells(list) {
  const terminals = {};
  const calls = {};
  for (const { sessionUpdate, terminalId, toolCallId, ...update } of list) {
    if (terminalId) {
      const term = terminals[terminalId] ??= { output: '' };
      if (update.output) term.output = '';
      term.output += Buffer.from(update.data ?? update.output?.data ?? '', 'base64');
      if (update.exitStatus) term.exitStatus = update.exitStatus;
      if (update.command) term.command = update.command;
    } else if (toolCallId) {
      const call = calls[toolCallId] ??= { content: [] };
      if (sessionUpdate === 'tool_call_content_chunk') call.content.push(update.content);
      else Object.assign(call, update.content && { content: [...update.content] }, update.status && { status: update.status });
    }
  }
  return { terminals, calls };
}

// The same session in a new process, which knows only Harness's log.
async function reopened(t, client) {
  await client.shutdown();
  const next = await v2(t, [], client);
  const { updates: history } = await next.resume(90, { replayFrom });
  await next.shutdown();
  return shells(history);
}

// Harness's job service and session log, as far as the worker uses them.
function harness({ origin, full = false } = {}) {
  const log = [];
  const session = { header: { origin } };
  const output = new Map();
  let logged, announce;
  const append = (type, data, extra) => log.push({ type, seq: log.length + 1, data, ...extra });
  const returned = observeJobs({
    get: () => ({
      events: { subscribe: (_, handler) => { announce = handler; } },
      readAt: (id, cursor) => ({ chunks: [{ text: output.get(id).slice(cursor) }], next: output.get(id).length }),
    }),
    on: (_, handler) => { logged = handler; },
  }, { notify() {} }, (to, type, data) => {
    assert.equal(to, session);
    if (full) throw new Error('Closed');
    append(type, data, { ignorable: true });
  });
  return {
    call: callId => append('tool/call', { callId }),
    start(jobId, callId, rootCallId = callId) {
      const data = { jobId, kind: 'pwsh', toolCall: { callId, rootCallId } };
      append('job/registered', data);
      logged(session, { type: 'job/registered', data });
      announce({ type: 'registered', job: { id: jobId, owner: 'session', kind: 'pwsh' } });
    },
    end(jobId, text, status = 'completed', exitCode) {
      output.set(jobId, text);
      announce({ type: 'settled', job: { id: jobId, status, exitCode } });
      // Harness repeats the output event once a job has ended.
      announce({ type: 'output', id: jobId });
    },
    returned: (callId, unlogged) => returned(session, callId, unlogged),
    append,
    saved: () => [...savedOutputs(log, event => event.ignorable && event)],
  };
}

test('only output that the tool result lacks is saved, for the call it belongs to', () => {
  const h = harness();
  h.call('same');
  h.start('job-1', 'same');
  h.returned('same', true);
  h.call('same');
  h.start('job-2', 'same');
  h.end('job-2', 'stopped', 'killed');
  h.returned('same', false);
  h.end('job-1', 'background', 'completed', 0);
  h.call('done');
  h.start('job-3', 'done');
  h.end('job-3', 'in the result', 'completed', 0);
  h.returned('done', false);
  // A tool that runs a command inside another one has no card of its own.
  h.start('job-4', 'inner', 'done');
  h.returned('inner', true);
  h.end('job-4', 'nested');
  assert.deepEqual(h.saved(), [[3, { output: 'stopped', exitStatus: {} }],
    [1, { output: 'background', exitStatus: { exitCode: 0 } }]]);
  for (const data of [undefined, {}, { jobId: 'job-3', output: 1, exitStatus: {} }, { jobId: 'other', output: 'x', exitStatus: {} }]) {
    h.append('plugin:deepseek-harness-acp/output', data, { ignorable: true });
  }
  assert.equal(h.saved().length, 2);
});

test('saved output has a size limit, ends in a whole character and never breaks a command', () => {
  const run = (h, text) => {
    h.call('one');
    h.start('job', 'one');
    h.returned('one', true);
    h.end('job', text);
    return h.saved()[0]?.[1].output;
  };
  const cut = run(harness(), 'a' + '🥝'.repeat(20_000) + 'failed');
  assert.match(cut, /^a🥝+\n\[Output truncated — middle omitted\]\n🥝+failed$/u);
  assert.ok(Buffer.byteLength(cut) <= 65_536);
  assert.equal(run(harness(), ''), '');
  assert.equal(run(harness({ full: true }), 'text'), undefined);
  assert.equal(run(harness({ origin: 'subagent' }), 'text'), undefined);
});

test('a long terminal preserves the first and last lines at arbitrary byte boundaries', () => {
  const sample = 'begin\n' + '🌱x'.repeat(40_000) + '\nfinal error\n';
  const data = Buffer.from(sample);
  const expected = boundedOutput(sample);
  assert.equal(boundedOutput('a'.repeat(65_536)), 'a'.repeat(65_536));
  assert.ok(Buffer.byteLength(expected) <= 65_536);
  assert.ok(expected.startsWith('begin\n') && expected.endsWith('\nfinal error\n'));
  assert.match(expected, /Output truncated/);
  assert.doesNotMatch(expected, /\uFFFD/);
  for (const size of [109, 32769, 65536, data.length]) {
    const updates = [];
    const terminal = new DisplayTerminal({ toolCallId: 't', rawInput: { command: 'example' } },
      process.cwd(), 'j', update => updates.push(update));
    terminal.start();
    for (let at = 0; at < data.length; at += size) {
      terminal.output(data.subarray(at, at + size).toString('base64'));
    }
    terminal.complete({ exitCode: 1 });
    assert.equal(shells(updates).terminals['shell:t'].output, expected);
    assert.equal(Buffer.from(terminal.snapshot().output.data, 'base64').toString(), expected);
    assert.equal(terminal.snapshot().exitStatus.exitCode, 1);
  }
});

test('a foreground command keeps the end of long output live and after reopening', { timeout }, async t => {
  const c = await v2(t);
  // Let Harness publish the first block before the second fills its own
  // 64,000-character job history. The adapter sees both blocks.
  const input = command("Write-Output 'begin'; Write-Output ('x' * 40000); Start-Sleep -Milliseconds 500; " +
    "Write-Output ('y' * 35000); Write-Output 'final-error'; exit 1",
    "echo begin; printf '%040000d\\n' 0; sleep 1; printf '%035000d\\n' 0; echo final-error; exit 1");
  const live = shells((await c.turn(2, input)).messages);
  const [term] = Object.values(live.terminals);
  assert.ok(term.output.includes('begin') && term.output.includes('final-error'));
  assert.match(term.output, /Output truncated/);
  assert.ok(Buffer.byteLength(term.output) <= 65_536);
  assert.equal(term.exitStatus.exitCode, 1);
  assert.deepEqual(await reopened(t, c), live);
});

const settled = (_, all) => updates(all).some(u => u.exitStatus) &&
  updates(all).some(u => u.state === 'idle' && !u.background.length);
const printed = marker => (_, all) => Object.values(shells(updates(all)).terminals).some(term => term.output.includes(marker));

// Harness also moves a command to the background when its time limit passes.
for (const [how, options] of [['a background command', { run_in_background: true }],
  ['a command that moved to the background', { timeoutMs: 2000 }]]) {
  test('a reopened session shows what ' + how + ' printed and how it ended', { timeout }, async t => {
    const c = await v2(t);
    c.submit(2, command("Write-Output 'early-marker'; Start-Sleep -Seconds 4; Write-Output 'late-marker'; exit 3",
      'echo early-marker; sleep 4; echo late-marker; exit 3', options));
    const live = shells(updates(await c.collect(settled)));
    const [term] = Object.values(live.terminals);
    assert.match(term.output, /early-marker\r?\nlate-marker\r?\n$/);
    assert.deepEqual(term.exitStatus, { exitCode: 3 });
    assert.deepEqual(await reopened(t, c), live);
  });
}

test('a background command that ends with its app keeps its output', { timeout }, async t => {
  const c = await v2(t);
  c.submit(2, 'background');
  const seen = [];
  await c.collect((frame, all) => { seen.push(frame);
    return printed('early-marker')(frame, all) && updates(all).some(u => u.state === 'idle'); });
  const { terminals, calls } = await reopened(t, c);
  const [term] = Object.values(terminals);
  assert.match(term.output, /early-marker\r?\n$/);
  assert.ok(term.exitStatus);
  assert.deepEqual(calls, shells(updates(seen)).calls);
});

for (const how of ['session/cancel', 'tool_call/cancel']) {
  test('a reopened session shows what a command printed before ' + how + ' stopped it', { timeout }, async t => {
    const c = await v2(t);
    c.submit(2, command("Write-Output 'built-step-1'; Start-Sleep -Seconds 30", 'echo built-step-1; sleep 30'));
    const frames = await c.collect(printed('built-step-1'));
    const { toolCallId } = updates(frames).find(u => u.kind === 'execute');
    if (how === 'session/cancel') c.cancel();
    else c.request(3, 'tool_call/cancel', { toolCallId });
    frames.push(...await c.collect(frame => frame.params?.update?.state === 'idle'));
    const live = shells(updates(frames));
    assert.equal(live.calls[toolCallId].status, 'cancelled');
    assert.equal(live.calls[toolCallId].content[0].type, 'terminal');
    assert.match(Object.values(live.terminals)[0].output, /built-step-1\r?\n$/);
    assert.deepEqual(await reopened(t, c), live);
  });
}

// Harness can start a turn by itself. ACP shows nothing of it and can't stop it.
test('a goal starts no turn after the reply, whether the model or another app sets it', { timeout }, async t => {
  const c = await v2(t);
  const created = await c.turn(2, call('create_goal', { objective: 'Keep going' }));
  assert.equal(created.text, 'Answer refused');
  await c.turn(3, 'set-goal');
  await delay(1500);
  const { requests } = JSON.parse((await c.turn(4, 'probe-requests')).text.slice(7));
  assert.equal(requests, 4);
});

test('a finished background command waits for the next prompt, which gives its result to the model',
  { timeout }, async t => {
    const c = await v2(t);
    c.submit(2, command('Start-Sleep -Seconds 2; Write-Output late-marker', 'sleep 2; echo late-marker',
      { run_in_background: true }));
    const frames = updates(await c.collect((_, all) => updates(all).some(u => u.exitStatus) &&
      updates(all).some(u => u.state === 'idle' && !u.background.length)));
    assert.deepEqual(frames.filter(u => u.stopReason).map(u => u.stopReason), ['end_turn']);
    await delay(1500);
    const { requests, notices } = JSON.parse((await c.turn(3, 'probe-requests')).text.slice(7));
    assert.equal(requests, 3);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /late-marker/);
  });
