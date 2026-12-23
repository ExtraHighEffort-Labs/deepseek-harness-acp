import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { root, start } from '../fixtures/client.js';
import { features } from '../fixtures/features-client.js';
import { updates, v2 } from '../fixtures/v2-client.js';
import { SessionResources, WorkerStarts } from '../src/v2/resources.js';

const timeout = 60_000;
const replayFrom = { type: 'start' };
const text = text => ({ type: 'text', text });
const cancel = (c, requestId) => c.send({ method: '$/cancel_request', params: { requestId } });
const setup = { systemPrompt: { mode: 'append', content: [text('Use fixture data.')] } };
const reply = (frames, id) => frames.find(f => f.id === id && !f.method);

async function waitFor(condition) {
  for (let i = 0; i < 600; i++) {
    if (await condition()) return;
    await delay(50);
  }
  assert.fail('Expected the fixture to reach the requested state');
}

// Keep the worker inside profile startup. Even a worker that ignores the
// cancelled request can exit once the test releases the fixture.
async function hold(client) {
  const path = join(client.home, 'cordis.patch.yml');
  const ready = join(client.dir, 'starting');
  const until = join(client.dir, 'continue');
  const name = fileURLToPath(new URL('../fixtures/slow-start.js', import.meta.url));
  const rows = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify([...rows, { insert: [{ id: 'slow-start', name, config: { ready, until } }] }]));
  return { started: () => waitFor(() => existsSync(ready)), release: () => writeFile(until, '') };
}

test('cancelling a new session during startup leaves no discovery entry', { timeout }, async t => {
  const client = await features(t).connect();
  const gate = await hold(client);
  try {
    client.send({ id: 41, method: 'session/new', params: { cwd: client.cwd, ...setup } });
    await gate.started();
    cancel(client, 41);
    const frames = await client.collect(m => m.id === 41 && !m.method);
    assert.equal(frames.at(-1).error?.code, -32800);
    assert.deepEqual(await client.list(), []);
  } finally { await gate.release(); }
});

test('abandoned resume releases its new claim and skips cancelled model and title changes', { timeout }, async t => {
  const { connect } = features(t);
  const first = await connect();
  const s = await first.open();
  const { sessionId } = s;
  await s.call('session/set_title', { title: 'Original' });
  await s.call('session/close');
  const other = await connect(first);
  const gate = await hold(other);
  try {
    other.send({ id: 41, method: 'session/resume', params: { sessionId, cwd: other.cwd, ...setup } });
    await gate.started();
    await s.refuses('session/resume', { cwd: first.cwd }, -32600);
    other.send({ id: 42, method: 'session/set_config_option',
      params: { sessionId, configId: 'model', type: 'id', value: 'deepseek-v4-pro' } });
    other.send({ id: 43, method: 'session/set_title', params: { sessionId, title: 'Cancelled' } });
    for (const id of [42, 43, 41]) cancel(other, id);
    const frames = [];
    await other.collect(m => {
      frames.push(m);
      return [41, 42, 43].every(id => reply(frames, id));
    });
    for (const id of [41, 42, 43]) assert.equal(reply(frames, id).error?.code, -32800);
    assert.deepEqual(updates(frames), []);
    const reopened = await s.call('session/resume', { cwd: first.cwd });
    assert.equal(reopened.result?.configOptions.find(o => o.configId === 'model').currentValue, 'deepseek-flash');
    assert.equal((await s.info()).title, 'Original');
  } finally { await gate.release(); }
});

test('a cancelled reattach cannot close the existing owner', { timeout }, async t => {
  const { connect } = features(t);
  const first = await connect();
  const s = await first.open();
  const { sessionId } = s;
  await s.call('session/set_title', { title: 'Keep' });
  const second = await connect(first);
  const gate = await hold(first);
  try {
    first.send({ id: 41, method: 'session/resume', params: { sessionId, cwd: first.cwd, ...setup } });
    await gate.started();
    cancel(first, 41);
    const frames = await first.collect(m => m.id === 41 && !m.method);
    assert.equal(frames.at(-1).error?.code, -32800);
    await second.session(sessionId).refuses('session/resume', { cwd: second.cwd }, -32600);
  } finally { await gate.release(); }
  assert.equal((await s.turn('next')).text, 'Answer next');
});

