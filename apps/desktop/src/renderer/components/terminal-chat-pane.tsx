import {
  Check,
  Copy,
  Layers,
  LoaderCircle,
  MessageSquare,
  SquareTerminal,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  type ChatDockEntry,
  terminalChatTmuxAttach,
} from "../../shared/chat.js";
import { desktopApi } from "../lib/desktop-api.js";
import { usePopoverDismiss } from "../lib/popover-dismiss.js";
import { ipcErrorText } from "../lib/remote-workspace.js";
import { TerminalScreen } from "../screens/terminal-screen.js";
import { ShortcutHint } from "./shortcut-hint.js";

type Terminal =
  | { state: "opening" }
  | { state: "open"; terminalId: string; tmuxSession?: string }
  | { state: "ended" }
  | { state: "failed"; message: string };

/**
 * A terminal chat's view (ADR 0391): its CLI's own interface where the
 * transcript and composer would be, framed inside the chat. The chat's one
 * terminal (tmux around the CLI when it is installed) runs in the main
 * process; this view attaches while it is shown and lets go when it is
 * not, so hidden chats cost nothing and every window shows the same CLI.
 * Its controls live in the chat's header ({@link ChatViewToggle}).
 */
export function TerminalChatPane({
  projectId,
  entry,
  cli,
  visible,
  tab,
  className,
  onTmuxSession,
  onEntryChange,
}: {
  projectId: string;
  entry: ChatDockEntry;
  /** The CLI it runs, by name ("Claude Code", "Codex"). */
  cli: string;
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
  const entryRef = useRef(entry);
  entryRef.current = entry;
  const onEntryChangeRef = useRef(onEntryChange);
  onEntryChangeRef.current = onEntryChange;

  /** Attach to the chat's terminal, starting its CLI if it is not running. */
  const open = useCallback(
    (session: string) => {
      const mine = ++generation.current;
      setTerminal((current) =>
        current.state === "open" ? current : { state: "opening" },
      );
      // A chat imported from its CLI comes into its terminal first;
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
      className={`flex min-h-0 flex-col ${tab ? "pt-11" : ""} ${className ?? ""}`}
    >
      {/* Flush under the header, as a terminal tab is. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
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
              // Work let the chat go (a Work turn went on with it, or it
              // was archived): it shows in the chat view again.
              if (sessionId)
                void desktopApi
                  .terminalChatHolds({ projectId, sessionId })
                  .then((held) => {
                    if (held) return;
                    const latest = entryRef.current;
                    if (latest.terminal !== true) return;
                    const {
                      terminal: _terminal,
                      terminalError: _error,
                      ...rest
                    } = latest;
                    onEntryChangeRef.current(rest);
                  })
                  .catch(() => undefined);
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
                  {failure ?? `${cli} ended. Start it again to go on.`}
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
                Starting {cli}…
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const HEADER_BUTTON =
  "grid size-7 cursor-pointer place-items-center rounded-md text-fg-muted transition-colors duration-150 hover:bg-bg-overlay hover:text-fg disabled:cursor-default disabled:opacity-60";

/**
 * The chat header's way between its two views (ADR 0391), always in the
 * same place: in the chat view, on into its CLI's own interface; in
 * the terminal, copy its `tmux attach` and back to the chat view.
 */
export function ChatViewToggle({
  projectId,
  entry,
  cli,
  tmuxSession,
  onOpenInTerminal,
  onEntryChange,
}: {
  projectId: string;
  entry: ChatDockEntry;
  /** The CLI it runs, by name ("Claude Code", "Codex"). */
  cli: string;
  tmuxSession: string | undefined;
  /** Offered only where the chat can run in a terminal. */
  onOpenInTerminal: (() => void) | undefined;
  onEntryChange: (entry: ChatDockEntry) => void;
}) {
  const [leaving, setLeaving] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(timer);
  }, [copied]);

  if (entry.terminal !== true)
    return onOpenInTerminal ? (
      <ShortcutHint label={`Continue in terminal (${cli} in tmux)`}>
        <button
          type="button"
          aria-label="Continue in terminal"
          data-testid="chat-to-terminal"
          className={HEADER_BUTTON}
          onClick={onOpenInTerminal}
        >
          <SquareTerminal className="size-3.5" aria-hidden />
        </button>
      </ShortcutHint>
    ) : null;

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

  const attach = tmuxSession ? terminalChatTmuxAttach(tmuxSession) : undefined;
  return (
    <>
      {attach && (
        <ShortcutHint label={copied ? "Copied" : `Copy “${attach}”`}>
          <button
            type="button"
            aria-label="Copy tmux attach command"
            data-testid="terminal-chat-copy-attach"
            className={HEADER_BUTTON}
            onClick={() =>
              void navigator.clipboard.writeText(attach).then(
                () => setCopied(true),
                () => {},
              )
            }
          >
            {copied ? (
              <Check className="size-3.5 text-success" aria-hidden />
            ) : (
              <Copy className="size-3.5" aria-hidden />
            )}
          </button>
        </ShortcutHint>
      )}
      <ShortcutHint label={`Continue in chat view (ends ${cli} here)`}>
        <button
          type="button"
          aria-label="Continue in chat view"
          data-testid="terminal-chat-to-chat-view"
          disabled={leaving}
          className={HEADER_BUTTON}
          onClick={() => void continueInChat()}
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
    </>
  );
}

/**
 * A terminal chat's chips (ADR 0239), folded into one header button: the
 * terminal keeps the chat's height, and what the chat holds opens as a
 * menu. The rail stays mounted while closed, so its handle and motion
 * state survive.
 */
export function TerminalChips({
  count,
  children,
}: {
  count: number;
  /** The chat's chip rail. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  usePopoverDismiss({
    open,
    within: [rootRef],
    onDismiss: () => setOpen(false),
    returnFocus: triggerRef,
  });
  return (
    <span ref={rootRef} className="relative">
      <ShortcutHint label="What this chat holds">
        <button
          ref={triggerRef}
          type="button"
          aria-label={`Chips: ${count}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={panelId}
          data-testid="terminal-chat-chips"
          onClick={() => setOpen((current) => !current)}
          className={`flex h-7 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-fg-muted transition-colors duration-150 hover:bg-bg-overlay hover:text-fg ${open ? "bg-bg-overlay text-fg" : ""}`}
        >
          <Layers className="size-3.5" aria-hidden />
          <span className="tabular-nums">{count}</span>
        </button>
      </ShortcutHint>
      <div
        id={panelId}
        role="dialog"
        aria-label="Chips"
        inert={open ? undefined : true}
        className={`absolute right-0 top-full z-30 mt-1.5 w-72 origin-top-right rounded-lg border border-border bg-bg-raised p-2 shadow-2xl transition-[opacity,translate,scale,visibility] duration-150 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:translate-none motion-reduce:scale-100 motion-reduce:duration-100 ${
          open
            ? "visible translate-y-0 scale-100 opacity-100"
            : "pointer-events-none invisible -translate-y-1 scale-[0.98] opacity-0"
        }`}
      >
        {children}
      </div>
    </span>
  );
}
