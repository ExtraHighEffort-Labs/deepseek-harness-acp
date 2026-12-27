import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { RequestError } from '@agentclientprotocol/sdk';
import { Owners } from './owner.js';
import { readLayout, readRoots, readSettings } from './index-health.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const pageSize = 50;

// Retry only a synchronous SQLite operation after its transaction rolled back.
// Yield between attempts so another session can respond or cancel this request.
// Never retry the surrounding model, tool, approval or worker operation.
const waits = [2, 4, 8, 16, 32, 64];
let retries = 0;
export const databaseRetries = () => retries;
export async function retryIndex(operation, signal) {
  for (let n = 0; ; n++) {
    if (signal?.aborted) throw RequestError.requestCancelled();
    try { return operation(); }
    catch (error) {
      const code = error?.cause?.errcode ?? error?.errcode;
      if ((code & 255) !== 5 || n === waits.length) throw error; // SQLITE_BUSY, including extended codes.
      retries++;
      try { await delay(waits[n], undefined, { signal }); }
      catch (error) {
        if (signal?.aborted) throw RequestError.requestCancelled();
        throw error;
      }
    }
  }
}

// Adapter 0.2.0 fills the first two tables by column position, and an old
// process can still be running next to this one. Never alter those tables.
// Newer fields live in "details". "deleted" keeps only the ID, so that a late
// save from any version cannot bring a deleted session back.
const schema = 'CREATE TABLE IF NOT EXISTS sessions (' +
  'id TEXT PRIMARY KEY, cwd TEXT NOT NULL, updated TEXT NOT NULL, settings TEXT NOT NULL,' +
  'started INTEGER NOT NULL, owner INTEGER);' +
  'CREATE TABLE IF NOT EXISTS submissions (' +
  'session TEXT NOT NULL, token TEXT, message TEXT NOT NULL, links TEXT,' +
  'PRIMARY KEY (session,message), UNIQUE (session,token));' +
  'CREATE INDEX IF NOT EXISTS sessions_recent ON sessions(updated DESC,id DESC);' +
  'CREATE INDEX IF NOT EXISTS sessions_workspace ON sessions(cwd,updated DESC,id DESC);' +
  'CREATE TABLE IF NOT EXISTS reservations (' +
  'session TEXT REFERENCES sessions(id) ON DELETE CASCADE, token TEXT NOT NULL, message TEXT, links TEXT,' +
  'PRIMARY KEY (session,token));' +
  'CREATE TRIGGER IF NOT EXISTS submission_committed AFTER INSERT ON submissions WHEN NEW.token IS NOT NULL ' +
  'BEGIN DELETE FROM reservations WHERE session=NEW.session AND token=NEW.token; END;' +
  'CREATE TABLE IF NOT EXISTS mcp_names (' +
  'session TEXT REFERENCES sessions(id) ON DELETE CASCADE, original TEXT NOT NULL, alias TEXT NOT NULL,' +
  'PRIMARY KEY (session,original), UNIQUE (session,alias));' +
  'CREATE TABLE IF NOT EXISTS details (' +
  'session TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,' +
  'title TEXT, titled INTEGER, directories TEXT);' +
  'CREATE TABLE IF NOT EXISTS deleted (id TEXT PRIMARY KEY);' +
  'CREATE TABLE IF NOT EXISTS approved_workspaces (cwd TEXT PRIMARY KEY, snapshot TEXT NOT NULL);' +
  'CREATE TRIGGER IF NOT EXISTS deleted_session BEFORE INSERT ON sessions ' +
  'WHEN NEW.id IN (SELECT id FROM deleted) ' +
  "BEGIN SELECT RAISE(ABORT,'Session was deleted'); END;" +
  'CREATE TRIGGER IF NOT EXISTS deleted_submission BEFORE INSERT ON submissions ' +
  'WHEN NEW.session IN (SELECT id FROM deleted) ' +
  "BEGIN SELECT RAISE(ABORT,'Session was deleted'); END;";

// Most recent activity first. The ID breaks ties, so a cursor can name a
// position in this order even after the session it came from was deleted.
// SQLite's binary order for ISO timestamps and ASCII session IDs.
const descending = (a, b) => a === b ? 0 : a > b ? -1 : 1;
const newest = (a, b) => descending(a.updatedAt, b.updatedAt) || descending(a.sessionId, b.sessionId);

function cursorAfter(cwd, { updatedAt, sessionId }) {
  return Buffer.from(JSON.stringify([cwd ?? null, updatedAt, sessionId])).toString('base64url');
}

