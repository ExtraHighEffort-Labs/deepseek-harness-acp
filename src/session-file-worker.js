// Private CLI worker. Archives describe dialogue, never executable native
// logs, credentials, grants, team jobs, commands or system instructions.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { open, unlink } from 'node:fs/promises';
import { fromHarness } from './installation.js';
import { sdkPatchFiles } from './profile.js';
import { normalizeTitle } from './v2/admin/title.js';
import { defaults } from './v2/config.js';
import { contentLayout, materializeContent, prepareContent, restoreContent } from './v2/content.js';
import { applyLinks, outcome, linkDetails, linkRecord, savedLinks } from './v2/history.js';
import { limits, replayPrompts } from './v2/images.js';
import { pageRequest, readPage } from './v2/pages.js';
import { SessionIndex } from './v2/store.js';
import { searchHistory } from './v2/recall.js';
import { workspaceFolders } from './v2/workspace.js';

const format = 'deepseek-harness-acp/conversation-1';
const maxBytes = 128 * 1024 * 1024;
const manifest = process.argv[2];
const invalid = () => { throw new Error('Invalid conversation'); };

async function save(file, value) {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > maxBytes) invalid();
  const stream = await open(file, 'wx', 0o600);
  try {
    await stream.writeFile(json);
    await stream.sync();
  } catch (error) {
    await stream.close();
    await unlink(file);
    throw error;
  } finally { await stream.close(); }
}

async function load(file) {
  const stream = await open(file, 'r');
  try {
    const stat = await stream.stat();
    if (!stat.isFile() || stat.size > maxBytes) invalid();
    const archive = JSON.parse(await stream.readFile('utf8'));
    if (archive?.format !== format || !Array.isArray(archive.turns) ||
        archive.title != null && typeof archive.title !== 'string') invalid();
    return archive;
  } finally { await stream.close(); }
}

async function exportTurns(ctx, index, records, { sessionId, file, page, branch, messageId }) {
  const { started, title } = index.archiveInfo(sessionId);
  const pages = [];
  const data = started && await ctx.get('sessionData').open(sessionId, { mode: 'read' });
  if (!data && page?.before) invalid();
  let options = page ?? { limit: 20 };
  let bytes = 0;
  while (data) {
    const part = await readPage(data, sessionId, options);
    if (part.invalid) invalid();
    const { log } = part;
    const turns = [];
    const prompts = await replayPrompts(log, ctx.get('attachments'),
      page ? {} : { budget: { message: limits.bytes, history: maxBytes - bytes } });
    const links = index.links(sessionId, undefined, log.filter(e => prompts.has(e.seq)).map(e => e.data.id));
    const metadata = savedLinks(log, records.pluginRecordOf);
    let turn;
    for (const event of log) {
      if (event.surfaceOp && event.surfaceOp !== 'append') continue;
      if (event.type === 'turn/start') turn = undefined;
      if (prompts.has(event.seq)) {
        const id = event.data.id;
        const blocks = prompts.get(event.seq);
        if (!page && event.data.content.some((block, i) => block.type === 'image' && blocks[i]?.type !== 'image')) {
          throw Object.assign(new Error(), { code: 'IMAGE_UNAVAILABLE' });
        }
        const content = restoreContent(blocks, links.get(id));
        turn = { ...(branch && { id }), prompt: applyLinks(content, metadata.get(id)), answer: '' };
        turns.push(turn);
      } else if (turn && event.type === 'assistant/message') {
        const text = event.data.message.content.filter(block => block.type === 'text').map(b => b.text).join('');
        if (text) turn.answer += (turn.answer ? '\n' : '') + text;
      } else if (turn && event.type === 'turn/end') {
        turn.stopReason = outcome(event.data.reason);
        turn = undefined;
      }
    }
    if (page) return { sessionId, title, turns, ...part.page };
    bytes += Buffer.byteLength(JSON.stringify(turns));
    if (bytes > maxBytes) invalid();
    pages.push(turns);
    if (!part.page.nextCursor) break;
    options = pageRequest(sessionId, { cursor: part.page.nextCursor });
  }
  if (page) return { sessionId, title, turns: [], count: 0 };
  const turns = pages.reverse().flat();
  if (branch) {
    const end = messageId == null ? turns.length - 1 : turns.findIndex(t => t.id === messageId);
    if (end < 0 || !turns[end].stopReason) return { invalid: true };
    return { title, turns: turns.slice(0, end + 1) };
  }
  await save(file, { format, title, turns });
  return { sessionId, file, count: turns.length };
}

function validateBlock(block) {
  switch (block?.type) {
    case 'text': if (typeof block.text === 'string') return; break;
    case 'image': if (typeof block.data === 'string' && typeof block.mimeType === 'string') return; break;
    case 'resource_link': if (typeof block.name === 'string' && typeof block.uri === 'string') return; break;
    case 'resource': if (typeof block.resource?.uri === 'string') return; break;
  }
  invalid();
}

