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
