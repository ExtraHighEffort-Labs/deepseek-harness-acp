import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { v2 } from '../fixtures/v2-client.js';
import { fileDiff } from '../src/v2/presentation.js';
import { Transcript } from '../src/v2/transcript.js';

test('real edit and multi-file patch use the approved before/after values and native absolute paths',
  { timeout: 45_000 }, async t => {
    const c = await v2(t);
    const options = { permission: 'allow-once' };
    await c.turn(2, 'read', options);
    const edited = await c.turn(3, 'edit', options);
    const initial = edited.messages.find(u => u.content?.type === 'diff').content;
    const source = join(c.cwd, 'sample.txt');
    const destination = join(c.cwd, 'moved.txt');
    assert.deepEqual(initial.changes, [{ path: source, operation: 'modify', fileType: 'text' }]);
    assert.ok(initial.patch.text.includes('--- ' + JSON.stringify(source) + '\n+++ ' + JSON.stringify(source) + '\n'));
    assert.match(initial.patch.text, /-orchard-617 🥝\n\+orchard-922 🥝/);
    const moved = await c.turn(4, 'patch', options);
    const diff = moved.messages.find(u => u.content?.type === 'diff').content;
    assert.deepEqual(diff.changes, [{ path: destination, oldPath: source, operation: 'move', fileType: 'text' },
      { path: join(c.cwd, 'extra.txt'), operation: 'add', fileType: 'text' }]);
    assert.ok(diff.patch.text.includes('rename from ' + JSON.stringify(source) +
      '\nrename to ' + JSON.stringify(destination) + '\n'));
    assert.equal(diff.patch.text.match(/^diff --git /gm).length, 2);
    assert.equal(await readFile(destination, 'utf8'), 'orchard-723 🥝\n');
    await assert.rejects(readFile(source), { code: 'ENOENT' });
  });

test('diff metadata covers deletes, repeated paths, empty files and oversized changes', () => {
  const path = join(process.cwd(), 'file name.md');
  const deleted = fileDiff({ path, before: 'old\n', after: null });
  assert.equal(deleted.changes[0].operation, 'delete');
  assert.match(deleted.patch.text, /\+\+\+ \/dev\/null\n/);
  assert.match(deleted.patch.text, /-old\n/);
  const combined = fileDiff({ operations: [
    { changes: [{ path, before: 'first\n', after: 'intermediate\n' }] },
    { changes: [{ path, before: 'intermediate\n', after: 'last\n' }] },
  ] });
  assert.equal(combined.changes.length, 1);
  assert.match(combined.patch.text, /-first\n\+last\n/);
  assert.doesNotMatch(combined.patch.text, /intermediate/);
  assert.equal(fileDiff({ path, before: 'same', after: 'same' }), undefined);
  assert.equal(fileDiff({ path, before: null, after: '' }).changes[0].operation, 'add');
  const limited = fileDiff({ path, before: null, after: 'x'.repeat(600_000) });
  assert.equal(limited.patch, undefined);
  assert.equal(limited.changes[0].path, path);
});

test('v2 tool snapshots keep parallel calls separate and preserve explicit empty content', () => {
  const emitted = [];
  const transcript = new Transcript(process.cwd(), u => emitted.push(u));
  const event = (type, seq, data) => transcript.event({ type, seq, data });
  event('step/start', 2, {});
  for (const [i, callId] of ['one', 'two'].entries()) {
    event('tool/call', i + 3, { callId, name: 'read', arguments: '{}' });
    transcript.dispatch(callId);
  }
  const pending = transcript.snapshot();
  event('tool/result', 5, { message: { toolCallId: 'two', isError: false, content: [] } });
  event('tool/result', 6, { message: { toolCallId: 'one', isError: true, content: [{ type: 'text', text: 'failed one' }] } });
  const [one, two] = transcript.snapshot();
  assert.equal(one.toolCallId, 'one:3');
  assert.equal(one.status, 'failed');
  assert.equal(one.content[0].content.text, 'failed one');
  assert.equal(two.toolCallId, 'two:4');
  assert.equal(two.status, 'completed');
  assert.deepEqual(two.content, []);
  assert.deepEqual(pending.map(u => u.status), ['in_progress', 'in_progress']);
  assert.deepEqual(emitted.filter(u => u.sessionUpdate === 'tool_call_content_chunk').map(u => u.toolCallId), ['one:3']);
});

test('a tool call without an argument object cannot end the adapter or block its session',
  { timeout: 60_000 }, async t => {
    const c = await v2(t);
    const failed = turn => turn.messages.filter(u => u.status === 'failed').length;
    const names = ['exit_plan_mode', process.platform === 'win32' ? 'pwsh' : 'bash', 'todo_write'];
    for (const [i, name] of names.entries()) {
      assert.equal(failed(await c.turn(2 + i, 'call ' + JSON.stringify([name, null]))), 1, name);
    }
    assert.equal((await c.turn(10, 'still here')).text, 'Answer still here');
    await c.shutdown();

    const reopened = await v2(t, [], c);
    try {
      const { updates } = await reopened.resume(11, { replayFrom: { type: 'start' } });
      assert.deepEqual(updates.filter(u => u.name).map(u => [u.name, u.status]), names.map(name => [name, 'failed']));
      assert.equal((await reopened.turn(12, 'back')).text, 'Answer back');
    } finally { await reopened.shutdown(); }
  });

test('replay skips an event it cannot show and keeps the rest', () => {
  const transcript = new Transcript(process.cwd(), () => {});
  const message = (seq, text) => ({ type: 'assistant/message', seq, data: { message: { content: [{ type: 'text', text }] } } });
  transcript.restore([
    { type: 'step/start', seq: 1, data: {} }, message(2, 'before'),
    { type: 'todo/write', seq: 3, data: null },
    { type: 'step/start', seq: 4, data: {} }, message(5, 'after'),
  ], new Map());
  assert.deepEqual(transcript.snapshot().map(row => row.content[0].text), ['before', 'after']);
});
