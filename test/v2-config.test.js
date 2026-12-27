import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { httpServer } from '../fixtures/mcp.js';
import { v2 } from '../fixtures/v2-client.js';
import { mcpEntries } from '../src/v2/config.js';

const stdio = { name: 'local', type: 'stdio', command: process.execPath,
  args: [fileURLToPath(new URL('../fixtures/mcp.js', import.meta.url))],
  env: [{ name: 'FIXTURE_MARKER', value: 'stdio-synthetic-value' }] };
const timeout = 60_000;

test('v2 validates session scope, MCP transports, config tags, prompts and replay cursors', { timeout }, async t => {
  const c = await v2(t);
  const { cwd, sessionId } = c;
  let id = 1;
  async function rejects(method, params, code = -32602) {
    c.send({ method, id: ++id, params });
    const reply = await c.next();
    assert.equal(reply.id, id);
    assert.equal(reply.error?.code, code, method + ' ' + JSON.stringify(reply));
  }
  const text = [{ type: 'text', text: 'no' }];
  const template = '$' + '{credential:TEST}';
  const http = { name: 'example', type: 'http', url: 'https://example.invalid/' };
  for (const params of [
    { cwd: '.' }, { cwd, additionalDirectories: ['relative'] }, { cwd, additionalDirectories: [join(cwd, 'missing')] },
    { cwd, additionalDirectories: [dirname(cwd), join(cwd, 'sample.txt')] },
    { cwd, systemPrompt: { mode: 'replace', content: text } }, { cwd, systemPrompt: { mode: 'append', content: [] } },
    { cwd, systemPrompt: { mode: 'append', content: [...text, { type: 'image', mimeType: 'image/png', data: 'YQ==' }] } },
    { cwd, mcpServers: [stdio, stdio] }, { cwd, mcpServers: [{ ...stdio, command: 'node' }] },
    { cwd, mcpServers: [{ name: 'example', type: 'sse', url: 'https://example.invalid/' }] },
    { cwd, mcpServers: [{ name: 'example', type: 'http', url: 'file:///example' }] },
    // Harness would put a saved credential in place of these, wherever they are.
    { cwd, mcpServers: [{ ...stdio, env: [{ name: 'VAR', value: template }] }] },
    { cwd, mcpServers: [{ ...stdio, args: [...stdio.args, '--key=' + template] }] },
    { cwd, mcpServers: [{ ...stdio, command: join(cwd, template) }] },
    { cwd, mcpServers: [{ ...http, headers: [{ name: 'X-Key', value: template }] }] },
    { cwd, mcpServers: [{ ...http, url: http.url + '?key=' + template }] },
    { cwd, mcpServers: [{ ...http, url: http.url + '#' + template }] },
    // The URL parser drops the tab, which would complete the template.
    { cwd, mcpServers: [{ ...http, url: http.url + '?key=' + template.replace(':', '\t:') }] },
    { cwd, mcpServers: [{ ...stdio, env: [...stdio.env, ...stdio.env] }] },
  ]) await rejects('session/new', params);
  // Windows doesn't allow such a folder, so no session can be in one there.
  assert.throws(() => mcpEntries([stdio], join(cwd, template)), { code: -32602 });
  assert.equal(mcpEntries([stdio], cwd).length, 1);
  for (const prompt of [[], [{ type: 'text', text: ' ' }], [{ type: 'image', mimeType: 'image/png', data: 'YQ==' }],
    // Neither a picture nor UTF-8 text, so it cannot be embedded.
    [{ type: 'resource', resource: { uri: 'file:///unopened', blob: 'AAE=' } }],
    [{ type: 'resource', resource: { uri: 'file:///unopened', mimeType: 'image/png', text: 'test' } }]]) {
    await rejects('session/prompt', { sessionId, prompt });
  }
  for (const idempotencyKey of ['', 'a'.repeat(256), 3, false]) {
    await rejects('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Check' }], idempotencyKey });
  }
  for (const option of [{ type: 'boolean', configId: 'mode', value: true }, { type: 'id', configId: 'mode', value: 'auto' },
    { type: 'id', configId: 'thought_level', value: 'invalid' }, { type: 'id', configId: 'model', value: 'missing' }]) {
    await rejects('session/set_config_option', { sessionId, ...option });
  }
  await rejects('session/resume', { sessionId, cwd, replayFrom: { type: 'unknown' } });
  await rejects('session/resume', { sessionId, cwd: dirname(cwd) });
  await rejects('session/resume', { sessionId: 'missing', cwd }, -32002);
  await rejects('session/list', { cursor: 'invalid' });
  await rejects('session/list', { cwd: '.' });
  if (process.platform === 'win32') {
    // A rooted path without a drive resolves differently across launchers.
    const rooted = cwd.slice(2);
    await rejects('session/new', { cwd: rooted });
    await rejects('session/resume', { cwd: rooted, sessionId });
    await rejects('session/list', { cwd: rooted });
    await rejects('session/new', { cwd, mcpServers: [{ ...stdio, command: process.execPath.slice(2) }] });
  }
  await rejects('tool_call/cancel', { sessionId, toolCallId: 'unknown' });
  await rejects('tool_call/cancel', { sessionId: 'missing', toolCallId: 'unknown' }, -32002);
  await rejects('session/fork', { sessionId, cwd }, -32600);
  await rejects('session/archive', { sessionId }, -32601);
  await rejects('session/set_mode', { sessionId, modeId: 'plan' }, -32601);
  await rejects('terminal/create', { sessionId }, -32601);
  c.send({ id: ++id, method: 'session/list', params: { cwd: dirname(cwd) } });
  assert.deepEqual((await c.next()).result, { sessions: [] });
});

