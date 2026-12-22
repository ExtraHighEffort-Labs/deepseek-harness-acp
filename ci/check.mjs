// Run from a clean checkout using the Node.js distribution selected by CodeBuild.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { DSH_MIN_VERSION, DSH_VERSION } from '../src/installation.js';

const windows = process.platform === 'win32';
const major = Number(process.versions.node.split('.')[0]);
const canary = process.env.HARNESS_CANARY === '1';
const bin = dirname(process.execPath);
const npm = join(bin, windows ? '' : '../lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
process.env.PATH = bin + delimiter + process.env.PATH;
process.env.npm_config_audit = 'false';
process.env.npm_config_fund = 'false';

function run(...args) {
  execFileSync(process.execPath, args, { stdio: 'inherit' });
}

function checkPackage() {
  run('src/cli.js', '--version');
  run('src/cli.js', '--help');
  for (const file of readdirSync('src', { recursive: true })) {
    if (file.endsWith('.js')) run('--check', join('src', file));
  }
  const packed = execFileSync(process.execPath, [npm, 'pack', '--dry-run', '--json'], { encoding: 'utf8' });
  const files = new Set(JSON.parse(packed)[0].files.map(({ path }) => path));
  for (const path of files) assert.doesNotMatch(path, /^(ci|test|fixtures|scripts)\//);
  for (const path of ['src/cli.js', 'README.md', 'assets/banner.svg']) assert(files.has(path), path);
}

function testHarness(version) {
  // A separate prefix keeps the oldest version check independent of the pinned build.
  const prefix = mkdtempSync(join(tmpdir(), 'dsh-ci-'));
  run(npm, 'install', '--prefix', prefix, '--no-save', '--ignore-scripts', '@deepseek-ai/dsh@' + version);
  process.env.DSH_ACP_ROOT = join(prefix, 'node_modules', '@deepseek-ai', 'dsh');
  const installed = JSON.parse(readFileSync(join(process.env.DSH_ACP_ROOT, 'package.json'), 'utf8')).version;
  console.log('Harness', installed, 'on', process.platform, process.version);
  if (canary) {
    if (installed === DSH_VERSION) {
      console.log('Canary matches the pinned version.');
      return;
    }
    process.env.DSH_ACP_ALLOW_UNTESTED_DSH = '1';
  } else {
    assert.equal(installed, version);
    delete process.env.DSH_ACP_ALLOW_UNTESTED_DSH;
  }
  run('src/cli.js', '--print-config');
  run(npm, 'test');
}

run(npm, 'ci', '--ignore-scripts');
if (canary) {
  testHarness('next');
} else {
  const fullMatrix = !windows && major === 24;
  if (fullMatrix) checkPackage();
  testHarness(DSH_VERSION);
  if (fullMatrix) testHarness(DSH_MIN_VERSION);
}
