import assert from 'node:assert/strict';
import { test } from 'node:test';
import { features } from '../fixtures/features-client.js';
import { installationInfo } from '../src/installation.js';
import { installRequiredRead } from '../src/v2/required-read.js';

const key = name => 'deepseek-harness-acp/' + name;
const _meta = { [key('requiredRead')]: 'sample.txt' };
const metadata = turn => turn.updates.at(-1)._meta;
const usage = updates => updates.findLast(u => u.sessionUpdate === 'usage_update')?._meta[key('turnUsage')];
const hasFinish = !installationInfo().version.startsWith('0.3.');
const timeout = 60_000;

test('named read choice applies only to the first eligible request of the active root', () => {
  const agent = { session: { id: 'root' }, inbox: { nextStep: [] } };
  const hooks = {};
  let context, extension;
  const services = {
    tools: { get: name => name === 'read' },
    systemPrompt: { context: value => { context = value; } },
    deepseekLlmApiExtensions: { register(name, provider) {
      assert.equal(name, 'tool_choice');
      extension = provider;
    } },
  };
  const requireRead = installRequiredRead({
    get: name => services[name], on: (name, hook) => { hooks[name] = hook; },
  }, () => assert.fail('unexpected retry'));
  const file = 'a {{literal}} "quoted" file.txt';
  const body = { thinking: { type: 'disabled' }, tools: [{ name: 'read' }] };
  const choose = changes => extension.prepare({ hostname: 'api.deepseek.com', sessionId: 'root', body, ...changes });
  assert.equal(context.text({ scope: agent }), '');
  requireRead(agent, file);
  assert.equal(context.interpolate, false);
  assert.ok(context.text({ scope: agent }).includes(JSON.stringify(file)));
  assert.equal(context.text({ scope: {} }), '');
  assert.deepEqual(choose(), { value: { type: 'tool', name: 'read' } });
  for (const changes of [
    { sessionId: 'child' }, { hostname: 'example.org' }, { purpose: 'compaction' },
    { body: { ...body, thinking: { type: 'enabled' } } },
    { body: { ...body, tools: [{ name: 'read', defer_loading: true }] } }, { body: {} },
  ]) assert.equal(choose(changes), undefined);
  const finish = changes => hooks['agent/request-finish']({
    agent, step: 1, reason: { kind: 'stop' }, signal: new AbortController().signal, ...changes,
  }, () => 'pass');
  for (const kind of ['tool-calls', 'max-tokens', 'blocked', 'error', 'aborted']) {
    assert.equal(finish({ reason: { kind } }), 'pass');
  }
  assert.equal(finish({ signal: AbortSignal.abort() }), 'pass');
  agent.inbox.nextStep.push({});
  assert.equal(finish(), 'pass');
  agent.inbox.nextStep.pop();
  hooks['agent/assistant-stream']({ agent, frame: { type: 'chunk', chunk: { type: 'tool-call-delta' } } });
  assert.equal(finish(), 'pass');
  hooks['session/event'](agent.session, { type: 'step/end' });
  assert.equal(choose(), undefined);
  assert.equal(context.text({ scope: agent }), '');
  requireRead(agent, file);
  requireRead(agent, undefined);
  assert.equal(choose(), undefined);
});

test('a skipped read gets one correction in Harness 0.4 without another user message or a leaked guess',
  { timeout }, async t => {
    const client = await features(t).connect();
    const session = await client.open();
    const result = await session.turn('probe-read-skip', {
      _meta, key: 'read-once', permission: 'allow-once', stopReason: hasFinish ? 'end_turn' : 'error',
    });
    assert.equal(metadata(result)[key('readCompleted')], hasFinish);
    assert.equal(usage(result.updates).totalTokens, hasFinish ? 30 : 10);
    if (hasFinish) {
      assert.equal(metadata(result)[key('readRetried')], true);
      assert.match(result.text, /orchard-617/);
      assert.equal(result.asked.length, 1);
      assert.doesNotMatch(JSON.stringify(result), /unverified-guess/);
      const replay = await session.resume({ replayFrom: { type: 'start' } });
      assert.equal(replay.filter(u => u.sessionUpdate === 'user_message').length, 1);
      assert.doesNotMatch(JSON.stringify(replay), /unverified-guess/);
      assert.deepEqual(usage(replay), usage(result.updates));
    }
    const duplicate = await session.call('session/prompt', {
      prompt: [{ type: 'text', text: 'probe-read-skip' }], _meta, idempotencyKey: 'read-once',
    });
    assert.equal(duplicate.result.messageId, result.user.messageId);
    assert.deepEqual(duplicate.updates, []);
    assert.equal((await session.turn('probe-read-now')).text, 'no requirement');
  });

test('required reads use the native permission flow and stop after denial or repeated omission',
  { timeout }, async t => {
    const session = await (await features(t).connect()).open();
    const success = await session.turn('probe-read-now', { _meta, permission: 'allow-once' });
    assert.equal(metadata(success)[key('readCompleted')], true);
    assert.equal(metadata(success)[key('readRetried')], undefined);
    assert.match(success.text, /orchard-617/);
    assert.equal(usage(success.updates).totalTokens, 20);
    const denied = await session.turn('probe-read-now', { _meta, permission: 'reject-once', stopReason: 'error' });
    assert.equal(denied.asked.length, 1);
    assert.equal(metadata(denied)[key('readCompleted')], false);
    assert.equal(metadata(denied)[key('readRetried')], undefined);
    const skipped = await session.turn('probe-read-never', { _meta, stopReason: 'error' });
    assert.equal(metadata(skipped)[key('readCompleted')], false);
    assert.equal(usage(skipped.updates).totalTokens, hasFinish ? 20 : 10);
    assert.equal((await session.turn('probe-read-now')).text, 'no requirement');
  });
