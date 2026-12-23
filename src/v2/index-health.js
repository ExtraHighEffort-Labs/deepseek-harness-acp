import { isAbsolute, win32 } from 'node:path';
import { defaults, select } from './config.js';

// Validate each record independently. An unreadable grant must never supply
// a path, and an unreadable layout must never hide another message.
export function readRoots(raw) {
  if (raw == null) return [];
  try {
    const paths = JSON.parse(raw);
    if (Array.isArray(paths) && paths.every(p => typeof p === 'string' && !p.includes('\0') &&
        (isAbsolute(p) || win32.isAbsolute(p)))) return paths;
  } catch { /* Invalid optional data. */ }
}

export function readLayout(raw) {
  if (raw == null) return [];
  try {
    const marks = JSON.parse(raw);
    if (Array.isArray(marks) && marks.every(mark => Array.isArray(mark) && mark.length === 2 &&
      Number.isSafeInteger(mark[0]) && mark[0] >= 0 && (['text', 'image', 'blob'].includes(mark[1]) ||
        (Number.isSafeInteger(mark[1]) && mark[1] >= 0)))) return marks;
  } catch { /* Fall back to the native text for this message. */ }
}

export function readSettings(raw) {
  try {
    const settings = JSON.parse(raw);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return;
    for (const [configId, value] of Object.entries(settings)) {
      if (!Object.hasOwn(defaults, configId)) return;
      select(defaults, { configId, value, type: typeof value === 'boolean' ? 'boolean' : 'id' });
    }
    return settings;
  } catch { /* Never apply an unknown setting. */ }
}

// The caller holds a write lock and has made a backup before requesting
// repair. Only the malformed fields are reset. Keep messages and retry IDs.
export function inspectIndex(db, repair = false) {
  const integrity = db.prepare('PRAGMA quick_check(1)').get().quick_check;
  if (integrity !== 'ok') throw new Error('SQLite integrity check failed.');
  const sessions = db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
  const counts = { settings: 0, directories: 0, layouts: 0 };
  function scan(table, field, key, parse, fallback) {
    // Details and reservations were added after the original schema.
    if (!tables.has(table) && ['details', 'reservations'].includes(table)) return;
    const bad = [];
    for (const row of db.prepare('SELECT rowid AS pos,' + field + ' AS data FROM ' + table).iterate()) {
      if (parse(row.data) === undefined) {
        counts[key]++;
        if (repair) bad.push(row.pos);
      }
    }
    if (bad.length) {
      const reset = db.prepare('UPDATE ' + table + ' SET ' + field + '=? WHERE rowid=?');
      for (const pos of bad) reset.run(fallback, pos);
    }
  }
  scan('sessions', 'settings', 'settings', readSettings, JSON.stringify(defaults));
  scan('details', 'directories', 'directories', readRoots, null);
  for (const table of ['submissions', 'reservations']) scan(table, 'links', 'layouts', readLayout, null);
  return { sessions, invalid: counts, issues: Object.values(counts).reduce((sum, value) => sum + value, 0) };
}
