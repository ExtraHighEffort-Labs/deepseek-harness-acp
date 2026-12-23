import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { features } from '../fixtures/features-client.js';
import { isolated } from '../fixtures/isolated.js';
import { png } from '../fixtures/media-images.js';
import { historyKey, pageRequest, readPage } from '../src/v2/pages.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const timeout = 120000;
const text = text => ({ type: 'text', text });
const link = { type: 'resource_link', name: 'notes', uri: 'file:///example.txt', title: 'Übung 🥝',
  description: 'Fictional source', mimeType: 'text/plain', size: 24, annotations: { priority: 0.75, audience: ['user'] } };
const replayFrom = { type: 'start' };
const users = rows => rows.filter(r => r.sessionUpdate === 'user_message');
const index = c => new DatabaseSync(join(c.home, 'deepseek-harness-acp', 'index.sqlite'));

test('a page crosses event batches without loading the entire conversation', async () => {
  const log = Array.from({ length: 250 }, (_, i) => [
    { type: 'turn/start', seq: 3 * i },
    { type: 'user/message', data: { source: { kind: 'user' } }, seq: 3 * i + 1 },
    { type: 'turn/end', seq: 3 * i + 2 },
  ]).flat();
  let reads = 0;
  const session = { seq: log.length, async readEvents(from, to) {
    assert.ok(to - from <= 128);
    reads++;
    return log.slice(from, to);
  } };
  const page = await readPage(session, 'a', pageRequest('a', { limit: 50 }));
  assert.equal(reads, 2);
  assert.deepEqual(page.log, log.slice(-150));
  const cursor = page.page.nextCursor;
  const next = await readPage(session, 'a', pageRequest('a', { cursor, limit: 50 }));
  assert.deepEqual(next.log, log.slice(-300, -150));
  for (const options of [{ cursor }, { limit: 0 }, { limit: 101 }, { cursor: '??' }]) {
    assert.throws(() => pageRequest('b', options), { code: -32602 });
  }
});

async function command({ dir, home, cwd }, ...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args], {
    cwd: dir, env: isolated({ dir, home, cwd }), windowsHide: true, timeout: 45000,
  });
  return JSON.parse(stdout);
}

test('a portable archive resumes in a fresh home with local settings and no old tool execution', { timeout }, async t => {
  const { connect } = features(t);
  const first = await connect();
  const s = await first.open();
  await s.call('session/set_title', { title: 'Travel' });
  await s.turn([text('look '), link, { type: 'image', mimeType: 'image/png', data: png.toString('base64') }]);
  await s.turn('last user question');
  await s.call('session/set_config_option', { type: 'id', configId: 'model', value: 'deepseek-v4-pro' });
  await s.call('session/close');
  const arch = join(first.dir, 'session.json');
  assert.equal((await command(first, '--sessions')).sessions[0].sessionId, s.sessionId);
  const page = await command(first, '--history', s.sessionId, '1');
  assert.equal(page.turns.length, 1);
  assert.equal(page.turns[0].answer, 'Answer last user question');
  assert.ok(page.nextCursor);
  const saved = await command(first, '--export-session', s.sessionId, arch);
  assert.equal(saved.count, 2);
  const body = await readFile(arch, 'utf8');
  assert.ok(!body.includes('deepseek-v4-pro') && !body.includes('permission'));
  const second = await connect();
  const restored = await command(second, '--import-session', arch, '--cwd', second.cwd);
  assert.notEqual(restored.sessionId, s.sessionId);
  const copy = second.session(restored.sessionId);
  assert.equal((await copy.info()).title, 'Travel');
  const history = users(await copy.resume({ replayFrom }));
  assert.equal(history.length, 2);
  assert.deepEqual(history[0].content[1], link);
  assert.equal(history[0].content[2].data, png.toString('base64'));
  assert.equal((await copy.turn('previous')).text, 'Answer last user question');
  assert.equal((await copy.turn('config')).text, 'Answer deepseek-flash/high');
  const broken = join(second.dir, 'broken.json');
  await writeFile(broken, JSON.stringify({ format: 'deepseek-harness-acp/conversation-1',
    turns: [{ prompt: [{ type: 'tool_call' }], answer: 'bad' }] }));
  await assert.rejects(command(second, '--import-session', broken, '--cwd', second.cwd));
  assert.equal((await second.list()).length, 1);
});

