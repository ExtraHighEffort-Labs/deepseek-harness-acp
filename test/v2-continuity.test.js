import assert from 'node:assert/strict';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { features } from '../fixtures/features-client.js';
import { installationInfo } from '../src/installation.js';
import { savedResult, searchHistory } from '../src/v2/recall.js';
import { Teammates } from '../src/v2/teammates.js';
import { association } from '../src/v2/teamwork.js';
import { workspaceFolders } from '../src/v2/workspace.js';

const timeout = 120_000;
const restore = { _meta: { 'deepseek-harness-acp/restoreDirectories': true } };
const tool = (name, params) => 'call ' + JSON.stringify([name, params]);
async function call(session, method, params) {
  const { result, error } = await session.call(method, params);
  assert.ok(result, JSON.stringify(error));
  return result;
}
const set = (s, configId, value) => call(s, 'session/set_config_option',
  { configId, type: typeof value === 'boolean' ? 'boolean' : 'id', value });

test('independent clients can search a new handoff and list the shared home during a pending read', { timeout }, async t => {
  const f = features(t);
  const c = await f.connect();
  const [reader, observer] = await Promise.all([f.connect(c), f.connect(c)]);
  const s = await c.open();
  await s.turn('Parcel checkpoint K5518');
  s.submit('read');
  const prompt = await c.collect(frame => frame.method === 'session/request_permission');
  const permission = prompt.at(-1);
  try {
    const [search, sessions] = await Promise.all([
      call(reader, 'session/search', { cwd: c.cwd, query: 'K5518', fields: ['prompt'] }),
      observer.list(),
      s.refuses('session/workspace', { action: 'clear' }, -32600),
    ]);
    assert.deepEqual(search.items.map(item => item.sessionId), [s.sessionId]);
    assert.deepEqual(sessions.map(item => item.sessionId), [s.sessionId]);
    await s.refuses('session/set_config_option', { type: 'id', configId: 'auto_compact', value: '70' }, -32600);
    await s.refuses('session/set_config_option', { type: 'boolean', configId: 'history_search', value: true }, -32600);
  } finally { c.grant(permission.id, 'allow-once'); }
  const frames = await c.collect(frame => frame.params?.update?.state === 'idle');
  assert.equal(frames.at(-1).params.update.stopReason, 'end_turn');
});

test('search is scoped to the ACP workspace, streams matches and requires opt-in for the agent', { timeout }, async t => {
  const f = features(t);
  const c = await f.connect();
  const [other] = await f.directories('other');
  const first = await c.open();
  const second = await c.open({ cwd: other });
  const query = 'June receipt';
  await first.turn(query + ' RED419');
  await second.turn(query + ' BLUE671');
  const s = await c.open();
  const found = await s.call('session/searchStream', { query, fields: ['prompt'], token: 't' });
  assert.deepEqual(found.result?.items.map(h => h.sessionId), [first.sessionId], JSON.stringify(found));
  assert.match(found.result.items[0].match.snippet, /RED419/);
  assert.deepEqual(found.frames.find(f => f.method === '_session/search_update')?.params, { token: 't', items: found.result.items });
  assert.doesNotMatch(JSON.stringify(found), /BLUE671/);
  assert.match((await s.turn('/search June receipt')).text, /RED419/);
  await s.refuses('session/search', { query, cwd: other });
  for (const invalid of [{ query: '' }, { query, fields: ['system'] }, { query, limit: 51 }]) {
    await s.refuses('session/search', invalid);
  }
  const prompt = tool('acp_search_sessions', { query });
  assert.match((await s.turn(prompt)).text, /refused/);
  await set(s, 'history_search', true);
  const reply = await s.turn(prompt);
  assert.match(reply.text, /RED419/);
  assert.doesNotMatch(reply.text, /BLUE671/);
  await set(s, 'history_search', false);
  assert.match((await s.turn(prompt)).text, /refused/);
  await call(first, 'session/close');
  await call(first, 'session/delete');
  assert.deepEqual((await call(c, 'session/search', { cwd: c.cwd, query: 'RED419', fields: ['prompt'] })).items, []);
});