test('a client MCP server gets a name that Harness accepts, and the same one each time', () => {
  const names = (...list) => mcpEntries(list.map(name => ({ ...stdio, name })), process.cwd()).map(({ name }) => name);
  assert.deepEqual(names('local', 't3_code-1', 'n'.repeat(32)), ['local', 't3_code-1', 'n'.repeat(32)]);
  assert.deepEqual(names('my server', ' (docs) v1.2 '), ['my-server', 'docs-v1-2']);
  const hashed = [...names('my server', 'my.server', 'my-server'), ...names('n'.repeat(33)), ...names('文档'), ...names('--')];
  assert.equal(hashed[2], 'my-server');
  assert.equal(hashed[5], '--');
  for (const [i, pattern] of [/^my-server-[a-f\d]{8}$/, /^my-server-[a-f\d]{8}$/, , /^n{23}-[a-f\d]{8}$/, /^server-[a-f\d]{8}$/].entries()) {
    if (pattern) assert.match(hashed[i], pattern);
  }
  assert.equal(new Set(hashed).size, 6);
  // The order of the client's list doesn't matter.
  assert.deepEqual(names('my-server', 'my.server', 'my server'), [hashed[2], hashed[1], hashed[0]]);
});

test('v2 selects real model and effort options, presents native plan review and tracks mode changes', { timeout }, async t => {
  const c = await v2(t);
  assert.deepEqual(c.options.map(o => [o.configId, o.currentValue]),
    [['model', 'deepseek-flash'], ['mode', 'default'], ['thought_level', 'high'], ['permissions', 'default'],
      ['auto_compact', 'off'], ['teamwork', false], ['history_search', false]]);
  await c.configure(2, 'model', 'deepseek-v4-pro');
  await c.configure(3, 'thought_level', 'max');
  assert.equal((await c.turn(4, 'config')).text, 'Answer deepseek-v4-pro/max');
  await c.configure(5, 'model', 'deepseek-flash');
  await c.configure(6, 'thought_level', 'off');
  assert.equal((await c.turn(7, 'config')).text, 'Answer deepseek-flash/off');
  const planning = await c.configure(8, 'mode', 'plan');
  const denied = await c.turn(9, 'review', { permission: ({ subject, options, title, description }) => {
    assert.equal(subject.toolCall.name, 'exit_plan_mode');
    assert.equal(title, 'Approve this plan and leave plan mode?');
    assert.equal(subject.toolCall.title, title);
    assert.match(description, /Sample plan/);
    assert.deepEqual(options.map(o => o.kind), ['allow_once', 'reject_once']);
    return 'keep-planning';
  } });
  assert.equal(denied.messages.find(u => u.sessionUpdate === 'plan_update').plan.type, 'markdown');
  assert.equal(denied.messages.find(u => u.status === 'failed').toolCallId, denied.messages.find(u => u.status === 'pending').toolCallId);
  assert.deepEqual((await c.resume(10)).configOptions, planning);
  const accepted = await c.turn(11, 'review', { permission: 'approve-plan' });
  const settings = accepted.messages.find(u => u.sessionUpdate === 'config_option_update');
  assert.equal(settings.configOptions.find(o => o.configId === 'mode').currentValue, 'default');
  assert.match(accepted.text, /Plan approved/);
  const todos = await c.turn(12, 'todos');
  assert.deepEqual(todos.messages.find(u => u.sessionUpdate === 'plan_update').plan, {
    type: 'items', planId: 'todos', entries: [{ content: 'Check fixture', status: 'in_progress', priority: 'medium' }],
  });
});

