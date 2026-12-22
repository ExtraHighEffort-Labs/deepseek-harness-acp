import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { environment, offline, scratch } from '../fixtures/isolated.js';
import { v2 } from '../fixtures/v2-client.js';
import { lineScrubber, log, redact } from '../src/log.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function tempDir(t, prefix = 'log-') {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

test('logging is disabled unless DSH_ACP_LOG is a fully qualified path', async t => {
  const dir = await tempDir(t);
  const previous = process.env.DSH_ACP_LOG;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_ACP_LOG;
    else process.env.DSH_ACP_LOG = previous;
  });

  delete process.env.DSH_ACP_LOG;
  assert.equal(log.enabled, false);
  log.info('disabled/test', { n: 1 });

  process.env.DSH_ACP_LOG = 'relative.log';
  assert.equal(log.enabled, false);
  log.info('disabled/test', { n: 2 });
  assert.equal(existsSync(join(dir, 'relative.log')), false);
  assert.equal(existsSync(join(process.cwd(), 'relative.log')), false);
});

test('enabled logging appends JSON lines with expected fields', async t => {
  const dir = await tempDir(t);
  const file = join(dir, 'acp.log');
  const previous = process.env.DSH_ACP_LOG;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_ACP_LOG;
    else process.env.DSH_ACP_LOG = previous;
  });
  process.env.DSH_ACP_LOG = file;
  assert.equal(log.enabled, true);

  log.info('adapter/start', { version: '1.2.3', node: process.version });
  log.warn('worker/stderr', { line: 'warning', pid: 42 });
  log.error('worker/fail', Object.assign(new Error('boom api_key=supersecret'), { code: 'EBOOM' }),
    { sessionId: 'session-1' });

  const entries = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(entries.length, 3);
  for (const entry of entries) {
    assert.ok(!Number.isNaN(Date.parse(entry.time)));
    assert.equal(entry.pid, process.pid);
  }
  assert.equal(entries[0].level, 'info');
  assert.equal(entries[0].event, 'adapter/start');
  assert.equal(entries[0].version, '1.2.3');
  assert.equal(entries[0].node, process.version);
  assert.equal(entries[1].level, 'warn');
  assert.equal(entries[1].event, 'worker/stderr');
  assert.equal(entries[1].line, 'warning');
  assert.equal(entries[2].level, 'error');
  assert.equal(entries[2].event, 'worker/fail');
  assert.equal(entries[2].sessionId, 'session-1');
  assert.equal(entries[2].error.name, 'Error');
  assert.equal(entries[2].error.code, 'EBOOM');
  assert.match(entries[2].error.message, /^boom/);
  assert.doesNotMatch(entries[2].error.message, /supersecret/);
  assert.match(entries[2].error.message, /\[redacted\]/);
  if (process.platform !== 'win32') assert.equal(readFileSync(file).length > 0, true);
});

