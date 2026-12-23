import { closeSync, openSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { installation } from './installation.js';
import { harnessHome } from './v2/auth/billing.js';
import { inspectIndex } from './v2/index-health.js';
import { Owners } from './v2/owner.js';

export async function maintainIndex(destination, repair) {
  const file = join(harnessHome(installation()), 'deepseek-harness-acp', 'index.sqlite');
  const target = resolve(destination);
  const reader = new DatabaseSync(file, { readOnly: true });
  let writer;
  try {
    if (repair) {
      // Freeze writers while the second connection takes a consistent online
      // backup. The snapshot includes committed WAL data.
      writer = new DatabaseSync(file);
      writer.exec('BEGIN IMMEDIATE');
      // The same slot locks as session/resume distinguish a live owner from
      // a stale PID. Do not migrate a legacy index before taking the backup.
      const owners = new Owners(writer, dirname(file), { initialize: false });
      for (const { id, owner } of writer.prepare('SELECT id,owner FROM sessions WHERE owner IS NOT NULL').iterate()) {
        if (owners.running(id, owner)) throw new Error('Close active sessions before repairing the index.');
      }
    }
    closeSync(openSync(target, 'wx', 0o600));
    try {
      await backup(reader, target);
      const copy = new DatabaseSync(target, { readOnly: true });
      try {
        if (copy.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') throw new Error('Backup verification failed.');
      } finally { copy.close(); }
    } catch (error) {
      unlinkSync(target);
      throw error;
    }
    if (!repair) return { backup: target };
    const before = inspectIndex(writer, true);
    const after = inspectIndex(writer);
    if (after.issues) throw new Error('Repair verification failed.');
    writer.exec('COMMIT');
    return { backup: target, repaired: before.invalid, sessions: after.sessions };
  } finally {
    if (writer?.isTransaction) writer.exec('ROLLBACK');
    writer?.close();
    reader.close();
  }
}
