export const intervals = [5, 10, 15, 30, 60] as const;

/** The host supplies the checks and routines this operator can access. */
export interface RoutineSnapshot {
  checks: {
    id: string;
    label: string;
    description: string;
    routed?: boolean;
  }[];
  routines: {
    id: string;
    revision: number;
    name: string;
    check: string;
    route?: { source: string; destination: string; topic: string };
    createdAt?: string;
    threadId?: string | null;
    instructions: string;
    everyMinutes: (typeof intervals)[number];
    expiresAt: string | null;
    status: "active" | "paused" | "stopped" | "expired";
    nextRunAt: string | null;
    memory: string;
    skill: string;
    proposedSkill: string | null;
    canReview: boolean;
    runs: {
      id: string;
      status: "queued" | "running" | "completed" | "failed" | "canceled";
      createdAt: string;
      startedAt: string | null;
      completedAt: string | null;
      summary: string | null;
    }[];
  }[];
}

export type Routine = RoutineSnapshot["routines"][number];
type Target = Pick<Routine, "id" | "revision">;
type Settings = Pick<
  Routine,
  "name" | "instructions" | "everyMinutes" | "expiresAt"
>;

export type RoutineCommand =
  | ({ action: "create"; check: string } & Settings)
  | ({ action: "edit" } & Target & Settings)
  | ({
      action: "pause" | "resume" | "stop" | "run" | "approve" | "reject";
    } & Target)
  | ({ action: "memory" | "propose"; text: string } & Target);

export interface RoutinesPanelProps {
  snapshot: RoutineSnapshot;
  channelName?: (id: string) => string;
  /** Resolve after refreshing snapshot. Reject with a user-facing error. */
  onCommand: (command: RoutineCommand) => Promise<void>;
}