test('v2 uses real Harness stdio and HTTP MCP registrations and removes omitted servers on resume', { timeout }, async t => {
  const server = await httpServer(t);
  const c = await v2(t, [{ ...stdio, name: 'my server' }]);
  const std = await c.turn(2, 'mcp');
  assert.equal(std.text, 'Answer stdio-ack-739');
  assert.equal(std.messages.find(u => u.name)?.name, 'mcp__my-server__echo_fixture');
  assert.equal(std.messages.some(u => u.sessionUpdate === 'notice'), false);
  assert.equal(std.messages.find(u => u.status === 'completed').rawOutput, 'stdio-ack-739');
  const replaced = await c.resume(3, { mcpServers: [server] });
  const http = await c.turn(4, 'mcp');
  assert.equal(http.text, 'Answer http-ack-321');
  assert.equal(http.messages.find(u => u.name)?.name, 'mcp__loopback__echo_fixture');
  // Under the same name, the new server's tools must be there for the next prompt.
  for (const [i, env] of [[], stdio.env, [], stdio.env].entries()) {
    await c.resume(10 + i, { mcpServers: [{ ...stdio, name: 'loopback', env }] });
    assert.equal((await c.turn(20 + i, 'mcp')).text, 'Answer ' + (env.length ? 'stdio-ack-739' : 'wrong-env-or-cwd'));
  }
  const removed = await c.resume(5);
  const gone = await c.turn(6, 'mcp');
  assert.equal(gone.messages.find(u => u.name)?.name, 'missing_echo_fixture');
  assert.ok(gone.messages.some(u => u.status === 'failed'));
  const history = await c.resume(7, { replayFrom: { type: 'start' } });
  assert.doesNotMatch(JSON.stringify([std, replaced, http, removed, gone, history]), /synthetic-value/);
  await c.shutdown();
  const store = join(c.home, 'deepseek-harness-acp');
  for (const file of await readdir(store)) {
    assert.equal((await readFile(join(store, file))).includes('synthetic-value'), false);
  }
});

test('a server keeps its tools when a similar name is added, removed and restored across a restart',
  { timeout }, async t => {
    const original = { ...stdio, name: 'my server' };
    const added = { ...await httpServer(t), name: 'my-server' };
    const c = await v2(t, [original]);
    const first = await c.turn(2, 'mcp');
    const tool = first.messages.find(u => u.name).name;
    const invoke = name => 'call ' + JSON.stringify([name, {}]);
    const restored = await c.resume(3, { mcpServers: [added, original] });
    assert.ok(!restored.updates.some(u => u.sessionUpdate === 'notice'));
    assert.equal((await c.turn(4, invoke(tool))).text, 'Answer stdio-ack-739');
    await c.resume(5, { mcpServers: [added] });
    const other = await c.turn(6, 'mcp');
    const otherTool = other.messages.find(u => u.name).name;
    assert.notEqual(otherTool, tool);
    assert.equal(other.text, 'Answer http-ack-321');
    await c.resume(7);
    await c.shutdown();

    const d = await v2(t, [], c);
    await d.resume(8, { mcpServers: [original, added] });
    assert.equal((await d.turn(9, invoke(tool))).text, 'Answer stdio-ack-739');
    assert.equal((await d.turn(10, invoke(otherTool))).text, 'Answer http-ack-321');
    await d.shutdown();
    const index = await readFile(join(c.home, 'deepseek-harness-acp', 'index.sqlite'));
    for (const name of [original.name, added.name, added.url, 'synthetic-value']) assert.equal(index.includes(name), false);
  });

test('v2 listing paginates and rejects cursors reused for another directory', { timeout }, async t => {
  const c = await v2(t);
  const ids = new Set([c.sessionId]);
  for (let i = 0; i < 52; ++i) {
    c.send({ id: i + 2, method: 'session/new', params: { cwd: c.cwd } });
    ids.add((await c.next()).result.sessionId);
  }
  const list = async (id, params) => {
    c.send({ id, method: 'session/list', params });
    return c.next();
  };
  const first = (await list(60, { cwd: c.cwd })).result;
  assert.equal(first.sessions.length, 50);
  assert.ok(first.nextCursor);
  assert.equal((await list(61, { cursor: first.nextCursor })).error.code, -32602);
  const second = (await list(62, { cwd: c.cwd, cursor: first.nextCursor })).result;
  assert.equal(second.nextCursor, undefined);
  const rows = [...first.sessions, ...second.sessions];
  assert.deepEqual(new Set(rows.map(row => row.sessionId)), ids);
  assert.ok(rows.every((row, i) => !i || row.updatedAt <= rows[i - 1].updatedAt));
});