test('history pagination is opt-in, stable after an append and scoped to the session', { timeout }, async t => {
  const { connect } = features(t);
  const c = await connect();
  const first = await c.open();
  for (const prompt of ['zero', 'one', 'two', 'three', 'four']) await first.turn(prompt);
  const page = async (s, cursor) => {
    const { updates, result, error } = await s.call('session/resume',
      { cwd: c.cwd, replayFrom, _meta: { [historyKey]: { limit: 2, cursor } } });
    assert.ok(result, JSON.stringify(error));
    assert.equal(updates.filter(u => u.sessionUpdate === 'replay_complete').length, 1);
    return { prompts: users(updates).map(row => row.content[0].text), cursor: result._meta[historyKey].nextCursor };
  };
  await first.call('session/close');
  const recent = await page(first);
  assert.deepEqual(recent.prompts, ['three', 'four']);
  await first.turn('five');
  const middle = await page(first, recent.cursor);
  assert.deepEqual(middle.prompts, ['one', 'two']);
  assert.deepEqual(await page(first, middle.cursor), { prompts: ['zero'], cursor: undefined });
  const second = await c.open();
  await second.refuses('session/resume', { cwd: c.cwd, replayFrom, _meta: { [historyKey]: { cursor: recent.cursor } } });
  assert.equal(users(await first.resume({ replayFrom })).length, 6);
  const key = 'deepseek-harness-acp/stats';
  const stats = (await c.call('session/list', { _meta: { [key]: true } })).result._meta[key];
  assert.equal(stats.sessions, 2);
  assert.ok(stats.lastStartupMs > 0 && stats.adapterRssBytes > 0 && stats.cachedBytes > 0);
  assert.equal(stats.queuedPrompts, 0);
  assert.equal((await c.call('session/list')).result._meta, undefined);
});

test('portable conversations retain interrupted and refused turns without diagnostics or credentials', { timeout }, async t => {
  const c = await features(t).connect();
  const file = join(c.dir, 'partial.json');
  const reasons = [...Array(20).fill('end_turn'), 'max_tokens', 'refusal', 'error', 'cancelled'];
  await writeFile(file, JSON.stringify({ format: 'deepseek-harness-acp/conversation-1',
    turns: reasons.map(stopReason => ({ prompt: [text(stopReason)], stopReason, answer: stopReason === 'error' ? '' : 'partial' })),
  }));
  const imported = await command(c, '--import-session', file, '--cwd', c.cwd);
  const out = join(c.dir, 'exported.json');
  await command(c, '--export-session', imported.sessionId, out);
  const { turns } = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(turns.map(turn => turn.stopReason), reasons);
  assert.equal(turns.at(-2).answer, '');
  assert.equal((await command(c, '--history', imported.sessionId)).turns.length, 20);
  const session = c.session(imported.sessionId);
  assert.equal((await session.resume()).find(u => u.state)?.stopReason, 'cancelled');
  assert.equal((await session.turn('after')).text, 'Answer after');
});

test('cancellation during a settings save rolls back live and durable selection', { timeout }, async t => {
  const { connect } = features(t);
  const c = await connect(), s = await c.open();
  assert.equal((await s.turn('config')).text, 'Answer deepseek-flash/high');
  const db = index(c);
  try {
    db.exec('BEGIN IMMEDIATE');
    c.send({ id: 41, method: 'session/set_config_option', params: {
      sessionId: s.sessionId, configId: 'model', type: 'id', value: 'deepseek-v4-pro',
    } });
    await delay(40);
    c.send({ method: '$/cancel_request', params: { requestId: 41 } });
    const frames = await c.collect(m => m.id === 41 && !m.method);
    assert.equal(frames.at(-1).error?.code, -32800);
    assert.ok(!frames.some(m => m.params?.update?.sessionUpdate === 'config_option_update'));
    db.exec('ROLLBACK');
    assert.equal((await s.turn('config')).text, 'Answer deepseek-flash/high');
    await s.call('session/close');
    const d = await connect(c), other = d.session(s.sessionId);
    await other.resume();
    assert.equal((await other.turn('config')).text, 'Answer deepseek-flash/high');
  } finally { db.close(); }
});

