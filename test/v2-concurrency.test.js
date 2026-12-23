import assert from 'node:assert/strict';
import { test } from 'node:test';
import { features } from '../fixtures/features-client.js';
import { retryIndex } from '../src/v2/store.js';

test('busy waits yield, respect cancellation and only retry a failed SQLite operation', async () => {
  const busy = Object.assign(new Error('busy'), { errcode: 5 });
  let attempts = 0;
  const retry = retryIndex(() => {
    if (++attempts < 3) throw Object.assign(new Error('index'), { cause: busy });
    return 7;
  });
  assert.equal(attempts, 1);
  assert.equal(await retry, 7);
  assert.equal(attempts, 3);

  const controller = new AbortController();
  const aborted = retryIndex(() => { attempts++; throw busy; }, controller.signal);
  controller.abort();
  await assert.rejects(aborted, { code: -32800 });
  assert.equal(attempts, 4);
  const failure = Object.assign(new Error('constraint'), { errcode: 19 });
  await assert.rejects(retryIndex(() => { attempts++; throw failure; }), error => error === failure);
  // A later error from an asynchronous handler is not the index operation.
  await assert.rejects(retryIndex(async () => { attempts++; throw busy; }), error => error === busy);
  assert.equal(attempts, 6);
});

test('connections sharing a home can list, rename and submit simultaneously without losing receipts',
  { timeout: 120000 }, async t => {
    const { connect } = features(t);
    const first = await connect();
    const clients = [first, await connect(first), await connect(first)];
    const sessions = await Promise.all(clients.map(c => c.open()));
    await Promise.all(clients.map(c => c.list()));
    const submissions = [];
    for (let wave = 0; wave < 8; wave++) {
      const key = 'shared-' + wave;
      await Promise.all(sessions.map(async (session, i) => {
        const title = 'Client ' + i + ' wave ' + wave;
        const reply = await session.call('session/set_title', { title });
        assert.equal(reply.result?.title, title, JSON.stringify(reply.error));
      }));
      submissions.push(await Promise.all(sessions.map(async (session, i) => {
        const text = 'payload-' + wave + '-' + i;
        const turn = await session.turn(text, { key });
        assert.equal(turn.text, 'Answer ' + text);
        return { key, user: turn.user };
      })));
    }
    const closes = await Promise.all(sessions.map(session => session.call('session/close')));
    for (const reply of closes) assert.deepEqual(reply.result, {}, JSON.stringify(reply.error));
    for (const c of clients) {
      assert.ok(!c.received.some(m => m.params?.update?.severity === 'error'));
      await c.shutdown();
    }
    const cold = await connect(first);
    for (const [i, { sessionId }] of sessions.entries()) {
      const restored = cold.session(sessionId);
      await restored.resume();
      for (const wave of submissions) {
        const { user, key } = wave[i];
        const retry = await restored.call('session/prompt', { prompt: user.content, idempotencyKey: key });
        assert.deepEqual(retry.result, { messageId: user.messageId });
        assert.deepEqual(retry.updates, []);
      }
      const replay = await restored.resume({ replayFrom: { type: 'start' } });
      assert.deepEqual(replay.filter(m => m.sessionUpdate === 'user_message'), submissions.map(w => w[i].user));
      await restored.call('session/close');
    }
  });
