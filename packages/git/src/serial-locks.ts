/**
 * Run `work` once everything queued before it under `key` has finished, one
 * at a time in this process. A caller whose `signal` aborts while it waits
 * stops waiting at once, with the signal's reason, and its work never runs;
 * the queue goes on behind whatever is running (ADR 0383). Work already
 * running is the caller's to stop, through the same signal, and the caller
 * hears how it ended once it has: nothing it began is left under way.
 */
export async function inTurn<T>(input: {
  locks: Map<string, Promise<unknown>>;
  key: string;
  work: () => Promise<T>;
  signal?: AbortSignal;
}): Promise<T> {
  const { locks, key, signal } = input;
  signal?.throwIfAborted();
  let started = false;
  const run = () => {
    signal?.throwIfAborted();
    started = true;
    return input.work();
  };
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(run, run);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, settled);
  // The entry goes only once this turn is over, whoever stopped waiting.
  void settled.then(() => {
    if (locks.get(key) === settled) locks.delete(key);
  });
  if (!signal) return next;
  // A caller that stopped waiting leaves nothing to reject unobserved.
  next.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      if (!started) reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    next.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/**
 * At most `size` holders at once in this process, the rest waiting in
 * order (ADR 0383): what a server may spend on work nothing urgent waits
 * for, however many projects want it.
 */
export class Slots {
  private free: number;
  private readonly waiting: Array<() => void> = [];

  constructor(size: number) {
    this.free = size;
  }

  /** Wait for a slot; the answer gives it back, once. */
  async take(): Promise<() => void> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    let given = false;
    return () => {
      if (given) return;
      given = true;
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    };
  }

  /** Run `work` in a slot. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const give = await this.take();
    try {
      return await work();
    } finally {
      give();
    }
  }
}
