import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { environment, scratch } from '../fixtures/isolated.js';

// Only the local file transport is available to these repositories.
async function fixture(t) {
  const dir = await mkdtemp(join(scratch, 'release-'));
  t.after(async () => {
    if (dirname(dir) === scratch) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const home = join(dir, 'home');
  const cwd = join(dir, 'repo');
  await mkdir(home);
  await mkdir(join(cwd, 'scripts'), { recursive: true });
  await copyFile(new URL('../scripts/release.js', import.meta.url), join(cwd, 'scripts', 'release.js'));
  const env = { ...environment({ dir, home }), GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, 'empty'), GIT_TERMINAL_PROMPT: '0' };
  const opts = { cwd, env, encoding: 'utf8', windowsHide: true };
  const git = (...args) => execFileSync('git', args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const run = (...args) => spawnSync(process.execPath, ['scripts/release.js', ...args], opts);
  const pass = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const refuse = (reason, ...args) => {
    const before = tip('prod');
    const result = run(...args);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, reason);
    assert.equal(tip('prod'), before);
  };
  const tip = branch => git('ls-remote', 'origin', 'refs/heads/' + branch).split('\t')[0];
  const files = async (version, locked = version) => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ version, type: 'module' }));
    await writeFile(join(cwd, 'package-lock.json'), JSON.stringify({ version, packages: { '': { version: locked } } }));
  };
  const commit = async version => {
    await files(version);
    git('add', 'scripts/release.js', 'package.json', 'package-lock.json');
    git('commit', '-m', 'Prepare ' + version);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--initial-branch=prod');
  git('config', 'user.name', 'Release fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('init', '--bare', '--initial-branch=prod', '../origin.git');
  git('remote', 'add', 'origin', '../origin.git');
  const initial = await commit('0.0.102');
  git('branch', 'release/0.0.102');
  git('push', 'origin', 'prod', 'release/0.0.102');
  return { git, pass, refuse, tip, files, commit, initial, cwd };
}

test('only the selected release moves prod, with no new merge commit or tag', { timeout: 60000 }, async t => {
  const { git, pass, refuse, tip, commit, initial } = await fixture(t);
  pass('check');
  refuse(/Expected the version branch/, 'promote', '0.0.102');
  for (const version of ['0.0.103', '0.1.0', '1.0.0']) {
    const before = tip('prod');
    const release = 'release/' + version;
    git('switch', '-c', release);
    const approved = await commit(version);
    pass('check');
    git('push', 'origin', release);
    assert.equal(tip('prod'), before);
    pass('promote', version);
    assert.equal(tip('prod'), approved);
    assert.equal(tip(release), approved);
    pass('check', 'prod');
    assert.match(pass('promote', version), /already in production/);
  }
  assert.equal(tip('release/0.0.102'), initial);
  assert.equal(git('ls-remote', '--tags', 'origin'), '');
});

test('mismatches, unpushed work, downgrades and stale candidates leave prod alone', { timeout: 60000 }, async t => {
  const { git, refuse, pass, files, commit, initial, cwd } = await fixture(t);
  git('switch', '-c', 'release/0.0.103');
  refuse(/Expected the version branch/, 'check');
  await files('0.0.103', '0.0.102');
  refuse(/same X.Y.Z/, 'check');
  await commit('0.0.103');
  refuse(/must match the tip/, 'check', 'prod');
  refuse(/must match origin/, 'promote', '0.0.103');
  git('push', 'origin', 'HEAD');
  refuse(/requested version/, 'promote', '0.1.0');
  git('commit', '--allow-empty', '-m', 'New candidate');
  refuse(/must match origin/, 'promote', '0.0.103');
  git('push', 'origin', 'HEAD');
  const pending = join(cwd, 'pending.txt');
  await writeFile(pending, 'pending');
  refuse(/clean checkout/, 'promote', '0.0.103');
  await rm(pending);
  pass('promote', '0.0.103');
  git('switch', '-c', 'release/0.0.99');
  await commit('0.0.99');
  git('push', 'origin', 'HEAD');
  refuse(/newer than production/, 'promote', '0.0.99');
  git('switch', '-c', 'release/0.1.0', initial);
  await commit('0.1.0');
  git('push', 'origin', 'HEAD');
  refuse(/include the current production commit/, 'promote', '0.1.0');
});