test('redact scrubs credentials, truncates long strings and bounds error details', () => {
  const key = 'sk-' + 'A'.repeat(24);
  const jwt = 'eyJ' + 'a'.repeat(10) + '.' + 'b'.repeat(10) + '.' + 'c'.repeat(10);
  for (const secret of [key, jwt, 'Bearer token-123', 'hunter2', 'supersecret', 'abc123']) {
    const input = [
      `key ${key}`,
      `Authorization: Bearer token-123`,
      `jwt ${jwt}`,
      `api_key=supersecret`,
      `token: abc123`,
      `password = hunter2`,
      `secret: supersecret`,
    ].join('\n');
    const out = redact(input);
    assert.doesNotMatch(out, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(out, /\[redacted\]/);
  }
  const long = redact('x'.repeat(5000));
  assert.ok(long.length <= 4000);
  assert.ok(long.length > 3900);

  const error = new Error('failed token=topsecret', {
    cause: new Error('cause-1', {
      cause: new Error('cause-2', { cause: new Error('cause-3', { cause: new Error('cause-4') }) }),
    }),
  });
  error.code = 'EFAIL';
  error.stack = Array.from({ length: 40 }, (_, i) => `    at frame ${i}`).join('\n');
  const out = redact(error);
  assert.equal(out.name, 'Error');
  assert.equal(out.code, 'EFAIL');
  assert.doesNotMatch(out.message, /topsecret/);
  assert.equal(out.stack.split('\n').length, 20);
  assert.equal(out.cause.message, 'cause-1');
  assert.equal(out.cause.cause.message, 'cause-2');
  assert.equal(out.cause.cause.cause.message, 'cause-3');
  assert.equal(out.cause.cause.cause.cause, undefined);

  const cyclic = {};
  cyclic.self = cyclic;
  assert.doesNotThrow(() => redact(cyclic));
  assert.equal(redact(cyclic).self, '[circular]');
});

test('redact finds credentials in nested JSON, escaped quotes and auth headers, and keeps the rest', () => {
  const nested = value => JSON.stringify(JSON.stringify(value));
  const cases = [
    // JSON inside a JSON string, as Harness stderr or an error message can carry it.
    [nested({ apiKey: 'opaque-secret-value', ok: 1 }), ['opaque-secret-value'], ['ok']],
    [JSON.stringify(nested({ password: 'tr1ple-level' })), ['tr1ple-level'], []],
    // An escaped quote inside the value must not end it early.
    [JSON.stringify({ password: 'abc"def-suffix', next: 'visible' }), ['def-suffix'], ['visible']],
    [nested({ password: 'abc"def-suffix2', next: 'visible2' }), ['def-suffix2'], ['visible2']],
    ['Authorization: Bearer tok-abc123 trailing', ['tok-abc123'], ['trailing']],
    ['authorization: Basic dXNlcjpwYXNz next', ['dXNlcjpwYXNz'], ['next']],
    [JSON.stringify({ authorization: 'Bearer tok-xyz', keep: 'me' }), ['tok-xyz'], ['keep', 'me']],
    ["token='s3cr3t with space' after", ['s3cr3t', 'with space'], ['after']],
    ['{"secret":"never-closed', ['never-closed'], []],
    ['inputTokens: 512 outputTokens=40', [], ['inputTokens: 512', 'outputTokens=40']],
  ];
  for (const [input, hidden, kept] of cases) {
    const out = redact(input);
    for (const secret of hidden) assert.ok(!out.includes(secret), `${input} -> ${out}`);
    for (const text of kept) assert.ok(out.includes(text), `${input} -> ${out}`);
    assert.ok(!out.includes(']]'), `${input} -> ${out}`);
  }
});

test('redact finds prefixed names, headers, URLs, key files and vendor tokens', () => {
  const nested = value => JSON.stringify(JSON.stringify(value));
  const secret = 'zz9SECRET';
  const names = ['access_token', 'refresh_token', 'accessToken', 'client_secret', 'x-api-key', 'db_password',
    'DEEPSEEK_API_KEY', 'aws_secret_access_key', 'private_key', 'passphrase', 'proxy-authorization', 'set-cookie'];
  for (const name of names) {
    for (const input of [JSON.stringify({ [name]: secret, next: 'visible' }), nested({ [name]: secret, next: 'visible' }),
      name + '=' + secret + '\nvisible', "{ '" + name + "': '" + secret + "', next: 'visible' }"]) {
      const out = redact(input);
      assert.ok(!out.includes(secret), `${input} -> ${out}`);
      assert.ok(out.includes(name) && out.includes('visible'), `${input} -> ${out}`);
      assert.equal(redact(out), out, 'a second pass changes nothing');
    }
    assert.deepEqual(redact({ [name]: secret, next: 'visible' }), { [name]: '[redacted]', next: 'visible' });
  }
  const pem = '-----BEGIN RSA PRIVATE KEY-----\n' + secret + '\n-----END RSA PRIVATE KEY-----';
  const cases = [
    ['postgres://admin:' + secret + '@db.local:5432/app', ['admin', secret], ['postgres://', '@db.local:5432/app']],
    ['Cookie: theme=dark; sid=' + secret + '; last=' + secret + '\nHost: visible', [secret, 'dark'], ['Host: visible']],
    ['Authorization: token ' + secret + '\nvisible', [secret], ['visible']],
    ['Authorization: Digest username="me", response="' + secret + '"\nvisible', [secret], ['visible']],
    ["'set-cookie': [ 'a=1; Path=/', 'sid=" + secret + "' ], next: 'visible'", [secret], ['visible']],
    [JSON.stringify({ token: { value: 'a}' + secret }, next: 'visible' }, null, 2), [secret], ['visible']],
    [nested({ token: { value: 'a}' + secret }, next: 'visible' }), [secret], ['visible']],
    ['key ' + pem + ' visible', [secret], ['visible']],
    ['cut -----BEGIN PRIVATE KEY-----\n' + secret, [secret], ['cut']],
    ['sk-' + 'a1'.repeat(5) + ' visible', ['a1a1'], ['visible']],
    ...['ghp_', 'gho_', 'github_pat_', 'glpat-', 'xoxb-', 'npm_'].map(prefix =>
      ['push ' + prefix + 'a1'.repeat(18) + ' visible', ['a1a1'], ['push', 'visible']]),
  ];
  for (const [input, hidden, kept] of cases) {
    const out = redact(input);
    for (const text of hidden) assert.ok(!out.includes(text), `${input} -> ${out}`);
    for (const text of kept) assert.ok(out.includes(text), `${input} -> ${out}`);
  }
});

test('redact keeps ordinary diagnostics readable and stays fast on long input', () => {
  for (const text of [
    '{"inputTokens":512,"max_tokens":40,"tokenCount":3}', 'Unexpected token \'<\', "<!DOCTYPE " is not valid JSON',
    'spawn C:\\tools\\task-runner-configuration.exe ENOENT', 'https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.3.0.tgz',
    'git@github.com:owner/repo.git', 'npm_config_user_agent_string is unset', 'keyboard: us, monkey: 1, provider=deepseek-account',
    'file:///C:/Dev/node_modules/@scope/index.js:12:5', 'MISSING_CREDENTIAL', 'status: credential-stored',
  ]) assert.equal(redact(text), text);
  const fields = { inputTokens: 512, tokens: 7, sessionId: 'a', code: 'ENOENT', configId: 'teamwork', key: 'visible' };
  assert.deepEqual(redact(fields), fields);

  const size = 200_000;
  const start = performance.now();
  for (const part of ['x', '-', 'token', 'token:', 'token:{', '"token":"', 'sk-', '//', '//a', 'cookie: ', '\\', '-----BEGIN PRIVATE KEY-----']) {
    redact(part.repeat(size / part.length));
  }
  assert.ok(performance.now() - start < 5000, 'redaction must stay linear');
});

test('log rotates at the configured size and replaces the older backup', async t => {
  const dir = await tempDir(t);
  const file = join(dir, 'acp.log');
  const previous = process.env.DSH_ACP_LOG;
  const previousMax = log.maxBytes;
  t.after(() => {
    log.maxBytes = previousMax;
    if (previous === undefined) delete process.env.DSH_ACP_LOG;
    else process.env.DSH_ACP_LOG = previous;
  });
  process.env.DSH_ACP_LOG = file;
  log.maxBytes = 250;
  for (let i = 0; i < 12; i++) log.info('rotate/test', { i, pad: 'x'.repeat(40) });

  assert.equal(existsSync(file), true);
  assert.equal(existsSync(file + '.1'), true);
  const current = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const older = readFileSync(file + '.1', 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(current.at(-1).i, 11);
  assert.ok(older[0].i > 0, 'the backup was replaced after later rotations');
  assert.ok([...current, ...older].every(entry => entry.event === 'rotate/test' && entry.level === 'info'));
});

test('logging failures never throw, never create parent folders, and disable logging', async t => {
  const dir = await tempDir(t);
  const previous = process.env.DSH_ACP_LOG;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_ACP_LOG;
    else process.env.DSH_ACP_LOG = previous;
  });
  process.env.DSH_ACP_LOG = join(dir, 'missing', 'acp.log');
  const fresh = await import(new URL('../src/log.js', import.meta.url).href + '?failure=' + Date.now());
  assert.equal(fresh.log.enabled, true);
  for (let i = 0; i < 5; i++) assert.doesNotThrow(() => fresh.log.info('failure/test', { i }));
  assert.equal(existsSync(join(dir, 'missing')), false);
  assert.equal(fresh.log.enabled, false);
});

