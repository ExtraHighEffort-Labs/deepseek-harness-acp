import { realpathSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { fullyQualified } from '../input.js';

// The Harness registry stores paths, not approval. Keep a separate record of
// the actual directories that the client explicitly chose to remember.
function identify(path) {
  if (!fullyQualified(path) || realpathSync.native(path) !== path) throw new Error('Directory changed');
  const stat = statSync(path, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) throw new Error('Directory identity unavailable');
  return { path, dev: String(stat.dev), ino: String(stat.ino) };
}

export async function workspaceFolders(ctx, index, { cwd, action, directories = [] }) {
  const primary = realpathSync.native(cwd);
  const previous = index.approvedRoots(primary);
  const registry = ctx.get('workspaceRegistry');
  const native = !!registry?.findByMainDirectory && !!registry.environments;
  const workspaces = native ? await registry.findByMainDirectory(primary) : [];
  if (workspaces.length > 1) {
    // A local revocation must still work after a second native workspace
    // appears. Neither native list is safe to edit in that case.
    if (action !== 'clear') return { conflict: true };
    index.saveRoots(primary, null);
    return { native, saved: [], synchronized: false };
  }
  let id = workspaces[0]?.defaultEnvironmentId;
  const resources = id ? registry.environments.require(id).resources.map(r => r.path) : [];
  const matches = previous && (previous.environment ?? null) === (id ?? null) &&
    (!native || isDeepStrictEqual(resources, previous.roots.map(root => root.path)));
  const saved = previous?.roots.slice(1).map(root => root.path) ?? [];
  if (action === 'status' || action === 'restore') {
    let restorable = false;
    try {
      restorable = !!matches && isDeepStrictEqual([primary, ...saved].map(identify), previous.roots);
    } catch { /* Missing or redirected folders require fresh approval. */ }
    if (!restorable && action === 'restore') return { conflict: true };
    return { native, saved, synchronized: !!matches, restorable };
  }
  if (action === 'clear') {
    // Never wipe folders added independently in Harness.
    if (matches && id) await registry.environments.setResources(id, [{ kind: 'dir', path: primary }]);
    index.saveRoots(primary, null);
    return { native, saved: [], synchronized: !id || !!matches };
  }
  if (action !== 'save' || !directories.length) return { conflict: true };
  const paths = [primary, ...directories];
  const roots = paths.map(identify);
  if (native) {
    // Adopt an identical native list or populate a single-folder workspace.
    // A newly edited or ambiguous native list requires explicit reconciliation.
    if (!matches && resources.length > 1 && !isDeepStrictEqual(resources, paths)) return { conflict: true };
    id ??= (await registry.create(primary)).defaultEnvironmentId;
    if (!isDeepStrictEqual(resources, paths)) {
      await registry.environments.setResources(id, paths.map(path => ({ kind: 'dir', path })));
    }
  }
  index.saveRoots(primary, { roots, environment: id ?? null });
  return { native, saved: directories, synchronized: true };
}