test('isolate damaged fields, flag them in doctor and make a verified backup before repair', { timeout }, async t => {
  const { connect } = features(t);
  const c = await connect(), s = await c.open();
  for (const item of ['a', 'b', 'c']) await s.turn([text(item), link], { key: item });
  await s.call('session/close');
  const extra = await c.open();
  await extra.call('session/set_title', { title: 'Healthy' });
  const db = index(c);
  const backup = join(c.dir, 'before.sqlite');
  try {
    db.prepare('UPDATE details SET directories=? WHERE session=?').run('broken json', s.sessionId);
    db.prepare('UPDATE submissions SET links=? WHERE rowid=(SELECT min(rowid) FROM submissions)').run('[[1,{}]]');
    assert.equal((await c.list()).length, 2);
    await assert.rejects(command(c, '--repair-index', backup), /Close active/);
    await extra.call('session/close');
    const history = await s.resume({ replayFrom });
    assert.ok(history.some(u => u.sessionUpdate === 'notice'));
    assert.deepEqual(users(history).map(u => u.content[1].type), ['text', 'resource_link', 'resource_link']);
    assert.deepEqual(users(history)[1].content[1], link);
    await s.call('session/close');
    // A resume can clear an unusable directory list. Recreate the bad field.
    db.prepare('UPDATE details SET directories=? WHERE session=?').run('bad-root-value', s.sessionId);
    const diagnostic = await command(c, '--doctor', '--json').catch(e => JSON.parse(e.stdout));
    const check = diagnostic.checks.find(x => x.check === 'index');
    assert.equal(check.status, 'FAIL');
    assert.equal(check.data.issues, 2);
    assert.ok(!JSON.stringify(check).includes('bad-root-value'));
    db.prepare("UPDATE sessions SET settings='bad-settings' WHERE id=?").run(extra.sessionId);
    await extra.refuses('session/resume', { cwd: c.cwd }, -32603);
    const repaired = await command(c, '--repair-index', backup);
    assert.deepEqual(repaired.repaired, { settings: 1, directories: 1, layouts: 1 });
    assert.equal(JSON.parse(db.prepare('SELECT settings FROM sessions WHERE id=?').get(extra.sessionId).settings).model,
      'deepseek-flash');
    const old = new DatabaseSync(backup, { readOnly: true });
    try {
      assert.equal(old.prepare("SELECT count(*) n FROM details WHERE directories='bad-root-value'").get().n, 1);
    } finally { old.close(); }
    await assert.rejects(command(c, '--backup-index', backup), /new backup file/);
    const result = await command(c, '--doctor', '--json').catch(e => JSON.parse(e.stdout));
    assert.equal(result.checks.find(x => x.check === 'index').status, 'OK');
    assert.equal(db.prepare('SELECT count(*) n FROM submissions').get().n, 3);
    assert.equal((await c.list()).length, 2);
  } finally { db.close(); }
});

test('resuming an interrupted answer preserves the partial text and last stop without another turn', { timeout }, async t => {
  const { connect } = features(t);
  const c = await connect(), s = await c.open();
  s.submit('slow', 'stop-once');
  await c.collect(m => m.params?.update?.content?.text === 'started');
  c.send({ method: 'session/cancel', params: { sessionId: s.sessionId } });
  await c.collect(m => m.params?.update?.state === 'idle');
  await c.shutdown();
  const d = await connect(c), reopened = d.session(s.sessionId);
  const state = await reopened.resume();
  assert.equal(state.find(u => u.state)?.stopReason, 'cancelled');
  const history = await reopened.resume({ replayFrom });
  assert.equal(history.filter(u => u.state).length, 1);
  assert.equal(history.find(u => u.state)?.stopReason, 'cancelled');
  assert.equal(history.find(u => u.sessionUpdate === 'agent_message').content[0].text, 'started');
  assert.equal(JSON.parse((await reopened.turn('probe-requests')).text.slice(7)).requests, 1);
});
