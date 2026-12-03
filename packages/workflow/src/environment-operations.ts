import type { TransitionCall } from "./workflow.js";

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
 * A run prepares a machine only when its workflow declared `caches:write`.
 * A cache's copy is made as the work that needs it is prepared (ADR 0372),
 * so there is no fill to ask for: preparing a machine makes its copies
 * again.
 */
export interface EnvironmentHostOperations {
  /**
   * Prepare one machine for an Environment before a chat needs it: its
   * image is built or pulled there, and each cache the Environment declares
   * is made there (restored from the host's store, or filled), every copy
   * behind the live revision made again. Answers at once with the
   * preparation; asking again joins it, and starts a failed one again.
   */
  prepareMachine: TransitionCall<
    {
      environment: string;
      /** The machine, by its id as Work's machine list reads. */
      machine: string;
      /** A revision Work published from main; the current one by default. */
      commit?: string;
    },
    { preparation: MachinePreparation }
  >;
}
