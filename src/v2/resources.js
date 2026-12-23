import { RequestError } from '@agentclientprotocol/sdk';

function setting(value, fallback, min = 0) {
  const n = Number(value);
  return /^\d+$/.test(value) && Number.isInteger(n) && n >= min && n <= 2_147_483_647 ? n : fallback;
}

// A slot covers cold startup only. Running workers never hold one while
// waiting for the model, an approval, or a child task.
export class WorkerStarts {
  #pending = new Set();
  #active = 0;
  #lastMs = null;
  #limit;

  constructor(env = process.env) {
    this.#limit = setting(env.DSH_ACP_MAX_STARTING_WORKERS, 3, 1);
  }

  stats() {
    return { startingWorkers: this.#active, waitingStarts: this.#pending.size,
      startupLimit: this.#limit, lastStartupMs: this.#lastMs };
  }

  async run(open, signal) {
    if (signal.aborted) throw RequestError.requestCancelled();
    if (this.#active >= this.#limit) {
      const slot = Promise.withResolvers();
      this.#pending.add(slot);
      const cancel = () => {
        if (this.#pending.delete(slot)) slot.reject(RequestError.requestCancelled());
      };
      signal.addEventListener('abort', cancel, { once: true });
      try { await slot.promise; } finally { signal.removeEventListener('abort', cancel); }
    } else this.#active++;
    try {
      if (signal.aborted) throw RequestError.requestCancelled();
      const start = performance.now();
      const result = await open();
      this.#lastMs = Math.round(performance.now() - start);
      return result;
    } finally {
      const [next] = this.#pending;
      if (next) {
        this.#pending.delete(next);
        next.resolve();
      } else this.#active--;
    }
  }
}

export const starts = new WorkerStarts();

// One budget per ACP connection. A new message may start immediately even
// when other sessions have used up all the space for waiting messages.
export class SessionResources {
  #waiting = 0;
  #count;
  #bytes;
  #timeout;
  #warm;
  #budget;
  #cached = 0;
  #idle = new Map();

  constructor(env = process.env) {
    this.#count = setting(env.DSH_ACP_QUEUE_LIMIT, 32, 1);
    this.#bytes = setting(env.DSH_ACP_QUEUE_BYTES, 64 * 1024 * 1024, 1);
    this.#timeout = setting(env.DSH_ACP_IDLE_TIMEOUT_MS, 300_000);
    this.#warm = setting(env.DSH_ACP_MAX_IDLE_WORKERS, 2);
    this.#budget = setting(env.DSH_ACP_MEMORY_BYTES, 128 * 1024 * 1024, 1);
  }

  stats() {
    return { ...starts.stats(), idleWorkers: this.#idle.size, queuedBytes: this.#waiting,
      cachedBytes: this.#cached, budgetBytes: this.#budget, adapterRssBytes: process.memoryUsage.rss() };
  }

  reserve(count, bytes) {
    if (count >= this.#count || this.#waiting + bytes > Math.min(this.#bytes, this.#budget)) {
      throw RequestError.invalidRequest({ retryable: true },
        'Prompt queue full. Wait for a turn to finish and retry this submission.');
    }
    this.#waiting += bytes;
    this.#trim();
  }

  release(bytes) { this.#waiting -= bytes; }

  active(session) {
    const entry = this.#idle.get(session);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.#cached -= entry.bytes;
    this.#idle.delete(session);
  }

  // Map insertion order puts the least recently used worker first. The
  // session retains its index claim and checks eligibility again on expiry.
  idle(session) {
    if (this.#idle.has(session)) return;
    const timer = this.#timeout ? setTimeout(() => this.#expire(session), this.#timeout).unref() : undefined;
    const bytes = session.cachedBytes ?? 0;
    this.#idle.set(session, { timer, bytes });
    this.#cached += bytes;
    this.#trim();
  }

  #trim() {
    while (this.#idle.size && (this.#idle.size > this.#warm || this.#cached + this.#waiting > this.#budget)) {
      this.#expire(this.#idle.keys().next().value);
    }
  }

  #expire(session) {
    this.active(session);
    session.suspend();
  }
}