function position(cwd, cursor) {
  try {
    const [scope, updatedAt, sessionId] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (scope === (cwd ?? null) && [updatedAt, sessionId].every(v => typeof v === 'string')) return { updatedAt, sessionId };
  } catch { /* Report one stable error below. */ }
  throw RequestError.invalidParams(undefined, 'Invalid session cursor.');
}

const roots = row => readRoots(row.directories) ?? [];

// Leave out a title or additional directories that a session does not have.
const listing = ({ title, additionalDirectories, ...session }) => ({ ...session, ...(title && { title }),
  ...(additionalDirectories?.length && { additionalDirectories }) });

// A live process keeps its sessions. One that crashed without releasing them does not.
function assertFree(owners, { id, owner }) {
  if (owner && owners.running(id, owner)) {
    throw RequestError.invalidRequest(undefined, 'Session is already open in another connection.');
  }
}

// Only rows created by this adapter can be resumed. Native Harness keeps
// the actual conversation and approval history. No prompt, tool output,
// transport configuration or cleartext idempotency key belongs here. A title is
// stored only if a user chose it, because Harness derives its own from prompts.
export class SessionIndex {
  #db;
  #owners;
  #releases = new Map();
  constructor(manifest, { nonBlocking = false, readOnly = false } = {}) {
    const { resolveDshHome } = createRequire(manifest)('@deepseek-ai/dsh-home-paths');
    const folder = join(resolveDshHome(), 'deepseek-harness-acp');
    if (readOnly) {
      this.#db = new DatabaseSync(join(folder, 'index.sqlite'), { readOnly: true });
      return;
    }
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(join(folder, 'index.sqlite'));
    // The stdio adapter must keep reading other sessions and cancellations.
    // Only dedicated index processes may synchronously wait for a writer.
    if (!nonBlocking) this.#db.exec('PRAGMA busy_timeout = 5000');
    // SQLite never waits for this switch. Adapters that start together race for
    // it, and the mode belongs to the file, so any one of them can set it.
    try { this.#db.exec('PRAGMA journal_mode = WAL'); } catch { /* Another process holds the lock. */ }
    try {
      this.#db.exec(schema);
      this.#owners = new Owners(this.#db, folder);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() {
    for (const timer of this.#releases.values()) clearTimeout(timer);
    this.#releases.clear();
    this.#owners?.close();
    this.#db.close();
  }

  // Take the write lock before reading, so that an ownership check still holds
  // when its update commits.
  #write(work, message = 'Could not update the local session index.') {
    try {
      this.#db.exec('BEGIN IMMEDIATE');
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      if (error instanceof RequestError) throw error;
      // The SDK would send a raw error's message to the client.
      throw Object.assign(RequestError.internalError(undefined, message), { cause: error });
    }
  }

  #find(sessionId) {
    const row = this.#db.prepare('SELECT * FROM sessions LEFT JOIN details ON session=id WHERE id=?').get(sessionId);
    if (!row) throw RequestError.sessionNotFound(sessionId);
    return row;
  }

  archiveInfo(sessionId) {
    const { started, title } = this.#find(sessionId);
    return { started: !!started, title };
  }

  searchable(cwd) {
    return this.#db.prepare('SELECT id,title,started,updated FROM sessions LEFT JOIN details ON id=session ' +
      'WHERE cwd=? ORDER BY updated DESC,id DESC').all(cwd);
  }

  approvedRoots(cwd) {
    const row = this.#db.prepare('SELECT snapshot FROM approved_workspaces WHERE cwd=?').get(cwd);
    return row && JSON.parse(row.snapshot);
  }

