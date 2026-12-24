import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transport } from '../fixtures/transport-home.js';
import { features } from '../fixtures/features-client.js';
import { addUsage } from '../src/v2/worker.js';

const text = text => [{ type: 'text', text }];
const timeout = 90000;

test('turn usage sums steps and omits missing or unsafe counters', () => {
  const a = addUsage(undefined, { inputTokens: 7, outputTokens: 2, totalTokens: 9, private: 42 });
  assert.deepEqual(addUsage(a, { inputTokens: 3, outputTokens: 1 }), { inputTokens: 10, outputTokens: 3 });
  assert.deepEqual(addUsage(a, { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: -1 }), {});
});

test('discover, select, plan, meter and replay', { timeout }, async t => {
  const client = await features(t).connect();
  const session = await client.open();
  const status = await session.turn('/status', { key: 'command' });
  assert.match(status.text, /deepseek-flash/);
  const retry = await session.call('session/prompt', { prompt: text('/status'), idempotencyKey: 'command' });
  assert.equal(retry.result?.messageId, status.user.messageId);
  assert.deepEqual(retry.updates, []);
  assert.match((await session.turn('/skills')).text, /./);
  assert.match((await session.turn('/compact')).text, /No compactable/);
  assert.match((await session.turn('/model')).text, /deepseek-fixture/);
  await session.turn('/model deepseek-fixture');
  assert.equal((await session.turn('config')).text, 'Answer deepseek-fixture/high');
  await session.refuses('session/prompt', { prompt: text('/model unknown') });
  assert.match((await session.turn('/plan')).text, /plan/);
  await session.turn('/plan default');
  const meter = rows => rows.find(u => u.sessionUpdate === 'usage_update')?._meta?.['deepseek-harness-acp/turnUsage'];
  const live = meter((await session.turn('meter')).updates);
  assert.deepEqual(live, { inputTokens: 112, outputTokens: 16, totalTokens: 128 });
  assert.deepEqual(meter(await session.resume({ replayFrom: { type: 'start' } })), live);
  await session.turn('history '.repeat(1500));
  assert.match((await session.turn('/compact')).text, /^Compacted [1-9]\d* history items/);
  assert.equal((await session.turn('still-running')).text, 'Answer still-running');
});

test('fork through a completed user message and continue independently', { timeout }, async t => {
  const client = await features(t).connect();
  const source = await client.open();
  const { user } = await source.turn('first');
  await source.turn('second');
  await source.refuses('session/fork', { cwd: 'other' });
  await source.refuses('session/fork', { messageId: 'missing' });
  const { result, error } = await source.call('session/fork', { messageId: user.messageId });
  assert.equal(error, undefined);
  assert.equal(result.count, 1);
  const branch = client.session(result.sessionId);
  const replay = await branch.resume({ replayFrom: { type: 'start' } });
  assert.deepEqual(replay.filter(u => u.sessionUpdate === 'user_message').map(u => u.content[0].text), ['first']);
  assert.equal((await branch.turn('previous')).text, 'Answer first');
  assert.equal((await source.turn('previous')).text, 'Answer second');
  const whole = await source.call('session/fork');
  assert.equal(whole.result?.count, 3);
  assert.notEqual(whole.result.sessionId, result.sessionId);
});

test('steering reaches the active turn and does not wake idle sessions', { timeout }, async t => {
  const client = await features(t).connect();
  const session = await client.open();
  const steer = prompt => session.call('_session/steering', { prompt: text(prompt) });
  assert.equal((await steer('idle')).result?.outcome, 'promptRequired');
  for (const prompt of [[], text('  '), text('x'.repeat(65537)), [...text('a'), ...text('b')]]) {
    await session.refuses('_session/steering', { prompt });
  }
  const id = session.submit('steer-window');
  await client.collect(f => f.id === id);
  await session.refuses('session/fork', {}, -32600);
  const { result, error, frames } = await steer('redirect');
  assert.equal(error, undefined);
  assert.equal(result.outcome, 'queued');
  frames.push(...await client.collect(f => f.params?.update?.state === 'idle'));
  const rows = frames.map(f => f.params?.update).filter(Boolean);
  assert.equal(rows.filter(u => u.messageId === result.messageId).length, 1);
  assert.match(rows.map(u => u.content?.text).join(''), /Answer redirect/);
  assert.deepEqual(rows.at(-1)._meta['deepseek-harness-acp/steering'],
    [{ messageId: result.messageId, state: 'inserted' }]);
  assert.equal((await session.turn('next')).text, 'Answer next');
});

