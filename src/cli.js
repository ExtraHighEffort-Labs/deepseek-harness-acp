#!/usr/bin/env node
import { Readable, Writable } from 'node:stream';
import pkg from '../package.json' with { type: 'json' };
import { log } from './log.js';

if (process.argv[2] === '--doctor' && (process.argv.length === 3 ||
    (process.argv.length === 4 && process.argv[3] === '--json'))) {
  const { runDoctor } = await import('./doctor.js');
  process.exitCode = await runDoctor({ json: process.argv[3] === '--json' });
} else if (['--backup-index', '--repair-index'].includes(process.argv[2]) && process.argv.length === 4) {
  const { maintainIndex } = await import('./index-maintenance.js');
  try {
    console.log(JSON.stringify(await maintainIndex(process.argv[3], process.argv[2] === '--repair-index')));
  } catch (error) {
    console.error('Index operation failed.', error.code === 'EEXIST' ? 'Choose a new backup file.' : error.message);
    process.exitCode = 1;
  }
} else if (['--history', '--export-session', '--import-session', '--sessions'].includes(process.argv[2])) {
  const { sessionCommand } = await import('./session-files.js');
  try { console.log(JSON.stringify(await sessionCommand(process.argv.slice(2)))); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else if (process.argv.length > 2) {
  const { runCliCommand } = await import('./cli-info.js');
  process.exitCode = runCliCommand(process.argv.slice(2), import.meta.url);
} else {
  log.info('adapter/start', {
    version: pkg.version, node: process.version, platform: process.platform, arch: process.arch,
  });
  // Only install crash logging when it can write anywhere. Node's default
  // behavior is still an immediate exit with code 1.
  if (log.enabled) {
    const crash = event => error => {
      log.error(event, error);
      process.exit(1);
    };
    process.on('uncaughtException', crash('adapter/uncaught-exception'));
    process.on('unhandledRejection', crash('adapter/unhandled-rejection'));
  }

  const [{ ndJsonStream }, { connect }] = await Promise.all([
    import('@agentclientprotocol/sdk'),
    import('./agent.js'),
  ]);

  // The SDK ends the connection on a message over its limit, 32 MiB by default.
  // Allow twice that, so that an oversized prompt gets an ordinary error instead.
  // Content checks in src/v2 keep each prompt and its echo within 32 MiB.
  const maxMessageBytes = 64 * 1024 * 1024;

  const agent = connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin), { maxMessageBytes }));
  function stop() {
    agent.close();
    process.stdin.destroy();
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    await agent.done;
  } finally {
    log.info('adapter/stop');
  }
}