// What is left of a text that comes line by line.
function scrubbed(text, maxLines = 200, maxSize = 64 * 1024) {
  const out = [];
  const scrubber = lineScrubber(line => out.push(line), maxLines, maxSize);
  for (const line of text.split('\n')) scrubber.add(line);
  scrubber.end();
  return out.join('\n');
}

test('no line of a private key is left, however a program prints it', () => {
  const privateKey = (type, options, format, encrypted) => generateKeyPairSync(type, { ...options,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: format, format: 'pem', ...(encrypted && { cipher: 'aes-256-cbc', passphrase: 'test' }) },
  }).privateKey;
  const each = prefix => key => key.replace(/^(?=.)/gm, prefix);
  const shapes = [key => key, each('    '), each('[mcp] '), each('2026-01-01T00:00:00Z INFO '), each('  | '),
    key => inspect({ tls: { key, list: [key] } }), key => JSON.stringify({ pem: key }, null, 2),
    key => 'pem: |\n' + each('  ')(key), key => key + key];
  for (const [type, options, format] of [['rsa', { modulusLength: 2048 }, 'pkcs8'], ['rsa', { modulusLength: 2048 }, 'pkcs1'],
    ['ec', { namedCurve: 'P-256' }, 'sec1'], ['ed25519', {}, 'pkcs8']]) {
    for (const encrypted of [false, true]) {
      const key = privateKey(type, options, format, encrypted);
      const body = key.split('\n').filter(line => line && !line.startsWith('-----'));
      for (const shape of shapes) {
        const out = scrubbed('visible-0\n' + shape(key) + '\nError: visible-1\n    at visible-2');
        for (const line of body) assert.ok(!out.includes(line), format + ' ' + shape + '\n' + out);
        for (const i of [0, 1, 2]) assert.ok(out.includes('visible-' + i), format + ' ' + shape + '\n' + out);
      }
    }
  }
});

