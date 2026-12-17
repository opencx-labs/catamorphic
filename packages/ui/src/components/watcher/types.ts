import type { RoutineCommand, RoutineSnapshot } from "../routines/types.js";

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
      decision?: "pending" | "confirmed" | "dismissed" | "expired";
    }[];
  }[];
  channels: { id: string; name: string; allowed: boolean }[];
  activity: {
    id: string;
    channel: string;
    text: string;
    ts: string;
    kind: "message" | "notification" | "reply";
    thread?: string;
  }[];
  sample?: boolean;
}
export type WatcherAction =
  | { action: "ask"; text: string; thread?: string }
  | { action: "decide"; event: string; accept: boolean }
  | { action: "post"; channel: string; text: string }
  | { action: "access"; channel: string; allowed: boolean }
  | { action: "routine"; command: RoutineCommand };
export interface WatcherWorkspaceProps {
  title: string;
  view: WatcherView;
  onAction: (command: WatcherAction) => Promise<WatcherView>;
  examples: string[];
  profiles?: { id: string; name: string }[];
  onProfile?: (id: string) => void;
}
