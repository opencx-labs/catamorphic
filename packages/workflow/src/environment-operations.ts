import type { TransitionCall } from "./workflow.js";

/** One fill of an Environment cache on one machine (ADR 0334). */
export interface CacheFill {
  id: string;
  environment: string;
  cache: string;
  /** The machine whose copy it fills; null until it is placed. */
  machine: string | null;
  status: "queued" | "running" | "succeeded" | "failed" | "evicted";
  /** `prepare`: queued to prepare its machine for the Environment. */
  reason: "requested" | "first-use" | "prepare";
  /**
   * The copy came from the host's cache store: what a trusted fill of
   * `commit` saved, restored instead of running the fill command.
   */
  restored: boolean;
  /** The published revision it fills from; null fills the current one. */
  commit: string | null;
  generation: number | null;
  attempts: number;
  sizeBytes: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  lastUsedAt: string | null;
}

/** One machine's preparation for one Environment. */
export interface MachinePreparation {
  id: string;
  project: string;
  environment: string;
  machine: string;
  /**
   * `succeeded`: the Environment's image is on the machine and each cache
   * it declares has a copy there. `failed`: see `error`; ask again.
   */
  status: "queued" | "running" | "succeeded" | "failed";
  /** The published revision it prepared from; null until it starts. */
  commit: string | null;
  caches: string[];
  imageAt: string | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

/**
 * The project's Environments (ADR 0334), caller-bound like every host call.
 * A run fills a cache or prepares a machine only when its workflow declared
 * `caches:write`.
 */
export interface EnvironmentHostOperations {
  /**
   * Fill an Environment cache with the command it declares, in a fresh
   * sandbox holding a revision published from main: on `machine` when one
   * is named, else on every machine holding a copy or being prepared for
   * the Environment, or on one when none does. Fills of one cache on one
   * machine never overlap; a request while one waits joins it. Answers at
   * once with the fills it queued; each publishes its cache only when it
   * succeeds. Where the host has a cache store, a fill restores what a
   * trusted fill of that revision saved instead of running the command.
   */
  fillCache: TransitionCall<
    {
      environment: string;
      cache: string;
      /** A revision Work published from main; the current one by default. */
      commit?: string;
      /** One machine, by its id as a fill's `machine` reads. */
      machine?: string;
      idempotencyKey: string;
    },
    { fills: CacheFill[] }
  >;
  /**
   * Prepare one machine for an Environment before a chat needs it: its
   * image is built or pulled there, and each cache the Environment declares
   * is filled there. Answers at once with the preparation; asking again
   * joins it, and starts a failed one again.
   */
  prepareMachine: TransitionCall<
    {
      environment: string;
      /** The machine, by its id as a fill's `machine` reads. */
      machine: string;
      /** A revision Work published from main; the current one by default. */
      commit?: string;
    },
    { preparation: MachinePreparation }
  >;
}
