import { createHash } from 'node:crypto';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { RequestError } from '@agentclientprotocol/sdk';
import { MODEL } from '../harness.js';
import { fullyQualified } from '../input.js';
import { permissionChoices } from './permissions.js';

export const commands = [
  { type: 'command', name: 'status', description: 'Show current session settings' },
  { type: 'command', name: 'model', description: 'Refresh models or select a model by ID' },
  { type: 'command', name: 'skills', description: 'List user-invocable Harness skills' },
  { type: 'command', name: 'compact', description: 'Compact session history (may use model tokens)' },
  { type: 'command', name: 'plan', description: 'Enter plan mode or use /plan default to leave' },
  { type: 'command', name: 'search', description: 'Find text in conversations in this workspace' },
  { type: 'command', name: 'result', description: 'List saved tool results or read one by sequence and optional offset' },
  { type: 'command', name: 'workspace', description: 'Inspect, save, restore or clear extra workspace folders' },
];

export const defaults = Object.freeze({
  model: MODEL, mode: 'default', thought_level: 'high', permissions: 'default', teamwork: false,
  auto_compact: 'off', history_search: false,
});

const fields = [
  ['model', 'Model', [[MODEL, 'DeepSeek V4.1 Flash'], ['deepseek-v4-pro', 'DeepSeek V4 Pro']]],
  ['mode', 'Mode', [['default', 'Default'], ['plan', 'Plan']]],
  ['thought_level', 'Reasoning', [['off', 'Off'], ['low', 'Low'], ['high', 'High'], ['max', 'Max']]],
  ['permissions', 'Harness permissions', permissionChoices],
  ['auto_compact', 'Auto-compact context', [['off', 'Off'], ...['1', '50', '70', '85', '90'].map(value =>
    [value, value + '% of context (uses model tokens)'])]],
];

export function configOptions(config, available, models = []) {
  const selectors = fields.flatMap(([configId, name, choices]) => {
    if (configId === 'model') {
      const known = new Set(choices.map(([id]) => id));
      choices = [...choices, ...models.filter(id => !known.has(id)).map(id => [id, id])];
    }
    const permissions = configId === 'permissions';
    // T3 uses the "mode" category for entering and leaving plan mode.
    // Keep the sandbox separate so restoring a plan cannot restore a grant.
    if (permissions && available) {
      if (!available.length) return [];
      choices = choices.filter(([id]) => id === 'default' || available.includes(id));
    }
    return [{ configId, category: permissions ? '_permissions' : configId === 'auto_compact' ? '_context' : configId, name,
      type: 'select', currentValue: config[configId] ?? defaults[configId],
      options: choices.map(([value, name, description]) => ({ value, name, ...(description && { description }) })),
    }];
  });
  return [...selectors, {
    configId: 'teamwork', category: '_teamwork', name: 'Agent teamwork', type: 'boolean',
    description: 'Let Harness agents share a task board and work in this checkout. This can use more tokens.',
    currentValue: config.teamwork === true,
  }, {
    configId: 'history_search', category: '_history', name: 'Search previous conversations', type: 'boolean',
    description: 'Allow the lead agent to search earlier ACP conversations in this workspace.',
    currentValue: config.history_search === true,
  }];
}

export function select(config, { type, configId, value }, models = []) {
  if (['teamwork', 'history_search'].includes(configId) && type === 'boolean' && typeof value === 'boolean') {
    return { ...config, [configId]: value };
  }
  const field = fields.find(([id]) => id === configId);
  const discovered = configId === 'model' && models.includes(value);
  if (type !== 'id' || (!discovered && !field?.[2].some(([id]) => id === value))) {
    throw RequestError.invalidParams(undefined, 'Unknown session setting or value.');
  }
  return { ...config, [configId]: value };
}

function invalid() {
  throw RequestError.invalidParams(undefined, 'Invalid or unsupported MCP server configuration.');
}

// Harness puts a saved credential in place of such a template, in any setting of
// a server. A client must not get at one that way.
const hasTemplate = value => value.includes('$' + '{credential:');

function pairs(entries = [], http = false) {
  const keys = new Set();
  const values = Object.create(null);
  for (const { name, value } of entries) {
    const key = http || process.platform === 'win32' ? name.toLowerCase() : name;
    if (!name || /[=\0]/.test(name) || keys.has(key) || value.includes('\0') || hasTemplate(value)) invalid();
    if (http) {
      try { validateHeaderName(name); validateHeaderValue(name, value); } catch { invalid(); }
    }
    keys.add(key);
    values[name] = value;
  }
  return values;
}

// Harness puts a server's name in the name of each of its tools, so it takes only this form.
const nativeName = /^[\w-]{1,32}$/;

const digest = name => createHash('sha256').update(name).digest('hex');

// Choose a readable default independently of the order in a new server list.
function nativeNames(names) {
  const similar = names.map(name => nativeName.test(name) ? name : name.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, ''));
  const counts = new Map();
  for (const name of similar) counts.set(name, (counts.get(name) ?? 0) + 1);
  return names.map((name, i) => {
    const original = digest(name);
    const short = nativeName.test(similar[i]) ? similar[i] : undefined;
    const fallback = (similar[i].slice(0, 23) || 'server') + '-' + original.slice(0, 8);
    const preferred = nativeName.test(name) || (short && counts.get(short) === 1) ? short : fallback;
    return { name: preferred, original, short, fallback };
  });
}

// An alias in an old tool call must never move to a different client name,
// even if the first server is absent for several resumes. Only hashes persist.
export function bindServers(servers, bindings) {
  const taken = new Set(bindings.values());
  return servers.map(server => {
    const { original, short, fallback, entry } = server;
    const prior = bindings.get(original);
    const name = prior
      ? [short, fallback].find(candidate => candidate && digest(candidate) === prior)
      : [server.name, fallback].find(candidate => candidate && !taken.has(digest(candidate)));
    if (!name) throw RequestError.invalidParams(undefined, 'Conflicting MCP server names. Choose distinct names.');
    const alias = digest(name);
    bindings.set(original, alias);
    taken.add(alias);
    return { name, entry };
  });
}

// Keep these objects in this connection and its private worker only. In
// particular env and headers never belong in argv, the session index or ACP.
export function mcpEntries(servers = [], cwd) {
  const names = nativeNames(servers.map(server => server.name));
  const seen = new Set();
  return servers.map((server, i) => {
    const { type } = server;
    if (!server.name.trim() || seen.has(server.name) || /[\0\r\n]/.test(server.name)) invalid();
    seen.add(server.name);
    if (type === 'stdio') {
      const { command, args = [], env } = server;
      if (!fullyQualified(command) || [command, ...args].some(s => s.includes('\0')) ||
          [command, cwd, ...args].some(hasTemplate)) invalid();
      return { ...names[i], entry: { transport: 'stdio', command, args, env: pairs(env), cwd } };
    }
    if (type === 'http') {
      const url = URL.parse(server.url);
      // Check what Harness gets: the parser drops tabs and line breaks from the client's text.
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
          hasTemplate(url.href)) invalid();
      return { ...names[i], entry: { transport: 'streamable-http', url: url.href, headers: pairs(server.headers, true) } };
    }
    invalid();
  });
}