// Rebuild an inert, validated seed just as Harness does for imported chats.
// Fresh IDs prevent collisions, including when the same file is imported twice.
async function importTurns(ctx, index, records, { file, cwd, dialogue }) {
  const { SESSION_FORMAT_VERSION } = await fromHarness(manifest, 'dsh-session');
  const archive = dialogue ?? await load(file);
  const title = archive.title ? normalizeTitle(manifest, archive.title) : null;
  const events = [], layouts = [];
  const add = (type, data, fields) => events.push({ seq: events.length, time: Date.now(), type, data, ...fields });
  const append = { surfaceOp: 'append' };
  for (const [i, entry] of archive.turns.entries()) {
    if (typeof entry?.answer !== 'string' || !Array.isArray(entry.prompt) ||
        (entry.stopReason != null && !['end_turn', 'max_tokens', 'refusal', 'error', 'cancelled'].includes(entry.stopReason)) ||
        Buffer.byteLength(JSON.stringify(entry.prompt)) > 32 * 1024 * 1024 - 65536 ||
        Buffer.byteLength(JSON.stringify(entry.answer)) > 32 * 1024 * 1024 - 65536) invalid();
    entry.prompt.forEach(validateBlock);
    const prepared = prepareContent(entry.prompt, defaults);
    const blocks = await materializeContent(prepared, { cwd, config: defaults });
    const content = [];
    for (const block of blocks) {
      if (block.type === 'text') content.push(block);
      else {
        const attachment = await ctx.get('attachments').saveImage({
          data: Buffer.from(block.data, 'base64'), mediaType: block.mimeType, name: block.name,
        });
        content.push({ type: 'image', attachment });
      }
    }
    const turn = i + 1, step = 1;
    add('turn/start', { turn });
    add('step/start', { turn, step });
    if (turn === 1) add('system/message', { turn, step, message: {
      id: randomUUID(), role: 'system', content: [], source: { kind: 'system-prompt' },
    } }, append);
    const id = randomUUID();
    add('user/message', { id, role: 'user', content, source: { kind: 'user' } }, append);
    layouts.push([id, contentLayout(prepared)]);
    const fields = linkDetails(entry.prompt);
    if (fields.length) add(linkRecord, { messageId: id, fields }, { ignorable: true });
    if (entry.answer) add('assistant/message', { turn, step, stream: [], message: {
      id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: entry.answer }],
      source: { kind: 'model', provider: 'acp-import', model: 'acp-import' },
    } }, append);
    add('step/end', { turn, step });
    const reason = entry.stopReason === 'cancelled' ? { kind: 'aborted', reason: { kind: 'user' } }
      : entry.stopReason === 'max_tokens' ? { kind: 'max-tokens' }
      : entry.stopReason === 'refusal' ? { kind: 'blocked' }
      : entry.stopReason === 'error' || !entry.answer && !entry.stopReason
        ? { kind: 'error', error: { code: 'IMPORT_INCOMPLETE', message: 'Imported incomplete turn' } }
        : { kind: 'completed' };
    add('turn/end', { turn, reason });
  }
  const sessionId = randomUUID();
  if (events.length) {
    const header = { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: events[0].time, cwd, isSeeded: false };
    records.validateSessionLog(header, events);
    const data = await ctx.get('sessionData').create(header, { seed: events });
    const handle = await ctx.get('agents').createFromData(data, { mode: 'create' });
    await handle.dispose();
  }
  index.addImport({ sessionId, cwd, title, config: defaults, layouts });
  return { sessionId, count: layouts.length };
}

async function run(request) {
  const [boot, app, records] = await Promise.all(
    ['dsh/profile-boot', 'dsh-app-boot', 'dsh-session-store'].map(name => fromHarness(manifest, name)));
  const { ctx, shutdown } = await boot.runProfile({ profile: 'sdk', args: [],
    patchFiles: sdkPatchFiles(app.getDshRuntimeVersion()), environment: app.loadLayeredEnv('dsh') });
  process.once('disconnect', () => shutdown.interrupt(0));
  const index = new SessionIndex(manifest, { readOnly: !request.cwd && !request.workspace });
  try {
    if (request.workspace) return await workspaceFolders(ctx, index, request.workspace);
    if (request.search) {
      const { cwd, options, stream } = request.search;
      return await searchHistory(ctx, index, cwd, options, {
        batch: stream ? items => process.send({ batch: items }) : undefined,
      });
    }
    if (request.branch) {
      const dialogue = await exportTurns(ctx, index, records, request);
      if (dialogue.invalid) return dialogue;
      return await importTurns(ctx, index, records, { cwd: request.cwd, dialogue });
    }
    const operation = request.cwd ? importTurns : exportTurns;
    return await operation(ctx, index, records, request);
  } finally { index.close(); }
}

const [request] = await once(process, 'message');
function reply(value) {
  process.send(value, () => process.disconnect());
}
try { reply({ result: await run(request) }); }
catch (error) {
  const failure = request.search ? 'Could not search the saved conversations.'
    : request.workspace ? 'Could not verify the saved folders. Check the directories and Harness workspace.'
    : error.code === 'EEXIST' ? 'Choose a new output file.'
    : error.code === 'IMAGE_UNAVAILABLE' ? 'Cannot export a missing, damaged or oversized image.'
    : 'Could not transfer the session. Check the ID, archive, workspace, and local storage.';
  reply({ failure });
}