test('a failed step cannot silently lose steering or leak it into the next turn', { timeout }, async t => {
  const client = await features(t).connect();
  const session = await client.open();
  const id = session.submit('steer-network-failure');
  await client.collect(f => f.id === id);
  const { result, frames } = await session.call('_session/steering', { prompt: text('not delivered') });
  assert.equal(result.outcome, 'queued');
  frames.push(...await client.collect(f => f.params?.update?.state === 'idle'));
  const idle = frames.at(-1).params.update;
  assert.equal(idle.stopReason, 'error');
  assert.equal(idle._meta['deepseek-harness-acp/transport'], 'TRANSPORT');
  assert.deepEqual(idle._meta['deepseek-harness-acp/steering'],
    [{ messageId: result.messageId, state: 'not_inserted' }]);
  assert.ok(!JSON.stringify(frames).includes('private-test-detail'));
  assert.equal((await session.turn('previous')).text, 'Answer steer-network-failure');
});

test('failed compaction produces a machine-readable error and keeps history', { timeout }, async t => {
  const client = await features(t).connect();
  const session = await client.open();
  const input = 'fail-summary-test '.repeat(500);
  await session.turn(input);
  const failed = await session.turn('/compact', { stopReason: 'error', key: 'summary' });
  const idle = failed.updates.at(-1);
  assert.equal(idle.error.code, -32603);
  assert.equal(idle._meta['deepseek-harness-acp/compact'].outcome, 'summary');
  assert.ok(!JSON.stringify(failed).includes('private-test-detail'));
  const retry = await session.call('session/prompt', { prompt: text('/compact'), idempotencyKey: 'summary' });
  assert.equal(retry.result.messageId, failed.user.messageId);
  assert.deepEqual(retry.updates, []);
  assert.equal((await session.turn('previous')).text, 'Answer ' + input);
});

test('required read must succeed on the requested file in this turn', { timeout }, async t => {
  const client = await features(t).connect();
  const session = await client.open();
  const key = 'deepseek-harness-acp/requiredRead';
  const done = turn => turn.updates.at(-1)._meta['deepseek-harness-acp/readCompleted'];
  for (const path of ['../other', '', client.cwd, 12]) {
    await session.refuses('session/prompt', { prompt: text('read'), _meta: { [key]: path } });
  }
  const _meta = { [key]: 'sample.txt' };
  assert.equal(done(await session.turn('read', { _meta, permission: 'allow-once' })), true);
  assert.equal(done(await session.turn('ordinary', { _meta, stopReason: 'error' })), false);
  assert.equal(done(await session.turn('read', { _meta: { [key]: 'different.txt' },
    permission: 'allow-once', stopReason: 'error' })), false);
  assert.equal(done(await session.turn('read', { _meta, permission: 'reject-once', stopReason: 'error' })), false);
});

test('only transient account summary failures retry, at most once, before commit', { timeout }, async t => {
  const box = await transport(t);
  await box.signIn();
  const client = await box.connect();
  for (const [cause, retried, stopReason] of [
    ['reset', true, 'end_turn'], ['down', true, 'error'], ['auth', false, 'error'],
  ]) {
    const session = await client.open();
    await session.turn('test-summary-' + cause + ' ' + 'text '.repeat(1500));
    const reply = await session.turn('/compact', { stopReason });
    const summary = reply.updates.at(-1)._meta['deepseek-harness-acp/compact'];
    assert.equal(summary.retried, retried);
    assert.equal(summary.outcome, retried && cause === 'reset' ? 'compacted' : 'summary');
    assert.ok(!JSON.stringify(reply).includes('private-test-detail'));
    await session.call('session/close');
  }
  assert.deepEqual(box.contacts, []);
});
