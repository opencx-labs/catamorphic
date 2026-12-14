import { LoaderCircle, MessageSquare, SquareTerminal } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatDockEntry } from "../../shared/chat.js";
import { desktopApi } from "../lib/desktop-api.js";
import { ipcErrorText } from "../lib/remote-workspace.js";
import { TerminalScreen } from "../screens/terminal-screen.js";
import { CopyButton } from "./copy-button.js";
import { ShortcutHint } from "./shortcut-hint.js";

type Terminal =
  | { state: "opening" }
  | { state: "open"; terminalId: string; tmuxSession?: string }
  | { state: "ended" }
  | { state: "failed"; message: string };

/**
 * A terminal chat's view (ADR 0390): Claude Code's own interface where the
 * transcript and composer would be, framed inside the chat. The chat's one
 * terminal (tmux around the CLI when it is installed) runs in the main
 * process; this view attaches while it is shown and lets go when it is
 * not, so hidden chats cost nothing and every window shows the same CLI.
 * Its controls live in the chat's header ({@link TerminalChatControls}).
 */
export function TerminalChatPane({
  projectId,
  entry,
  visible,
  tab,
  className,
  onTmuxSession,
  onEntryChange,
}: {
  projectId: string;
  entry: ChatDockEntry;
  /** Shown now: only a shown chat attaches a view. */
  visible: boolean;
  /**
   * Shown as a tab: the chat's controls float over its top strip, which
   * the terminal leaves to them, as the transcript does.
   */
  tab: boolean;
  className?: string;
  /** The tmux session keeping the CLI, once known (undefined without tmux). */
  onTmuxSession: (name: string | undefined) => void;
  onEntryChange: (entry: ChatDockEntry) => void;
}) {
  const sessionId = entry.sessionId;
  const [terminal, setTerminal] = useState<Terminal>({ state: "opening" });
  // Only the latest open answers: a view that went away ignores its own.
  const generation = useRef(0);
  const onTmuxSessionRef = useRef(onTmuxSession);
  onTmuxSessionRef.current = onTmuxSession;

  /** Attach to the chat's terminal, starting its CLI if it is not running. */
  const open = useCallback(
    (session: string) => {
      const mine = ++generation.current;
      setTerminal((current) =>
        current.state === "open" ? current : { state: "opening" },
      );
      // A chat imported from Claude Code comes into its terminal first;
      // one already held there is left as it is.
      desktopApi
        .terminalChatAdopt({ projectId, sessionId: session })
        .then(() =>
          desktopApi.terminalChatOpen({ projectId, sessionId: session }),
        )
        .then((opened) => {
          if (generation.current !== mine) return;
          setTerminal({ state: "open", ...opened });
          onTmuxSessionRef.current(opened.tmuxSession);
        })
        .catch((error: unknown) => {
          if (generation.current === mine)
            setTerminal({ state: "failed", message: ipcErrorText(error) });
        });
    },
    [projectId],
  );

  useEffect(() => {
    if (!sessionId || !visible || entry.terminalError) return;
    open(sessionId);
    return () => {
      generation.current += 1;
    };
  }, [open, sessionId, visible, entry.terminalError]);

  const failure =
    entry.terminalError ??
    (terminal.state === "failed" ? terminal.message : undefined);
  return (
    <div
      data-testid="terminal-chat"
      className={`flex min-h-0 flex-col px-2 pb-2 ${tab ? "pt-12" : "pt-2"} ${className ?? ""}`}
    >
      {/* One framed surface, its corners inside the chat's own. */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-bg-inset">
        {terminal.state === "open" && visible && !failure ? (
          <TerminalScreen
            key={terminal.terminalId}
            projectId={projectId}
            active={visible}
            attachSessionId={terminal.terminalId}
            redrawOnAttach
            onTitle={() => {}}
            onExit={() => {
              setTerminal({ state: "ended" });
              onTmuxSessionRef.current(undefined);
            }}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs text-fg-muted">
            {failure || terminal.state === "ended" ? (
              <>
                <SquareTerminal className="size-5 text-fg-faint" aria-hidden />
                <p
                  role={failure ? "alert" : undefined}
                  className="max-w-sm text-pretty"
                >
                  {failure ?? "Claude Code ended. Start it again to go on."}
                </p>
                <button
                  type="button"
                  className="button-secondary button-sm"
                  onClick={() => {
                    setTerminal({ state: "opening" });
                    if (entry.terminalError) {
                      // Clearing it tries again: a start, or this open.
                      const { terminalError: _error, ...rest } = entry;
                      onEntryChange(rest);
                    } else if (sessionId) open(sessionId);
                  }}
                >
                  {terminal.state === "ended" && !failure
                    ? "Start again"
                    : "Try again"}
                </button>
              </>
            ) : (
              <span className="flex items-center gap-2">
                <LoaderCircle
                  className="size-4 motion-safe:animate-spin"
                  aria-hidden
                />
                Starting Claude Code…
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * A terminal chat's header controls: the tmux session keeping its CLI
 * (hover to copy `tmux attach`), and the way back to the chat view.
 */
export function TerminalChatControls({
  projectId,
  entry,
  tmuxSession,
  onEntryChange,
}: {
  projectId: string;
  entry: ChatDockEntry;
  tmuxSession: string | undefined;
  onEntryChange: (entry: ChatDockEntry) => void;
}) {
  const [leaving, setLeaving] = useState(false);

  /** The chat goes on in Work's chat view; its terminal and tmux session end. */
  const continueInChat = async () => {
    setLeaving(true);
    try {
      if (entry.sessionId)
        await desktopApi.terminalChatRelease({
          projectId,
          sessionId: entry.sessionId,
        });
      const { terminal: _terminal, terminalError: _error, ...rest } = entry;
      onEntryChange(rest);
    } catch (error) {
      // The terminal still holds it: its view says why.
      onEntryChange({ ...entry, terminalError: ipcErrorText(error) });
    } finally {
      setLeaving(false);
    }
  };

  return (
    <span
      data-testid="terminal-chat-controls"
      className="flex items-center gap-0.5 rounded-lg border border-border bg-bg-raised p-0.5"
    >
      {tmuxSession && (
        <span
          data-copyable
          data-testid="terminal-chat-tmux"
          className="flex h-7 items-center gap-1 pl-2 pr-0.5 text-[11px] text-fg-muted"
        >
          <SquareTerminal className="size-3.5 text-fg-faint" aria-hidden />
          <span className="font-mono">
            {/* Its id's first part: tmux's own status line has it whole. */}
            {tmuxSession.slice(0, "work-".length + 8)}
          </span>
          <CopyButton
            value={`tmux attach -t ${tmuxSession}`}
            label="Copy tmux attach command"
          />
        </span>
      )}
      <ShortcutHint label="Continue in chat view (ends Claude Code here)">
        <button
          type="button"
          aria-label="Continue in chat view"
          data-testid="terminal-chat-to-chat-view"
          disabled={leaving}
          onClick={() => void continueInChat()}
          className="grid size-7 cursor-pointer place-items-center rounded-md text-fg-muted transition-colors duration-150 hover:bg-bg-overlay hover:text-fg disabled:cursor-default disabled:opacity-60"
        >
          {leaving ? (
            <LoaderCircle
              className="size-3.5 motion-safe:animate-spin"
              aria-hidden
            />
          ) : (
            <MessageSquare className="size-3.5" aria-hidden />
          )}
        </button>
      </ShortcutHint>
    </span>
  );
}