test('a line that only looks like the start of a secret does not hide the lines after it', () => {
  const rest = 'TypeError: first cause\n    at frame (a.js:1:1)\n\nplain words\nError: second cause';
  for (const line of ['a key starts with -----BEGIN PRIVATE KEY-----', 'sync failed: {"token": "abc...', 'const token = {',
    'Rejected cookie:', 'Failed to refresh token:']) {
    const out = scrubbed(line + '\n' + rest);
    for (const text of rest.split('\n')) assert.ok(out.includes(text), line + ' -> ' + out);
  }
  // What was kept back is still checked, and a real key can follow.
  const out = scrubbed('needs -----BEGIN PRIVATE KEY-----\nplain words\n"cookies": [\n  "sid=zz1"\n]\npassword=zz2\n' +
    '-----BEGIN PRIVATE KEY-----\nzz3\n-----END PRIVATE KEY-----\nlast words');
  assert.doesNotMatch(out, /zz/);
  assert.match(out, /plain words[^]*last words/);
  // The limits, in lines and in characters.
  const many = Array.from({ length: 50 }, (_, i) => '"zz' + i + '",').join('\n');
  assert.equal(scrubbed('token: [\n' + many, 10), 'token: [redacted]\n' + many.split('\n').slice(9).join('\n'));
  assert.match(scrubbed('token: [\n' + many, 200, 100), /"zz49"/);
  assert.doesNotMatch(scrubbed('token: [\n' + many), /zz/);
});

test('a secret that the worker prints over several lines stays out of the log, and the rest is kept', { timeout: 60_000 }, async t => {
  const dir = await tempDir(t);
  const file = join(dir, 'acp.log');
  const c = await v2(t, [], undefined, { DSH_ACP_LOG: file });
  const body = Array.from({ length: 30 }, (_, i) => 'zzKEY' + i + 'x'.repeat(50));
  const key = (kind, ...lines) => ['-----BEGIN ' + kind + '-----', ...lines, '-----END ' + kind + '-----'];
  const text = [
    'visible-0', ...key('PRIVATE KEY', ...body), 'visible-1',
    // An encrypted key has an empty line below its headers.
    'read ' + key('RSA PRIVATE KEY', 'Proc-Type: 4,ENCRYPTED', '', ...body).join('\r\n') + ' visible-2',
    'headers: { "set-cookie": [', '  "sid=zzCOOKIE1; Path=/",', '  "last=zzCOOKIE2"', '], "status": "visible-3" }',
    'credentials: {', '  user: "zzUSER",', '  nested: { value: "zz}VALUE" }', '}, visible-4',
    'password:', '', '  zzPASSWORD', 'visible-5',
    'token: "zzTOKEN1', 'zzTOKEN2" visible-6',
    // The source line above a stack trace. Its bracket never closes, and an empty line ends it.
    'const token = {', '              ^', '', 'Error: visible-7', '    at visible-8',
    // An error starts a new message, whatever the line above it left open.
    'Error: a key starts with -----BEGIN PRIVATE KEY-----', 'TypeError: visible-11', '    at visible-12',
    'sync failed: {"token": "zzCUT', 'dsh: Error: visible-13', 'Rejected cookie:', 'Error: visible-14',
    // Only named, so what follows is no key. The next one is, as Node prints a string.
    'expected -----BEGIN PRIVATE KEY-----', 'plain words visible-15',
    "key: '-----BEGIN PRIVATE KEY-----\\n' +", "  '" + body.join("\\n' +\n  '") + "\\n' +", "  'zzTAIL=\\n' +",
    "  '-----END PRIVATE KEY-----\\n', visible-16",
    // Longer than a line in the log, and closed on the same line.
    '{"token":["' + 'zzLONG'.repeat(1000) + '"],"next":"visible-9"}', 'visible-10',
  ].join('\n') + '\n';
  await c.turn(2, 'stderr ' + JSON.stringify(text));
  // A line that is cut in the log, and one that is too long to wait for its end.
  await c.turn(4, 'stderr ' + JSON.stringify('y'.repeat(3000) + '\r\n' + 'y'.repeat(100_000) + ' zzREST\r\nvisible-17\r\n'));
  // A key without its end.
  await c.turn(3, 'stderr ' + JSON.stringify('cut -----BEGIN PRIVATE KEY-----\n' + body.join('\n') + '\nzzLAST'));
  await c.shutdown();

  const entries = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const lines = entries.filter(entry => entry.event === 'worker/stderr').map(entry => entry.line);
  const all = lines.join('\n');
  assert.doesNotMatch(all, /zz/);
  for (let i = 0; i <= 17; i++) assert.match(all, new RegExp('visible-' + i + '\\b'));
  assert.ok(lines.includes('cut [redacted]'), all);
  assert.deepEqual(lines.filter(line => line.startsWith('y')).map(line => line.length), [2000, 2000]);
  assert.ok(lines.every(line => line.length <= 2000 && !/[\r\n]/.test(line)), all);
});

