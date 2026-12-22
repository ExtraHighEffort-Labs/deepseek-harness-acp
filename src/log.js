import { appendFileSync, renameSync, statSync } from 'node:fs';
import { fullyQualified } from './input.js';

// JSON Lines diagnostics log. Off unless DSH_ACP_LOG is a fully qualified
// absolute path. Logging is best effort and must never affect the ACP stream.
const patterns = [
  // A private key file, also one that was cut off before its end.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]'],
  // The user name and password in a URL.
  [/\/\/[^\s/?#"'\\]+@/g, '//[redacted]@'],
  // Not the "sk-" inside a word such as "task-runner".
  [/(?<![A-Za-z])sk-[\w-]{8,}/g, '[redacted]'],
  // GitHub, GitLab, Slack and npm.
  [/(?<![A-Za-z0-9])(?:(?:gh[oprsu]|github_pat)_\w{16,}|(?:glpat|xox[a-z])-[\w-]{16,}|npm_[A-Za-z0-9]{30,})/g, '[redacted]'],
  // Stops at quotes and backslashes, so "authorization":"Bearer …" keeps its closing quote.
  [/(?:Bearer|Basic)\s+[^\s"'\\]+/gi, '[redacted]'],
  [/(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]'],
];
const keyMarks = /-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;
// How the name of a secret ends. Any prefix counts, as in db_password, x-api-key
// or refreshToken. A suffix doesn't, so counters such as inputTokens stay readable.
const secretName = 'authorization|cookies?|passwords?|passwds?|passphrases?|secrets?|credentials?|token|' +
  '(?:api|access|private|secret|signing|encryption)[_-]?keys?';
// Such a name and its separator: key=…, key: …, "key":… and the same with
// escaped quotes, as in JSON inside a JSON string (\"apiKey\":\"…\").
const credential = new RegExp('(' + secretName + ')\\\\*["\']?\\s*[:=]\\s*', 'gi');
// Values under these keys are dropped whole, whatever they look like.
const secretKeys = new RegExp('(?:' + secretName + ')$|^(?:headers|env)$', 'i');
// An unquoted header value has spaces and separators of its own: "Cookie: a=1; b=2".
const headerName = /^(?:authorization|cookies?)$/i;

// Where the string whose opening quote is at `from` ends, undefined if there is
// no quote, or Infinity if nothing closes it. It ends at the quote that closes it
// at its own escape level. With k backslashes before the opening quote, a run of
// r backslashes before a later quote closes it when r % (2k + 2) === k. So \" inside "…" and \\\" inside
// \"…\" stay in the value.
function stringEnd(text, from) {
  const open = /^(\\*)(["'])/.exec(text.slice(from, from + 256));
  if (!open) return;
  const [prefix, slashes, quote] = open;
  const level = slashes.length;
  let run = 0;
  for (let at = from + prefix.length; at < text.length; at++) {
    if (text[at] === '\\') { run++; continue; }
    if (text[at] === quote && run % (2 * level + 2) === level) return at + 1;
    run = 0;
  }
  return Infinity;
}

// Where the object or array that opens at `from` ends, or Infinity if nothing
// closes it. Brackets in its strings don't count.
function containerEnd(text, from) {
  const tokens = /\\*["']|[[\]{}]|\\+/g;
  tokens.lastIndex = from;
  let depth = 0;
  for (let token; (token = tokens.exec(text)?.[0]);) {
    if (/["']$/.test(token)) {
      tokens.lastIndex = stringEnd(text, tokens.lastIndex - token.length) ?? tokens.lastIndex;
    } else if (token === '[' || token === '{') depth++;
    else if ((token === ']' || token === '}') && --depth === 0) return tokens.lastIndex;
  }
  return Infinity;
}

// Where the value that starts at `from` ends.
function valueEnd(text, from, name) {
  // A pattern may already have replaced the value, as in "Authorization: Bearer …".
  if (text.startsWith('[redacted]', from)) return from + '[redacted]'.length;
  if (text[from] === '[' || text[from] === '{') return containerEnd(text, from);
  return stringEnd(text, from) ??
    from + (headerName.test(name) ? /^.*/ : /^[^\s,;&}\]]*/).exec(text.slice(from))[0].length;
}

// Replaces every secret in the text. `open` tells if the last one can go on in the
// next line: a 'key' file without its end, a 'name' without its value, or a
// 'value' with a bracket or quote that nothing closes.
function scrubText(text) {
  const marks = text.match(keyMarks);
  let open = marks?.at(-1).startsWith('-----BEGIN') ? 'key' : undefined;
  // Schemes first: otherwise "Authorization: Bearer x" would lose only "Bearer".
  for (const [pattern, replacement] of patterns) text = text.replace(pattern, replacement);
  let out = '';
  let last = 0;
  credential.lastIndex = 0;
  for (let match; (match = credential.exec(text));) {
    const from = credential.lastIndex;
    out += text.slice(last, from) + '[redacted]';
    last = credential.lastIndex = valueEnd(text, from, match[1]);
    if (from === text.length) open ??= 'name';
    else if (last === Infinity) open ??= 'value';
  }
  return { text: out + text.slice(last), open };
}

// The first line of an error, or a line of its stack trace.
const report = /^\s*(?:at\s|(?:\S*[:\])] )?(?:[A-Z]\w*)?(?:Error|Exception|Warning)\b)/;
const keyStart = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const base64 = /[A-Za-z0-9+/=]{40,}/g;
// A line that can be from the middle of a key file: one word, which can be quoted
// and joined with "+" as Node prints it, or a long run of base64.
const keyLine = new RegExp('^\\s*(?:\\S+(?:\\s\\+)?\\s*)?$|' + base64.source);

// Whether this line can't belong to the secret that the lines above it left open.
function endsSecret(line, open) {
  if (open === 'key') return keyStart.test(line) && !line.includes('-----END ');
  return report.test(line) || (open === 'value' && !line.trim());
}

// Redacts text that comes line by line. A secret can take several lines, such as a
// key file or a list of cookies, and each line alone looks harmless. So this keeps
// the lines together until the secret ends, within limits, and then calls `write`.
export function lineScrubber(write, maxLines, maxSize) {
  let held = [];
  let size = 0;
  let open;
  function flush() {
    const lines = held;
    // Without its end, the text may only have named a key, or the rest was lost.
    // Then drop what looks like one, and keep the lines after it: they may explain
    // a failure.
    const last = open === 'key' ? lines.findLastIndex(line => keyStart.test(line)) + 1 : lines.length;
    const rest = lines.slice(last);
    while (rest.length && keyLine.test(rest[0])) rest.shift();
    held = [];
    size = 0;
    open = undefined;
    write(scrubText(lines.slice(0, last).join('\n')).text);
    for (const line of rest) add(line.replace(base64, '[redacted]'));
  }
  function add(line) {
    while (open && endsSecret(line, open)) flush();
    held.push(line);
    size += line.length;
    open = scrubText(held.join('\n')).open;
    if (!open || held.length >= maxLines || size >= maxSize) flush();
  }
  return { add, end() { while (held.length) flush(); } };
}
const maxString = 4000;
const maxStackLines = 20;
const maxCauseDepth = 3;
const maxFailures = 3;
let failures = 0;
let disabled = false;

function scrubString(text) {
  const { text: out } = scrubText(String(text));
  return out.length > maxString ? out.slice(0, maxString - 3) + '...' : out;
}

const isErrorLike = value => value instanceof Error ||
  (value && typeof value === 'object' && typeof value.message === 'string' && typeof value.stack === 'string');

function scrubError(error, depth) {
  let name, message, code, stack, cause;
  try {
    name = error.name ?? 'Error';
    message = error.message ?? '';
    code = error.code;
    stack = typeof error.stack === 'string' ? error.stack : undefined;
    if (depth < maxCauseDepth) cause = error.cause;
  } catch {
    return { name: 'Error', message: scrubString(String(error)) };
  }
  const out = { name: scrubString(name), message: scrubString(message) };
  if (code !== undefined && code !== null) out.code = scrub(code, 1, new WeakSet());
  if (stack !== undefined) {
    out.stack = scrubString(stack).split(/\r?\n/).slice(0, maxStackLines).join('\n');
  }
  if (cause !== undefined && cause !== null) {
    out.cause = isErrorLike(cause) ? scrubError(cause, depth + 1) : scrub(cause, 1, new WeakSet());
  }
  return out;
}

function scrub(value, depth, seen) {
  if (typeof value === 'string') return scrubString(value);
  if (isErrorLike(value)) return scrubError(value, 0);
  if (value === null || value === undefined) return value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return String(value);
  if (typeof value !== 'object') return value;
  if (depth > 8) return '[truncated]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => scrub(item, depth + 1, seen));
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      out[key] = secretKeys.test(key) ? '[redacted]' : scrub(item, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function redact(value) {
  return scrub(value, 0, new WeakSet());
}

function activePath() {
  if (disabled) return;
  const path = process.env.DSH_ACP_LOG;
  return fullyQualified(path) ? path : undefined;
}

function write(level, event, fields) {
  const path = activePath();
  if (!path) return;
  try {
    const time = new Date().toISOString();
    const name = scrubString(String(event));
    const extra = fields && typeof fields === 'object' && !Array.isArray(fields) ? redact(fields) : {};
    const record = Object.assign({ time, pid: process.pid, level, event: name }, extra,
      { time, pid: process.pid, level, event: name });
    const line = JSON.stringify(record) + '\n';
    let size = 0;
    try {
      size = statSync(path).size;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    // Another process may rotate or hold the file at the same moment. A failed
    // rotation only means this line goes to the current file.
    if (size > log.maxBytes) {
      try { renameSync(path, path + '.1'); } catch { /* Keep appending. */ }
    }
    // The mode only applies when this process creates the file. The parent
    // folder is never created, so a mistyped path simply fails and is swallowed.
    appendFileSync(path, line, { mode: 0o600 });
    failures = 0;
  } catch {
    if (++failures >= maxFailures) disabled = true;
  }
}

export const log = {
  maxBytes: 5 * 1024 * 1024,
  get enabled() { return !!activePath(); },
  info(event, fields) { write('info', event, fields); },
  warn(event, fields) { write('warn', event, fields); },
  error(event, error, fields) {
    const extra = fields && typeof fields === 'object' && !Array.isArray(fields) ? { ...fields } : {};
    if (error !== undefined) extra.error = error;
    write('error', event, extra);
  },
};