test('remembered folders require explicit restoration, survive restart, and reject replacement', { timeout }, async t => {
  const f = features(t);
  const c = await f.connect();
  const [a, b] = await f.directories('one', 'two with spaces');
  const s = await c.open({ additionalDirectories: [a, b, a] });
  const saved = await call(s, 'session/workspace', { action: 'save' });
  assert.deepEqual(saved.saved, [a, b]);
  assert.equal(saved.native, installationInfo().version.startsWith('0.4.'));
  await c.shutdown();
  const d = await f.connect(c);
  const plain = await d.open();
  assert.deepEqual((await call(plain, 'session/workspace')).active, []);
  await d.refuses('session/new', { cwd: d.cwd, ...restore, additionalDirectories: [a] });
  const next = await d.open(restore);
  assert.deepEqual(JSON.parse((await next.turn('/workspace status')).text).active, [a, b]);
  await next.resume();
  assert.deepEqual((await call(next, 'session/workspace')).active, []);
  await next.resume(restore);
  assert.deepEqual((await call(next, 'session/workspace')).active, [a, b]);
  await rename(b, b + '-old');
  assert.equal((await call(plain, 'session/workspace')).restorable, false);
  await plain.refuses('session/workspace', { action: 'restore' }, -32600);
  await mkdir(b);
  await plain.refuses('session/workspace', { action: 'restore' }, -32600);
  assert.deepEqual((await call(plain, 'session/workspace')).active, []);
  assert.deepEqual(JSON.parse((await next.turn('/workspace clear')).text).active, []);
  await d.refuses('session/new', { cwd: d.cwd, ...restore }, -32600);
});

test('recover original tool text by sequence after compaction, duplicate call IDs and restart', { timeout }, async t => {
  const f = features(t);
  const c = await f.connect();
  const s = await c.open();
  const read = async text => {
    await writeFile(join(c.cwd, 'sample.txt'), text);
    const turn = await s.turn('read', { permission: 'allow-once' });
    return turn.updates.find(u => u.status === 'completed')?.rawOutput;
  };
  const original = await read(('before-'.repeat(12) + '\n').repeat(90) + 'CENTER721\n' + ('-after'.repeat(12) + '\n').repeat(90));
  assert.match(original, /CENTER721/);
  await read('SECOND215');
  const list = await call(s, 'session/tool_result');
  assert.deepEqual(list.items.map(i => i.name), ['read', 'read']);
  const seq = list.items[1].seq;
  assert.match((await s.turn('/compact')).text, /^Compacted/);
  await c.shutdown();
  const restarted = await f.connect(c);
  const resumed = restarted.session(s.sessionId);
  await resumed.resume();
  const offset = original.indexOf('CENTER721');
  const firstPage = await call(resumed, 'session/tool_result', { seq, limit: offset });
  assert.equal(firstPage.nextOffset, offset);
  const remainder = JSON.parse((await resumed.turn('/result ' + seq + ' ' + offset)).text);
  assert.equal(firstPage.text + remainder.text, original);
  assert.match((await resumed.turn(tool('acp_tool_result', { seq, offset }))).text, /CENTER721/);
  assert.match(JSON.parse((await resumed.turn('/result')).text).items[0].preview, /SECOND215/);
  for (const bad of [{ seq, offset: 999999 }, { seq: -1 }, { seq, before: seq }, { seq: 99999 }, { limit: 0 }]) {
    await resumed.refuses('session/tool_result', bad);
  }
  await (await restarted.open()).refuses('session/tool_result', { seq });
});

test('automatic compaction reports real history pressure and stays configurable after resume', { timeout }, async t => {
  const f = features(t);
  const c = await f.connect();
  const s = await c.open();
  await s.refuses('session/set_config_option', { type: 'id', configId: 'auto_compact', value: '0' });
  await set(s, 'auto_compact', '1');
  await s.turn('token '.repeat(15000));
  const turn = await s.turn('continue');
  const meta = turn.updates.at(-1)._meta?.['deepseek-harness-acp/compactions'];
  assert.equal(meta?.[0].outcome, 'compacted', JSON.stringify(turn.updates).slice(-800));
  assert.ok(meta[0].items > 0);
  assert.equal(turn.text, 'Answer continue');
  await c.shutdown();
  const d = await f.connect(c);
  const renewed = d.session(s.sessionId);
  const result = await call(renewed, 'session/resume', { cwd: d.cwd });
  assert.equal(result.configOptions.find(o => o.configId === 'auto_compact').currentValue, '1');
  await set(renewed, 'auto_compact', 'off');
  assert.equal((await renewed.turn('finish')).text, 'Answer finish');
});