test('worker stderr in the log is limited, also when a key never ends', { timeout: 60_000 }, async t => {
  const dir = await tempDir(t);
  const file = join(dir, 'acp.log');
  const c = await v2(t, [], undefined, { DSH_ACP_LOG: file });
  const many = (name, count) => Array.from({ length: count }, (_, i) => name + i).join('\n') + '\n';
  await c.turn(2, 'stderr ' + JSON.stringify('-----BEGIN PRIVATE KEY-----\n' + many('zzKEY', 150)));
  await c.turn(3, 'stderr ' + JSON.stringify(many('later', 500)));
  await c.shutdown();

  const entries = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const lines = entries.filter(entry => entry.event === 'worker/stderr').map(entry => entry.line);
  assert.doesNotMatch(lines.join('\n'), /zz/);
  // The lost end hides some lines, but not everything after it.
  assert.ok(lines.includes('later100'), lines.slice(0, 5).join());
  assert.equal(lines.filter(line => line === '[truncated]').length, 1);
  assert.equal(lines.at(-1), '[truncated]');
  assert.equal(lines.length, 201);
});

test('server stdout stays pure JSON-RPC when logging is enabled', { timeout: 30_000 }, async t => {
  const dir = await tempDir(t, 'log-server-');
  const home = join(dir, 'home');
  await mkdir(home);
  await writeFile(join(home, 'cordis.patch.yml'), JSON.stringify(offline));
  const logPath = join(dir, 'acp.log');
  const env = { ...environment({ dir, home }), DSH_ACP_LOG: logPath };
  const child = spawn(process.execPath, [cli], { env, cwd: dir, windowsHide: true });
  const exited = once(child, 'close');
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));
  let stopped = false;
  t.after(async () => {
    if (!stopped) {
      stopped = true;
      if (!child.stdin.writableEnded) child.stdin.end();
      const guard = setTimeout(() => child.kill(), 10_000);
      try { await exited; } finally { clearTimeout(guard); }
    }
  });

  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: 2, info: { name: 'preview', version: '2' }, capabilities: {} },
  }) + '\n');
  const first = await lines.next();
  assert.equal(first.done, false, 'Premature ACP EOF');
  assert.equal(JSON.parse(first.value).id, 1);

  child.stdin.end();
  const guard = setTimeout(() => child.kill(), 10_000);
  const [code] = await exited;
  clearTimeout(guard);
  stopped = true;
  assert.equal(code, 0);
  assert.equal(Buffer.concat(stderr).toString(), '');

  const output = Buffer.concat(stdout).toString().trim().split('\n');
  assert.ok(output.length >= 1);
  for (const line of output) {
    const message = JSON.parse(line);
    assert.equal(message.jsonrpc, '2.0');
  }
  const entries = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(entries.some(entry => entry.event === 'adapter/start' && entry.level === 'info'));
  assert.ok(entries.some(entry => entry.event === 'adapter/stop' && entry.level === 'info'));
});