  saveRoots(cwd, snapshot) {
    this.#write(() => {
      if (snapshot) this.#db.prepare('INSERT OR REPLACE INTO approved_workspaces VALUES (?,?)')
        .run(cwd, JSON.stringify(snapshot));
      else this.#db.prepare('DELETE FROM approved_workspaces WHERE cwd=?').run(cwd);
    });
  }

  // Import always gets a fresh native ID and local settings. Publish the
  // index entry and all layouts in one transaction, without taking ownership.
  addImport({ sessionId, cwd, title, config, layouts }) {
    this.#write(() => {
      this.#db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,NULL)').run(
        sessionId, cwd, new Date().toISOString(), JSON.stringify(config), Number(layouts.length > 0));
      if (title) this.#describe(sessionId, { title });
      for (const [id, layout] of layouts) this.remember(sessionId, null, id, layout);
    });
  }

  // An omitted field keeps its stored value. A null title or an empty list of
  // additional directories clears it.
  #describe(sessionId, { title, titledAt, additionalDirectories }) {
    if (title !== undefined) {
      this.#db.prepare('INSERT INTO details (session,title,titled) VALUES (?,?,?) ON CONFLICT(session) DO UPDATE SET ' +
        'title=excluded.title,titled=excluded.titled').run(sessionId, title, title === null ? null : titledAt ?? Date.now());
    }
    if (additionalDirectories !== undefined) {
      this.#db.prepare('INSERT INTO details (session,directories) VALUES (?,?) ON CONFLICT(session) DO UPDATE SET ' +
        'directories=excluded.directories')
        .run(sessionId, additionalDirectories?.length ? JSON.stringify(additionalDirectories) : null);
    }
  }

  save({ sessionId, cwd, updatedAt, config, started, ...details }) {
    this.#write(() => {
      const created = !this.#db.prepare('SELECT 1 FROM sessions WHERE id=?').get(sessionId);
      this.#db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
        'updated=excluded.updated,settings=excluded.settings,started=excluded.started')
        .run(sessionId, cwd, updatedAt, JSON.stringify(config), Number(started), process.pid);
      if (created) {
        this.#owners.record(sessionId);
        if (details.bindings?.size) this.#bind(sessionId, details.bindings);
      }
      this.#describe(sessionId, details);
    });
  }

  claim(sessionId, cwd, details = {}) {
    this.retryRelease(sessionId);
    return this.#write(() => {
      const stored = this.#find(sessionId);
      if (stored.cwd !== cwd) throw RequestError.invalidParams(undefined, 'Workspace differs from the original session.');
      assertFree(this.#owners, stored);
      this.#db.prepare('UPDATE sessions SET owner=? WHERE id=?').run(process.pid, sessionId);
      this.#owners.record(sessionId);
      this.#describe(sessionId, details);
      const row = this.#find(sessionId);
      const bindings = new Map(this.#db.prepare('SELECT original,alias FROM mcp_names WHERE session=?')
        .all(sessionId).map(({ original, alias }) => [original, alias]));
      const config = readSettings(row.settings);
      if (!config) throw RequestError.internalError(undefined, 'Session settings are damaged. Run --doctor.');
      return { sessionId, cwd, config, started: !!row.started, updatedAt: row.updated,
        title: row.title, titledAt: row.titled, additionalDirectories: roots(row), ...(bindings.size && { bindings }) };
    });
  }

  #bind(sessionId, bindings) {
    const insert = this.#db.prepare('INSERT INTO mcp_names VALUES (?,?,?) ON CONFLICT(session,original) DO NOTHING');
    for (const [original, alias] of bindings) insert.run(sessionId, original, alias);
  }

  bind(sessionId, bindings) {
    this.#write(() => this.#bind(sessionId, bindings));
  }

  // Close has already stopped the worker. Keep retrying a failed release
  // without stalling the protocol or releasing a later claim of this ID.
  retryRelease(sessionId) {
    if (this.#releases.has(sessionId)) this.release(sessionId);
  }

  release(sessionId, delay = 50) {
    clearTimeout(this.#releases.get(sessionId));
    this.#releases.delete(sessionId);
    try {
      // Keep the SQLite error as the direct cause so retryIndex sees a busy writer.
      this.#write(() => this.#db.prepare('UPDATE sessions SET owner=NULL WHERE id=? AND owner=?')
        .run(sessionId, process.pid), 'The session stopped but its index lock could not be released. Retry closing it.');
    } catch (error) {
      const timer = setTimeout(() => {
        try { this.release(sessionId, Math.min(delay * 2, 2000)); } catch { /* Scheduled again. */ }
      }, delay);
      this.#releases.set(sessionId, timer.unref());
      throw error;
    }
  }

  // Title a session that no connection has open. Renaming is not activity, so
  // the session keeps its place in the list.
  rename(sessionId, title) {
    this.retryRelease(sessionId);
    this.#write(() => {
      assertFree(this.#owners, this.#find(sessionId));
      this.#describe(sessionId, { title });
    });
  }

  // ACP lets an agent delete softly. Harness has no call that removes a stored
  // conversation, so its log stays where it is and this index forgets it for good.
  delete(sessionId) {
    this.retryRelease(sessionId);
    this.#write(() => {
      const row = this.#db.prepare('SELECT id,owner FROM sessions WHERE id=?').get(sessionId);
      if (!row) return;
      assertFree(this.#owners, row);
      this.#db.prepare('DELETE FROM submissions WHERE session=?').run(sessionId);
      this.#db.prepare('DELETE FROM sessions WHERE id=?').run(sessionId);
      this.#db.prepare('INSERT OR IGNORE INTO deleted VALUES (?)').run(sessionId);
    });
  }

  // Reserve a hashed key before handing a prompt to Harness. A crash before
  // the receipt leaves an uncertain outcome, never a fresh key.
  reserve(sessionId, key, layout) {
    this.#write(() => this.#db.prepare('INSERT INTO reservations VALUES (?,?,NULL,?)')
      .run(sessionId, digest(key), layout.length ? JSON.stringify(layout) : null));
  }

  // Enqueueing alone is not insertion. Only a matching committed user message
  // can promote a stranded receipt when a worker opens the native history.
  queued(sessionId, key, messageId) {
    this.#db.prepare('UPDATE reservations SET message=? WHERE session=? AND token=?')
      .run(messageId, sessionId, digest(key));
  }

  withdraw(sessionId, key) {
    this.#db.prepare('DELETE FROM reservations WHERE session=? AND token=?').run(sessionId, digest(key));
  }

  pendingMessages(sessionId) {
    return this.#db.prepare('SELECT message FROM reservations WHERE session=? AND message IS NOT NULL')
      .all(sessionId).map(row => row.message);
  }

  recover(sessionId, events) {
    const pending = this.#db.prepare('SELECT token,message,links FROM reservations WHERE session=? AND message IS NOT NULL')
      .all(sessionId);
    if (!pending.length) return;
    const inserted = new Set(events.filter(e => e.type === 'user/message').map(e => e.data.id));
    for (const { token, message, links } of pending) {
      if (inserted.has(message)) {
        this.#db.prepare('INSERT INTO submissions VALUES (?,?,?,?)').run(sessionId, token, message, links);
      }
    }
  }

  // Native user messages hold links and embedded resources as text. Remember
  // only native block positions with a link's label length or a resource's form,
  // never content. `layout` comes from contentLayout() in content.js. Callers
  // from 0.2.0 pass the prompt's blocks instead, which still record their links.
  remember(sessionId, key, messageId, layout) {
    const links = layout.flatMap((item, index) => Array.isArray(item) ? [item] :
      item?.type === 'resource_link' ? [[index, item.name.length]] : []);
    if (key == null && !links.length) return;
    this.#db.prepare('INSERT INTO submissions VALUES (?,?,?,?) ON CONFLICT(session,message) DO NOTHING')
      .run(sessionId, key == null ? null : digest(key), messageId, links.length ? JSON.stringify(links) : null);
  }

  lookup(sessionId, key) {
    const token = digest(key);
    const saved = this.#db.prepare('SELECT message FROM submissions WHERE session=? AND token=?').get(sessionId, token);
    if (saved) return saved.message;
    if (this.#db.prepare('SELECT 1 FROM reservations WHERE session=? AND token=?').get(sessionId, token)) {
      throw RequestError.invalidRequest(undefined,
        'The earlier submission could not be confirmed. Check the session history before sending a new prompt.');
    }
  }

  links(sessionId, onDamage, messages) {
    const links = new Map();
    let invalid = 0;
    const query = this.#db.prepare('SELECT message,links FROM submissions WHERE session=? AND links IS NOT NULL' +
      (messages ? ' AND message IN (SELECT value FROM json_each(?))' : ''));
    for (const row of query.iterate(sessionId, ...messages ? [JSON.stringify(messages)] : [])) {
      const layout = readLayout(row.links);
      if (layout) links.set(row.message, layout);
      else invalid++;
    }
    if (invalid) onDamage?.(invalid);
    return links;
  }

  list(cwd, cursor, active) {
    const last = cursor == null ? null : position(cwd, cursor);
    const live = [...active].filter(item => !cwd || item.cwd === cwd);
    // Each live item can replace or move one stored result across the cursor.
    // Fetch enough extra rows to fill a page and decide whether another exists.
    const where = [];
    const values = [];
    if (cwd != null) { where.push('cwd=?'); values.push(cwd); }
    if (last) { where.push('(updated,id) < (?,?)'); values.push(last.updatedAt, last.sessionId); }
    const rows = this.#db.prepare('SELECT id,cwd,updated,title,directories FROM sessions LEFT JOIN details ON session=id ' +
      (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY updated DESC,id DESC LIMIT ?')
      .all(...values, pageSize + 1 + live.length);
    const sessions = new Map(rows.map(row => [row.id, { sessionId: row.id, cwd: row.cwd, updatedAt: row.updated,
      title: row.title, additionalDirectories: roots(row) }]));
    for (const item of live) {
      sessions.set(item.sessionId, { ...sessions.get(item.sessionId), ...item.info() });
    }
    const ordered = [...sessions.values()].filter(row => !last || newest(last, row) < 0).sort(newest);
    const page = ordered.slice(0, pageSize);
    const result = { sessions: page.map(listing) };
    if (page.length < ordered.length) result.nextCursor = cursorAfter(cwd, page.at(-1));
    return result;
  }
}