test('several unkeyed layouts survive a busy writer and a cold replay', { timeout }, async t => {
  const { connect } = features(t);
  const first = await connect();
  const s = await first.open();
  await s.turn('baseline');
  const prompts = [
    [text('link '), { type: 'resource_link', name: 'sample', uri: 'file:///sample.txt' }],
    [{ type: 'resource', resource: { text: 'first line\nsecond line', uri: 'file:///embedded.txt' } }],
  ];
  const db = new DatabaseSync(join(first.home, 'deepseek-harness-acp', 'index.sqlite'));
  const sent = [];
  try {
    db.exec('BEGIN IMMEDIATE');
    for (const prompt of prompts) sent.push((await s.turn(prompt)).user);
    db.exec('ROLLBACK');
  } finally { db.close(); }
  assert.deepEqual((await s.call('session/close')).result, {});
  const other = await connect(first);
  const history = await other.session(s.sessionId).resume({ replayFrom });
  assert.deepEqual(history.filter(u => u.sessionUpdate === 'user_message').slice(1), sent);
  assert.deepEqual(sent.map(u => u.content), prompts);
});

test('queue counts and shared bytes exclude active work and recognize retries before refusal', { timeout }, async t => {
  const input = [text('queued 🥝')];
  const bytes = Buffer.byteLength(JSON.stringify(input));
  const c = await start(t, 2, [], undefined, true, {
    DSH_ACP_QUEUE_LIMIT: '2', DSH_ACP_QUEUE_BYTES: String(2 * bytes), DSH_ACP_IDLE_TIMEOUT_MS: '50',
  });
  const seen = [];
  const collect = async done => {
    for (let i = 0; i < 150; i++) {
      if (done()) return;
      seen.push(await c.next());
    }
    assert.fail('No response before frame limit');
  };
  const responses = (...ids) => collect(() => ids.every(id => reply(seen, id)));
  const submit = (id, sessionId, key, prompt = input) => c.send({ id, method: 'session/prompt',
    params: { sessionId, prompt, idempotencyKey: key } });
  c.send({ id: 2, method: 'session/new', params: { cwd: c.cwd } });
  await responses(2);
  const one = c.sessionId, two = reply(seen, 2).result.sessionId;
  for (const [id, sessionId] of [[3, one], [4, two]]) {
    submit(id, sessionId, 'read', [text('read')]);
    await collect(() => reply(seen, id) && seen.some(m => m.method === 'session/request_permission' &&
      m.params.sessionId === sessionId));
  }
  // Validation failure must return the reserved bytes.
  submit(12, one, 'invalid', [text(' ')]);
  await responses(12);
  assert.equal(reply(seen, 12).error?.code, -32602);
  submit(5, one, 'first');
  submit(6, one, 'second');
  submit(7, one, 'second');
  submit(8, one, 'third', [text('x')]);
  submit(9, two, 'shared');
  submit(10, one, 'read', [text('read')]);
  await responses(8, 9, 10);
  for (const id of [8, 9]) {
    assert.equal(reply(seen, id).error?.code, -32600);
    assert.match(reply(seen, id).error.message, /queue full/i);
    assert.equal(reply(seen, id).error.data.retryable, true);
  }
  assert.deepEqual(reply(seen, 10).result, reply(seen, 3).result);
  cancel(c, 7);
  await responses(6, 7);
  for (const id of [6, 7]) assert.equal(reply(seen, id).error?.code, -32800);
  submit(11, two, 'shared');
  c.cancel();
  await responses(5);
  assert.equal(reply(seen, 5).error?.code, -32800);
  const ask = seen.find(m => m.method === 'session/request_permission' && m.params.sessionId === two);
  c.send({ id: ask.id, result: { outcome: { outcome: 'selected', optionId: 'reject-once' } } });
  await responses(11);
  assert.ok(reply(seen, 11).result?.messageId);
  await collect(() => seen.filter(m => m.params?.update?.state === 'idle').length === 3);
  const users = updates(seen).filter(u => u.sessionUpdate === 'user_message');
  assert.deepEqual(users.map(u => u.content[0].text), ['read', 'read', 'queued 🥝']);
});

