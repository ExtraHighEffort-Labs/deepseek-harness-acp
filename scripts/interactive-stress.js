// Opt in with npm test -- scripts/interactive-stress.js. Count every workload
// request, separately from connection setup and teardown.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { features } from '../fixtures/features-client.js';

test('1,000 mixed interactive ACP v2 requests', { timeout: 900000 }, async t => {
  const client = await features(t).connect();
  let count = 0;
  const block = text => [{ type: 'text', text }];
  for (let batch = 0; batch < 10; batch++) {
    const session = await client.open();
    for (let round = 0; round < 10; round++) {
      const key = 'retry-' + batch + '-' + round;
      const text = ['hello', 'αβ測試', '🧭', 'left\nright', 'a'.repeat(2048), '/status inside normal text',
        'C:/synthetic/work', '  whitespace  ', 'x'.repeat(64), 'final'][round];
      const first = await session.turn(text, { key });
      assert.equal(first.text, 'Answer ' + text);
      count++;
      const retry = await session.call('session/prompt', { prompt: block(text), idempotencyKey: key });
      assert.equal(retry.result?.messageId, first.user.messageId);
      count++;
      assert.equal((await session.turn('previous')).text, 'Answer ' + text);
      count++;
      const meter = (await session.turn('meter')).updates.find(u => u.sessionUpdate === 'usage_update');
      assert.equal(meter?._meta?.['deepseek-harness-acp/turnUsage']?.totalTokens, 128);
      count++;
      assert.match((await session.turn('/status')).text, /deepseek-/);
      count++;
      const model = round % 2 ? 'deepseek-flash' : 'deepseek-fixture';
      assert.match((await session.turn('/model ' + model)).text, new RegExp('^' + model));
      count++;
      assert.equal((await session.turn('config')).text, 'Answer ' + model + '/high');
      count++;
      const idle = await session.call('_session/steering', { prompt: block('idle') });
      assert.equal(idle.result?.outcome, 'promptRequired');
      count++;
      await session.refuses('session/set_config_option', { type: 'id', configId: 'model', value: 'bad-' + round });
      count++;
      if (round === 9) {
        const fork = await session.call('session/fork', { messageId: first.user.messageId });
        assert.equal(fork.result?.count, 37, JSON.stringify(fork.error));
      } else {
        await session.refuses('_session/steering', { prompt: round % 2 ? [] : block(' ') });
      }
      count++;
    }
    assert.ok((await session.call('session/close')).result);
    t.diagnostic(count + ' verified requests');
  }
  assert.equal(count, 1000);
});
