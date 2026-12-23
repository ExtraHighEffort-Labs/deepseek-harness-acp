import { stop } from '../turn.js';

export const linkRecord = 'plugin:deepseek-harness-acp/links';

// Store presentation fields in the native log with the message. Opaque
// client metadata, icon URLs and transport settings never enter this record.
export function linkDisplay(block) {
  const fields = {};
  for (const key of ['title', 'description', 'mimeType']) {
    if (typeof block?.[key] === 'string' && block[key].length <= 4096) fields[key] = block[key];
  }
  if (Number.isSafeInteger(block?.size) && block.size >= 0) fields.size = block.size;
  const annotations = block?.annotations;
  if (annotations) {
    const { audience, lastModified, priority } = annotations;
    const safe = {};
    if (Array.isArray(audience) && audience.length <= 2 &&
        audience.every(role => role === 'assistant' || role === 'user')) safe.audience = audience;
    if (typeof lastModified === 'string' && lastModified.length <= 64) safe.lastModified = lastModified;
    if (Number.isFinite(priority) && priority >= 0 && priority <= 1) safe.priority = priority;
    if (Object.keys(safe).length) fields.annotations = safe;
  }
  return fields;
}

export function linkDetails(blocks) {
  const result = [];
  let remaining = 64 * 1024;
  for (const [position, block] of blocks.entries()) {
    if (block.type !== 'resource_link') continue;
    const display = linkDisplay(block);
    if (!Object.keys(display).length) continue;
    const pair = [position, display];
    remaining -= Buffer.byteLength(JSON.stringify(pair)) + 1;
    if (remaining < 0) break;
    result.push(pair);
  }
  return result;
}

export function savedLinks(log, pluginRecordOf) {
  const result = new Map();
  for (const event of log) {
    if (event.type !== linkRecord) continue;
    const { messageId, fields } = pluginRecordOf(event)?.data ?? {};
    if (typeof messageId === 'string' && Array.isArray(fields)) result.set(messageId, fields);
  }
  return result;
}

export function applyLinks(content, fields) {
  for (const pair of fields ?? []) {
    if (!Array.isArray(pair) || !Number.isSafeInteger(pair[0])) continue;
    const block = content[pair[0]];
    if (block?.type === 'resource_link') Object.assign(block, linkDisplay(pair[1]));
  }
  return content;
}

// Never reproduce a provider's raw error details in a snapshot or archive.
export function outcome(reason) {
  try { return stop(reason); } catch { return 'error'; }
}