test('waiting message count and byte limits apply independently', () => {
  const resources = new SessionResources({ DSH_ACP_QUEUE_LIMIT: '2', DSH_ACP_QUEUE_BYTES: '100' });
  resources.reserve(0, 5);
  resources.reserve(1, 5);
  assert.throws(() => resources.reserve(2, 1), { code: -32600 });
  assert.throws(() => resources.reserve(0, 91), { code: -32600 });
  resources.release(10);
  resources.reserve(0, 100);
});

test('the idle pool evicts the least recently used worker and drops old timers', async () => {
  const pool = new SessionResources({ DSH_ACP_MAX_IDLE_WORKERS: '2', DSH_ACP_IDLE_TIMEOUT_MS: '30' });
  const evicted = [];
  const [a, b, c] = ['a', 'b', 'c'].map(id => ({ suspend() { evicted.push(id); } }));
  pool.idle(a);
  pool.idle(b);
  pool.active(a);
  pool.idle(a);
  pool.idle(c);
  assert.deepEqual(evicted, ['b']);
  pool.active(c);
  await delay(80);
  assert.deepEqual(evicted, ['b', 'a']);
});

async function logged(t, env) {
  const dir = await mkdtemp(join(root, 'idle-'));
  const file = join(dir, 'worker.log');
  const client = await v2(t, [], undefined, { ...env, DSH_ACP_LOG: file });
  t.after(async () => {
    if (dirname(dir) === root) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const count = async event => (await readFile(file, 'utf8')).trim().split('\n')
    .filter(line => line.includes('"event":"worker/' + event + '"')).length;
  return { client, count };
}

test('idle suspension keeps ownership, model, transcript, and prompt receipts', { timeout }, async t => {
  const { client: c, count } = await logged(t, { DSH_ACP_IDLE_TIMEOUT_MS: '200' });
  await c.configure(2, 'model', 'deepseek-v4-pro');
  const first = await c.turn(3, 'remember me', { key: 'once' });
  await waitFor(async () => await count('exit') === 1);
  c.submit(4, 'remember me', 'once');
  assert.equal((await c.next()).result?.messageId, first.messageId);
  assert.equal(await count('spawn'), 1);
  const d = await v2(t, [], c);
  try {
    d.request(5, 'session/resume', { cwd: c.cwd });
    assert.equal((await d.next()).error?.code, -32600);
  } finally { await d.shutdown(); }
  assert.equal((await c.turn(6, 'previous')).text, 'Answer remember me');
  assert.equal((await c.turn(7, 'config')).text, 'Answer deepseek-v4-pro/high');
  const history = (await c.resume(8, { replayFrom })).updates;
  assert.deepEqual(history.filter(u => u.sessionUpdate === 'user_message').map(u => u.content[0].text),
    ['remember me', 'previous', 'config']);
  assert.ok(await count('spawn') >= 2);
});

test('a failed first index write releases its worker and never publishes a phantom session', { timeout }, async t => {
  const { client: c, count } = await logged(t, { DSH_ACP_MAX_IDLE_WORKERS: '0' });
  c.send({ id: 2, method: 'session/list', params: {} });
  assert.ok((await c.next()).result?.sessions);
  const db = new DatabaseSync(join(c.home, 'deepseek-harness-acp', 'index.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    c.submit(3, 'blocked', 'retry-first');
    const frames = await c.collect((_, all) => reply(all, 3) && updates(all).some(u => u.state === 'idle'));
    assert.equal(reply(frames, 3).error?.code, -32603);
    db.exec('ROLLBACK');
    await waitFor(async () => await count('exit') === 1);
    assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 0);
    assert.equal((await c.turn(4, 'blocked', { key: 'retry-first' })).text, 'Answer blocked');
    const rows = (await c.resume(5, { replayFrom })).updates.filter(u => u.sessionUpdate === 'user_message');
    assert.equal(rows.length, 1);
  } finally { db.close(); }
});

test('a failed attachment write recovers and releases the worker without another prompt', { timeout }, async t => {
  const { client: c, count } = await logged(t, { DSH_ACP_IDLE_TIMEOUT_MS: '200' });
  await c.turn(2, 'warm');
  const db = new DatabaseSync(join(c.home, 'deepseek-harness-acp', 'index.sqlite'));
  try {
    db.exec("CREATE TRIGGER busy BEFORE INSERT ON submissions BEGIN SELECT RAISE(ABORT,'fixture'); END;");
    const input = [{ type: 'resource_link', name: 'sample', uri: 'file:///sample.txt' }];
    const sent = await c.turn(3, input);
    assert.ok(sent.messages.some(u => u.severity === 'error'));
    await delay(400);
    assert.equal(await count('exit'), 0);
    db.exec('DROP TRIGGER busy');
    await waitFor(async () => await count('exit') === 1);
    assert.equal(db.prepare('SELECT count(*) n FROM submissions WHERE links IS NOT NULL').get().n, 1);
    const replay = (await c.resume(5, { replayFrom })).updates;
    assert.deepEqual(replay.find(u => u.messageId === sent.messageId).content, input);
  } finally { db.close(); }
});

test('cold starts queue in order and release their slot on cancellation or startup failure', async () => {
  const pool = new WorkerStarts({ DSH_ACP_MAX_STARTING_WORKERS: '1' });
  const first = Promise.withResolvers();
  const signal = new AbortController().signal;
  const running = pool.run(() => first.promise, signal);
  const abort = new AbortController();
  const waiting = pool.run(() => assert.fail('cancelled startup ran'), abort.signal);
  const order = [];
  const broken = pool.run(() => { order.push(1); throw new Error('startup'); }, signal);
  const last = pool.run(() => order.push(2), signal);
  assert.equal(pool.stats().startingWorkers, 1);
  assert.equal(pool.stats().waitingStarts, 3);
  abort.abort();
  await assert.rejects(waiting, { code: -32800 });
  assert.equal(pool.stats().waitingStarts, 2);
  assert.deepEqual(order, []);
  first.resolve();
  await Promise.all([running, assert.rejects(broken, /startup/), last]);
  assert.deepEqual(order, [1, 2]);
  assert.equal(pool.stats().startingWorkers, 0);
  assert.equal(pool.stats().waitingStarts, 0);
});

test('queued prompts and warm history share a byte allowance', () => {
  const pool = new SessionResources({ DSH_ACP_MEMORY_BYTES: '100', DSH_ACP_IDLE_TIMEOUT_MS: '0' });
  const evicted = [];
  for (const id of [1, 2]) pool.idle({ cachedBytes: 40, suspend: () => evicted.push(id) });
  assert.equal(pool.stats().cachedBytes, 80);
  pool.reserve(0, 50);
  assert.deepEqual(evicted, [1]);
  assert.equal(pool.stats().cachedBytes, 40);
  assert.equal(pool.stats().queuedBytes, 50);
  assert.throws(() => pool.reserve(1, 51), { code: -32600 });
  pool.release(50);
  assert.equal(pool.stats().queuedBytes, 0);
});

test('a large idle transcript can be evicted and restored while expiry is disabled', { timeout }, async t => {
  const { client: c, count } = await logged(t, { DSH_ACP_MEMORY_BYTES: '100', DSH_ACP_IDLE_TIMEOUT_MS: '0' });
  const prompt = 'payload'.repeat(500);
  await c.turn(2, prompt);
  await waitFor(async () => await count('exit') === 1);
  const history = (await c.resume(3, { replayFrom })).updates;
  assert.deepEqual(history.filter(u => u.sessionUpdate === 'user_message').map(u => u.content), [[text(prompt)]]);
});

test('background commands stay alive through the idle timeout and release the worker on exit', { timeout }, async t => {
  const { client: c, count } = await logged(t, { DSH_ACP_MAX_IDLE_WORKERS: '0' });
  c.submit(2, 'background');
  const live = await c.collect(m => m.params?.update?.state === 'idle');
  const ref = updates(live).at(-1).background[0];
  assert.equal(ref.type, 'terminal');
  await delay(350);
  assert.equal(await count('exit'), 0);
  c.request(3, 'terminal/cancel', { terminalId: ref.terminalId });
  const end = await c.collect((_, all) => reply(all, 3) && updates(all).some(u => u.exitStatus));
  assert.deepEqual(reply(end, 3).result, {});
  await waitFor(async () => await count('exit') === 1);
});
