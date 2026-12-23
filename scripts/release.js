// The branch selected for promotion is the build. Never merge, tag or publish here.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const root = dirname(import.meta.dirname);
const git = (...args) => execFileSync('git', args, {
  cwd: root, env: process.env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
}).trim();
const read = name => JSON.parse(readFileSync(join(root, name), 'utf8'));
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const remote = branch => git('ls-remote', '--heads', 'origin', 'refs/heads/' + branch).split('\t')[0];

function run(command, requested, ...extra) {
  if (extra.length || !['check', 'promote'].includes(command) || (command === 'promote' && !requested)) {
    throw new Error('Usage: node scripts/release.js check [branch] | promote X.Y.Z');
  }
  const { version } = read('package.json');
  const lock = read('package-lock.json');
  if (!versionPattern.test(version) || lock.version !== version || lock.packages?.['']?.version !== version) {
    throw new Error('Use the same X.Y.Z version in package.json and both root entries in package-lock.json.');
  }
  const release = 'release/' + version;
  const head = git('rev-parse', 'HEAD');
  const branch = command === 'check' && requested ? requested : git('branch', '--show-current');
  if (command === 'check' && branch === 'prod') {
    if (remote(release) !== head || remote('prod') !== head) {
      throw new Error('Production must match the tip of ' + release + '.');
    }
  } else if (branch !== release) {
    throw new Error('Expected the version branch ' + release + '.');
  }
  if (command === 'check') {
    console.log(branch + ' matches version ' + version + ' at ' + head);
    return;
  }

  if (requested !== version) throw new Error('The requested version differs from the checked-out release.');
  if (git('status', '--porcelain')) throw new Error('Promote from a clean checkout of ' + release + '.');
  git('fetch', '--no-tags', 'origin', 'refs/heads/prod:refs/remotes/origin/prod');
  const prod = git('rev-parse', 'refs/remotes/origin/prod');
  if (remote(release) !== head) throw new Error('The reviewed commit must match origin/' + release + '.');
  if (prod === head) {
    console.log(release + ' is already in production at ' + head);
    return;
  }
  if (git('merge-base', prod, head) !== prod) {
    throw new Error('The release must include the current production commit.');
  }
  const current = JSON.parse(git('show', prod + ':package.json')).version;
  if (!versionPattern.test(current) || version.localeCompare(current, 'en', { numeric: true }) <= 0) {
    throw new Error('Choose a release newer than production ' + current + '.');
  }
  // Pin the exact commit we checked. A regular push refuses divergent history.
  git('push', '--no-follow-tags', 'origin', head + ':refs/heads/prod');
  if (remote('prod') !== head || remote(release) !== head) {
    throw new Error('Branch tips changed during promotion. Verify both remote branches before deploying.');
  }
  console.log('prod and ' + release + ' now point to ' + head);
}

try { run(...process.argv.slice(2)); }
catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
