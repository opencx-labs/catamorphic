/**
 * What a machine holds under one label (ADR 0373): the sandboxes that
 * carry it, a create carrying it still running here, or nothing, which is
 * final: once said, this machine refuses every later create carrying the
 * label, so nothing with it can land after the answer.
 */
export type SandboxesByLabel =
  | { kind: "sandboxes"; sandboxIds: string[] }
  | { kind: "creating" }
  | { kind: "none" };

/**
 * The only labels a machine is asked about and closes (ADR 0373): each
 * names one sandbox's maker, never something many sandboxes share (a
 * project, a purpose, a machine), which would refuse every create there.
 */
export const SANDBOX_LOOKUP_KEYS = [
  "allocationId",
  "allocationCreate",
  "fill",
] as const;

export type SandboxLookupKey = (typeof SANDBOX_LOOKUP_KEYS)[number];

export function isSandboxLookupKey(key: string): key is SandboxLookupKey {
  return SANDBOX_LOOKUP_KEYS.some((known) => known === key);
}

/** One label, as a lookup asks for it. */
export interface SandboxLabel {
  key: SandboxLookupKey;
  value: string;
}

/**
 * The label every sandbox an Allocation makes for itself carries (ADR
 * 0373), and only those: never a sandbox made for it by something else (a
 * cache fill's own sandbox is labelled `fillFor`).
 */
export const ALLOCATION_LABEL = "allocationId" satisfies SandboxLookupKey;

/**
 * The label of one create attempt of an Allocation's sandbox (ADR 0373):
 * `<allocation id>/<attempt>`. An active Allocation whose create was lost
 * asks about that attempt alone, so closing it leaves the next attempt free.
 */
export const ALLOCATION_CREATE_LABEL =
  "allocationCreate" satisfies SandboxLookupKey;

/** The value of {@link ALLOCATION_CREATE_LABEL} for one attempt. */
export function allocationCreateLabel(args: {
  allocationId: string;
  attempt: number;
}): string {
  return `${args.allocationId}/${args.attempt}`;
}

/** A create carried a label this machine already answered `none` for. */
export class SandboxLabelClosedError extends Error {
  constructor(label: { key: string; value: string }) {
    super(
      `This machine already said it holds no sandbox labelled ${label.key}=${label.value}; a create for it is refused`,
    );
    this.name = "SandboxLabelClosedError";
  }
}

/**
 * How long a closed label is remembered. A create sent before the answer
 * waits in the operations queue at most until its expiry (35 minutes for
 * one that builds an image) and is never delivered after it (ADR 0207), and
 * a local create is running before it can be asked about; a day is ample.
 */
const CLOSED_FOR_MS = 24 * 60 * 60_000;

function pairOf(label: { key: string; value: string }): string {
  return JSON.stringify([label.key, label.value]);
}

/**
 * One provider's creates, by label (ADR 0373). A provider calls
 * {@link begin} synchronously as the first thing a create does, and answers
 * a lookup through {@link answer}. Both run on this process's one thread,
 * so one of them is always first: a create that began is `creating`, and a
 * label answered `none` refuses every create that begins after.
 *
 * Replica memory (ADR 0193): this process's creates in flight and the
 * labels it closed. Lost with the process, which is safe: a new process is
 * a new executor lease, whose queue never delivers what the old lease was
 * sent, and a create of the dead process is no longer running. A closed
 * label is forgotten after a day, when no create sent before it can still
 * arrive.
 */
export class SandboxLabelLedger {
  private readonly running = new Map<string, number>();
  private readonly closed = new Map<string, number>();

  private readonly now: () => number;

  constructor(args: { now?: () => number } = {}) {
    this.now = args.now ?? Date.now;
  }

  /**
   * A create with these labels starts. Throws
   * {@link SandboxLabelClosedError} when any was answered `none`; otherwise
   * answers the function that ends it, called once whatever the create did
   * (after a failed create has removed what it made). Only the labels a
   * machine can be asked about are tracked.
   */
  begin(args: {
    labels: Readonly<Record<string, string>> | undefined;
  }): () => void {
    this.forget();
    const entries = Object.entries(args.labels ?? {})
      .filter(([key]) => isSandboxLookupKey(key))
      .map(([key, value]) => ({ key, value }));
    for (const label of entries)
      if (this.closed.has(pairOf(label)))
        throw new SandboxLabelClosedError(label);
    const pairs = entries.map(pairOf);
    for (const pair of pairs)
      this.running.set(pair, (this.running.get(pair) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      for (const pair of pairs) {
        const left = (this.running.get(pair) ?? 1) - 1;
        if (left > 0) this.running.set(pair, left);
        else this.running.delete(pair);
      }
    };
  }

  /**
   * What this machine holds under `label`. `creating` while a create with
   * it runs here. Otherwise the label is closed before `find` reads the
   * backend, so a create that begins meanwhile is refused, and what `find`
   * answers is all there will ever be: those sandboxes, or `none`.
   */
  async answer(args: {
    label: SandboxLabel;
    find: (label: SandboxLabel) => Promise<string[]>;
  }): Promise<SandboxesByLabel> {
    // Typed callers cannot ask otherwise; a forwarded one is refused here.
    if (!isSandboxLookupKey(args.label.key))
      throw new Error(
        `A machine is asked only about ${SANDBOX_LOOKUP_KEYS.join(", ")}`,
      );
    this.forget();
    const pair = pairOf(args.label);
    if (this.running.has(pair)) return { kind: "creating" };
    this.closed.set(pair, this.now());
    const sandboxIds = await args.find(args.label);
    return sandboxIds.length > 0
      ? { kind: "sandboxes", sandboxIds }
      : { kind: "none" };
  }

  private forget(): void {
    const before = this.now() - CLOSED_FOR_MS;
    for (const [pair, at] of this.closed)
      if (at < before) this.closed.delete(pair);
  }
}
