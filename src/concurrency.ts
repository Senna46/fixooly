// Concurrency control utilities for Fixooly daemon.
// ConcurrencyLimiter restricts the number of concurrent async operations
// using a semaphore pattern. KeyedMutex provides per-key mutual exclusion
// for serializing access to shared resources (e.g. git operations that
// write a repo's shared .git directory).
// Limitations: Single-process only; relies on JavaScript's single-threaded
//   event loop for atomicity of synchronous sections.

// ============================================================
// ConcurrencyLimiter: semaphore-based task pool
// ============================================================

// Limits the number of concurrently running async tasks.
// Tasks beyond the limit queue up and start as earlier tasks complete.
export class ConcurrencyLimiter {
  private running = 0;
  private readonly limit: number;
  private waitQueue: Array<() => void> = [];

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
  }

  // Run an async function within the concurrency limit. If all slots are
  // occupied, the call blocks until a slot becomes available.
  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.running < this.limit) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
  }

  private release(): void {
    const next = this.waitQueue.shift();
    if (next) {
      // Hand the slot directly to the next waiter (running count stays the same)
      next();
    } else {
      this.running--;
    }
  }
}

// ============================================================
// KeyedMutex: per-key mutual exclusion
// ============================================================

// Guarantees that only one task runs for a given key at a time.
// Other tasks for the same key queue and wait in FIFO order.
// Different keys run concurrently without interference.
export class KeyedMutex {
  private locks = new Map<string, Promise<void>>();

  // Execute fn while holding an exclusive lock for the given key.
  // Concurrent calls with the same key are serialized; calls with
  // different keys run in parallel.
  async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    // Chain onto any existing lock for this key so callers serialize.
    const previous = this.locks.get(key) ?? Promise.resolve();
    let releaseFn!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseFn = resolve;
    });
    // Replace the lock before awaiting so subsequent callers chain onto us.
    this.locks.set(key, current);

    await previous;
    try {
      return await fn();
    } finally {
      // Only clean up if no later caller has chained onto us.
      if (this.locks.get(key) === current) {
        this.locks.delete(key);
      }
      releaseFn();
    }
  }
}
