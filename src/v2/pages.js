import { RequestError } from '@agentclientprotocol/sdk';

export const historyKey = 'deepseek-harness-acp/history';

// A cursor identifies the start of the oldest turn already returned. Appends
// after that turn cannot change the next page.
export function pageRequest(id, options) {
  const invalid = () => RequestError.invalidParams(undefined, 'Invalid history limit or cursor.');
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalid();
  const { limit = 20, cursor } = options;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw invalid();
  if (cursor == null) return { limit };
  try {
    if (typeof cursor !== 'string' || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid();
    const [owner, before] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (owner === id && Number.isSafeInteger(before) && before > 0) return { limit, before };
  } catch { /* Invalid opaque cursor. */ }
  throw invalid();
}

export async function readPage(session, sessionId, { limit, before }) {
  const end = before ?? session.seq;
  if (before !== undefined && (end >= session.seq ||
      (await session.readEvents(end, end + 1))[0]?.type !== 'turn/start')) return { invalid: true };
  const chunks = [];
  let count = 0, start = 0, hasMessage = false;
  for (let to = end; to > 0;) {
    const from = Math.max(0, to - 128);
    const events = await session.readEvents(from, to);
    chunks.push(events);
    for (let i = events.length - 1; i >= 0; --i) {
      const e = events[i];
      if (e.type === 'user/message' && e.data.source?.kind === 'user' &&
          (!e.surfaceOp || e.surfaceOp === 'append')) hasMessage = true;
      if (e.type !== 'turn/start' || !hasMessage) continue;
      if (count === limit) {
        const nextCursor = Buffer.from(JSON.stringify([sessionId, start])).toString('base64url');
        return { log: chunks.reverse().flat().slice(start - from), page: { count, nextCursor } };
      }
      start = e.seq;
      count++;
      hasMessage = false;
    }
    to = from;
  }
  return { log: chunks.reverse().flat(), page: { count } };
}
