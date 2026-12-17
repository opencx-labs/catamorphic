import type { RoutineSnapshot } from "../routines/types.js";

/** The host provides only this member's authorized records. */
export interface WatcherView {
  name: string;
  snapshot: RoutineSnapshot;
  threads: {
    id: string;
    turns: {
      id: string;
      prompt: string;
      reply: string;
      ts: string;
      decision?: string;
    }[];
  }[];
}

export interface WatcherWorkspaceProps {
  title: string;
  view: WatcherView;
}
