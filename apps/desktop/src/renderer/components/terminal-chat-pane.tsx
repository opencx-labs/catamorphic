import { LoaderCircle, SquareTerminal } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatDockEntry } from "../../shared/chat.js";
import { desktopApi } from "../lib/desktop-api.js";
import { ipcErrorText } from "../lib/remote-workspace.js";
import { TerminalScreen } from "../screens/terminal-screen.js";
import { CopyButton } from "./copy-button.js";
import { PendingButton } from "./pending-button.js";

type Terminal =
  | { state: "opening" }
  | { state: "open"; terminalId: string; tmuxSession?: string }
  | { state: "ended" }
  | { state: "failed"; message: string };

/**
 * A terminal chat's view (ADR 0390): Claude Code's own interface where the
 * transcript and composer would be. The chat's one terminal (tmux around
 * the CLI when it is installed) runs in the main process; this view
 * attaches while it is shown and lets go when it is not, so hidden chats
 * cost nothing and every window shows the same CLI.
 */
export function TerminalChatPane({
  projectId,
  entry,
  visible,
  className,
  onEntryChange,
}: {
  projectId: string;
  entry: ChatDockEntry;
  /** Shown now: only a shown chat attaches a view. */
  visible: boolean;
  className?: string;
  onEntryChange: (entry: ChatDockEntry) => void;
}) {
  const sessionId = entry.sessionId;
  const [terminal, setTerminal] = useState<Terminal>({ state: "opening" });
  const [leaving, setLeaving] = useState(false);
  // Only the latest open answers: a view that went away ignores its own.
  const generation = useRef(0);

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
          if (generation.current === mine)
            setTerminal({ state: "open", ...opened });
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

  /** The chat goes on in Work's chat view; its terminal and tmux session end. */
  const continueInChat = async () => {
    setLeaving(true);
    try {
      if (sessionId)
        await desktopApi.terminalChatRelease({ projectId, sessionId });
      const { terminal: _terminal, terminalError: _error, ...rest } = entry;
      onEntryChange(rest);
    } catch (error) {
      setTerminal({ state: "failed", message: ipcErrorText(error) });
    } finally {
      setLeaving(false);
    }
  };

  const failure =
    entry.terminalError ??
    (terminal.state === "failed" ? terminal.message : undefined);
  return (
    <div
      data-testid="terminal-chat"
      className={`relative flex min-h-0 flex-col ${className ?? ""}`}
    >
      <div
        data-testid="terminal-chat-bar"
        className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-3 text-[11px] text-fg-muted"
      >
        <SquareTerminal className="size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">
          {terminal.state === "open" && terminal.tmuxSession ? (
            <>
              Claude Code in tmux{" "}
              <span className="font-mono text-fg">{terminal.tmuxSession}</span>
            </>
          ) : (
            "Claude Code"
          )}
        </span>
        {terminal.state === "open" && terminal.tmuxSession && (
          <CopyButton
            value={`tmux attach -t ${terminal.tmuxSession}`}
            label="Copy tmux attach command"
          />
        )}
        <PendingButton
          type="button"
          pending={leaving}
          data-testid="terminal-chat-to-chat-view"
          className="button-ghost button-sm ml-auto"
          onClick={() => void continueInChat()}
        >
          Chat view
        </PendingButton>
      </div>
      {terminal.state === "open" && visible && !failure ? (
        <div className="min-h-0 flex-1 px-2 pt-2">
          <TerminalScreen
            key={terminal.terminalId}
            projectId={projectId}
            active={visible}
            attachSessionId={terminal.terminalId}
            redrawOnAttach
            onTitle={() => {}}
            onExit={() => setTerminal({ state: "ended" })}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs text-fg-muted">
          {failure || terminal.state === "ended" ? (
            <>
              <SquareTerminal className="size-5 text-fg-faint" aria-hidden />
              <p role={failure ? "alert" : undefined} className="max-w-sm">
                {failure ?? "Claude Code ended. Start it again to go on."}
              </p>
              <div className="flex items-center gap-2">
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
              </div>
            </>
          ) : (
            <span className="flex items-center gap-2">
              <LoaderCircle className="size-4 animate-spin" aria-hidden />
              Starting Claude Code…
            </span>
          )}
        </div>
      )}
    </div>
  );
}