test('a cold native index still finds a recent handoff once and never searches an excluded session', async () => {
  const updated = new Date().toISOString();
  const rows = ['mine', 'already-seen', 'just-saved', 'missing'].map(id => ({ id, started: true, updated }));
  const index = { searchable: () => rows };
  const opened = [];
  const services = {
    sessionSearch: {
      capabilities: () => ({ enabled: true }),
      async *stream({ includeSessionIds }) {
        assert.deepEqual(includeSessionIds, ['already-seen', 'just-saved', 'missing']);
        const match = { field: 'prompt', seq: 42, snippet: 'receipt one' };
        yield { type: 'matches', items: ['mine', 'elsewhere', 'already-seen', 'already-seen'].map(sessionId => ({ sessionId, match })) };
        yield { type: 'done', complete: false, hasMore: false };
      },
    },
    sessionData: { open(id, { mode }) {
      assert.equal(mode, 'read');
      opened.push(id);
      if (id === 'missing') return;
      const message = kind => ({ type: 'user/message', seq: 0, surfaceOp: 'append',
        data: { source: { kind }, content: [{ type: 'text', text: 'Receipt from ' + kind }] } });
      return { seq: 2, readEvents: () => [message('user'), message('system-prompt')] };
    } },
  };
  const batches = [];
  const found = await searchHistory({ get: key => services[key] }, index, process.cwd(), { query: 'receipt' },
    { exclude: 'mine', batch: items => batches.push(...items) });
  assert.deepEqual(opened, ['just-saved', 'missing']);
  assert.deepEqual(found.items, batches);
  assert.deepEqual(batches.map(hit => hit.sessionId), ['already-seen', 'just-saved']);
  assert.equal(batches[1].match.snippet, 'Receipt from user');
  assert.equal(found.complete, false);
});

test('long paths leave room for the first row, and pagination handles reused identifiers', async () => {
  const events = [];
  const prefix = '<path>' + 'nested/'.repeat(40) + 'file.txt</path>\n<content>\n';
  for (let i = 0; i < 12; i++) {
    const seq = events.length;
    events.push({ type: 'tool/call', seq, data: { callId: 'same', name: 'read' } },
      { type: 'tool/result', surfaceOp: 'append', seq: seq + 1, sourceEventSeqs: [seq],
        data: { message: { toolCallId: 'same', content: [{ type: 'text', text: prefix + 'HANDOFF-' + i }] } } });
  }
  const session = { seq: events.length, readEvents: (from, to) => events.slice(from, to) };
  const first = await savedResult(session, {});
  assert.equal(first.items.length, 10);
  assert.match(first.items[0].preview, /HANDOFF-11/);
  const rest = await savedResult(session, { before: first.nextBefore });
  assert.deepEqual(rest.items.map(item => item.seq), [3, 1]);
  assert.equal((await savedResult(session, { seq: 1 })).text, prefix + 'HANDOFF-0');
  events[0].data.name = 'acp_search_sessions';
  assert.deepEqual(await savedResult(session, { seq: 1 }), { invalid: true });
});

test('teammate replay ignores a stale run, closes interrupted tools and bounds the saved summary', () => {
  const events = [];
  const tree = new Teammates('lead', event => events.push(event));
  const run = { id: 'child', parent: 'lead', name: 'reader', cwd: process.cwd(), runId: 'current' };
  tree.event(run);
  tree.event({ ...run, runId: 'old', step: 99 });
  tree.event({ ...run, step: 2 });
  tree.event({ ...run, tool: { toolCallId: 'x', name: 'read', status: 'in_progress' } });
  assert.equal(tree.snapshot(false).current.filter(f => f.update.toolCallId === 'x').length, 1);
  tree.finish(true);
  assert.ok(events.some(e => e.update.toolCallId === 'x' && e.update.status === 'cancelled'));
  assert.ok(!events.some(e => e.update.title?.includes('99')));
  const tools = Array.from({ length: 40 }, (_, i) => ({ name: 'read', toolCallId: 'id' + i,
    status: 'completed', rawInput: 'private', rawOutput: 'private' }));
  const data = association({ ...run, step: 40, stop: 'completed', tools });
  assert.equal(data.tools.length, 32);
  assert.doesNotMatch(JSON.stringify(data), /private/);
  tree.restore([{ type: 'acp/teammate', data }]);
  assert.equal(tree.snapshot(true).history.filter(x => x.update.toolCallId).length, 32);
});

test('an ambiguous native workspace blocks restore and still permits local revocation', async () => {
  let cleared = false;
  const registry = { environments: {}, findByMainDirectory: () => [{}, {}] };
  const index = { approvedRoots: () => ({}), saveRoots: (_cwd, roots) => { cleared = roots === null; } };
  const apply = action => workspaceFolders({ get: () => registry }, index, { cwd: process.cwd(), action });
  assert.deepEqual(await apply('restore'), { conflict: true });
  assert.equal(cleared, false);
  assert.equal((await apply('clear')).synchronized, false);
  assert.equal(cleared, true);
});
