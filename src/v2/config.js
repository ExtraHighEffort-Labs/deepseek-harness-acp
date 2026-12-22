import { createHash } from 'node:crypto';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { RequestError } from '@agentclientprotocol/sdk';
import { MODEL } from '../harness.js';
import { fullyQualified } from '../input.js';
import { permissionChoices } from './permissions.js';

export const defaults = Object.freeze({
  model: MODEL, mode: 'default', thought_level: 'high', permissions: 'default', teamwork: false,
});

const fields = [
  ['model', 'Model', [[MODEL, 'DeepSeek V4.1 Flash'], ['deepseek-v4-pro', 'DeepSeek V4 Pro']]],
  ['mode', 'Mode', [['default', 'Default'], ['plan', 'Plan']]],
  ['thought_level', 'Reasoning', [['off', 'Off'], ['low', 'Low'], ['high', 'High'], ['max', 'Max']]],
  ['permissions', 'Harness permissions', permissionChoices],
];

export function configOptions(config, available) {
  const selectors = fields.flatMap(([configId, name, choices]) => {
    const permissions = configId === 'permissions';
    // T3 uses the "mode" category for entering and leaving plan mode.
    // Keep the sandbox separate so restoring a plan cannot restore a grant.
    if (permissions && available) {
      if (!available.length) return [];
      choices = choices.filter(([id]) => id === 'default' || available.includes(id));
    }
    return [{ configId, category: permissions ? '_permissions' : configId, name,
      type: 'select', currentValue: config[configId] ?? defaults[configId],
      options: choices.map(([value, name, description]) => ({ value, name, ...(description && { description }) })),
    }];
  });
  return [...selectors, {
    configId: 'teamwork', category: '_teamwork', name: 'Agent teamwork', type: 'boolean',
    description: 'Let Harness agents share a task board and work in this checkout. This can use more tokens.',
    currentValue: config.teamwork === true,
  }];
}

export function select(config, { type, configId, value }) {
  if (configId === 'teamwork' && type === 'boolean' && typeof value === 'boolean') {
    return { ...config, teamwork: value };
  }
  const field = fields.find(([id]) => id === configId);
  if (type !== 'id' || !field?.[2].some(([id]) => id === value)) {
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

// Other names get a similar one. A hash keeps two of them apart. The result doesn't
// depend on the order, because the session's history names these tools.
function nativeNames(names) {
  const similar = names.map(name => nativeName.test(name) ? name : name.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, ''));
  return names.map((name, i) => {
    const taken = similar.filter(other => other === similar[i]).length > 1;
    if (nativeName.test(name) || (nativeName.test(similar[i]) && !taken)) return similar[i];
    const hash = createHash('sha256').update(name).digest('hex').slice(0, 8);
    return (similar[i].slice(0, 23) || 'server') + '-' + hash;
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
    const name = names[i];
    if (type === 'stdio') {
      const { command, args = [], env } = server;
      if (!fullyQualified(command) || [command, ...args].some(s => s.includes('\0')) ||
          [command, cwd, ...args].some(hasTemplate)) invalid();
      return { name, entry: { transport: 'stdio', command, args, env: pairs(env), cwd } };
    }
    if (type === 'http') {
      const url = URL.parse(server.url);
      // Check what Harness gets: the parser drops tabs and line breaks from the client's text.
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
          hasTemplate(url.href)) invalid();
      return { name, entry: { transport: 'streamable-http', url: url.href, headers: pairs(server.headers, true) } };
    }
    invalid();
  });
}
