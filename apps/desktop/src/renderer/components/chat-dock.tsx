import { sessionPullRequests } from "@catamorphic/agent-protocol";
import {
  type AgentAttachment,
  type AgentChatAttachment,
  type AgentTextAttachment,
  ATTACHMENT_MARKER,
  type InputSource,
  type Item,
  type JsonObject,
  messageWithAttachmentNames,
  QUESTIONS_DISMISSED_MESSAGE,
  type RuntimeRequestResponse,
  type SessionState,
  type UserMessageItem,
  useAcknowledgeAgentSessionAttention,
  useAgentCatalog,
  useAgentChat,
  useEnvironments,
  useSetAgentSessionMetadata,
  useWatchers,
} from "@catamorphic/react";
import { AgentEnvironmentControl } from "@catamorphic/ui";
import { PROJECT_APPS_DIR } from "@catamorphic/workflow/project-layout";
import { useQuery } from "@tanstack/react-query";
import {
  Archive,
  ArrowUp,
  Bot,
  Box,
  CircleDot,
  Columns2,
  Cpu,
  Gauge,
  Ghost,
  GitFork,
  Hourglass,
  Laptop,
  LoaderCircle,
  Maximize2,
  Minus,
  Paperclip,
  PictureInPicture2,
  Server,
  ShieldCheck,
  Sparkles,
  Square,
  SquareTerminal,
  X,
} from "lucide-react";
import {
  type ClipboardEvent,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { normalizePrefs } from "../../shared/app-prefs.js";
import { chatBookmarkUrl } from "../../shared/bookmark-target.js";
import {
  agentRunsInTerminal,
  type ChatDockProps,
  type McpAppRef,
  terminalChatCli,
} from "../../shared/chat.js";
import {
  modifiersForMode,
  type OpenMode,
  type OpenModifiers,
} from "../../shared/open-mode.js";
import { paletteCountsVisit } from "../../shared/palette.js";
import { rosterAgentId } from "../../shared/voice.js";
import {
  defaultModelLabel,
  modelId,
  sameModel,
  useAgentDefaultModel,
} from "../lib/agent-default-model.js";
import { effectiveEffort, supportedEfforts } from "../lib/agent-effort.js";
import { agentPermissionView } from "../lib/agent-permissions.js";
import {
  appIsMovingFocus,
  moveFocusAsApp,
  onPagePress,
} from "../lib/app-focus.js";
import { chipBoard } from "../lib/chip-board.js";
import {
  type Chip,
  chipKind,
  isAttachedChipId,
  workChips,
} from "../lib/chips.js";
import { CLOSING_MS, useClosingItems } from "../lib/closing-items.js";
import { normalizeCommandQuery } from "../lib/command-score.js";
import {
  type ChatCommand,
  type ComposerMenuRow,
  firstPickable,
  NO_MENU_ROWS,
  skillMention,
  stepPickable,
  useMentionRows,
  useSlashRows,
} from "../lib/composer-menu-rows.js";
import {
  filesFrom,
  isComposerTransfer,
  readComposerPaste,
  tabPillFromDrag,
} from "../lib/composer-paste";
import {
  type ComposerTrigger,
  sameTrigger,
  triggerAtCaret,
  triggerRange,
} from "../lib/composer-trigger.js";
import {
  type AgentInfo,
  desktopApi,
  projectAgentAsInfo,
} from "../lib/desktop-api";
import { focusMovedByPerson, pointerLeft } from "../lib/dock-attention.js";
import { readEditorSelection } from "../lib/editor-selection";
import { useFloatingChatSize } from "../lib/floating-chat-size.js";
import {
  formatBinding,
  matchesBinding,
  useKeybindings,
} from "../lib/keybindings.js";
import { EASE_STANDARD, motionMs } from "../lib/motion.js";
import {
  paneInnerBorders,
  paneInsets,
  paneOuterEdges,
} from "../lib/pane-tree.js";
import { usePopoverDismiss } from "../lib/popover-dismiss.js";
import { usePullRequestStatuses } from "../lib/pr-status.js";
import { aroundQuestionBody } from "../lib/question-fit.js";
import { ipcErrorText } from "../lib/remote-workspace.js";
import { LOCAL_CHATS_POLL_MS } from "../lib/session-change-hints.js";
import { parseSkillInvocation } from "../lib/skill-entries.js";
import { selectionName, textPill } from "../lib/text-pills";
import { ThemeBackdrop } from "../lib/theme.js";
import { untrustedHost, useTrustedHosts } from "../lib/trusted-hosts.js";
import { useBackgroundCommands } from "../lib/use-background-commands";
import { useChips } from "../lib/use-chips.js";
import { useComposerDraft } from "../lib/use-composer-draft.js";
import { MAX_ATTACHMENTS, useComposerFiles } from "../lib/use-composer-files";
import {
  OWN_FOCUS_ATTR,
  useComposerFocusReturn,
} from "../lib/use-composer-focus-return.js";
import { useQueueMessages } from "../lib/use-queue-messages.js";
import { useSessionCheckout } from "../lib/use-session-checkout.js";
import { useVoiceReading } from "../lib/use-voice-reading.js";
import { useWorkDisplay } from "../lib/use-work-display.js";
import { useVoiceTranscript } from "../lib/voice-transcript.js";
import { windowImage } from "../lib/window-images.js";
import type { ChatMode } from "../lib/workspace-types.js";
import { isOpenAction } from "../sources/run.js";
import { AgentQuestionPanel } from "./agent-question-panel";
import { AuthenticationRequiredCard } from "./authentication-required-card.js";
import {
  ActivityText,
  transitionPlaying,
} from "./catamorphic/activity-text.js";
import { ApprovalCard } from "./catamorphic/approval-card.js";
import { stepToolName } from "./catamorphic/chat-steps.js";
import {
  answerSentHere,
  type ChatMessageNavigation,
  ChatTimeline,
  type ChatTimelineProps,
} from "./catamorphic/chat-timeline";
import { TodoProgress } from "./catamorphic/todo-progress.js";
import { ChatFolder } from "./chat-folder.js";
import { ChipRail, type ChipRailHandle } from "./chip-rail.js";
import { ClosingCollapsible } from "./closing-collapsible.js";
import { ContextPill, PILL_SURFACE } from "./context-pill";
import { FilePreviewProjectContext } from "./file-preview";
import { FloatingChatResize } from "./floating-chat-resize.js";
import { HarnessIcon } from "./harness-icon.js";
import { renderResponseLink } from "./response-link";

export type {
  ChatDockEntry,
  ChatDockProps,
  ChatMode,
  McpAppRef,
} from "../../shared/chat.js";

import { currentWait } from "../lib/chat-activity.js";
import { chatActivity, firstWaiting } from "./chat-signals.js";
import { ComposerInput, type ComposerInputHandle } from "./composer-input";
import { ComposerMenu } from "./composer-menu.js";
import { EnvironmentConnections } from "./environment-connections.js";
import { LinkTrustDialog } from "./link-trust-dialog.js";
import { Modal } from "./modal.js";
import { ResourceLinkBoundary } from "./open-resource-button.js";
import { PendingButton } from "./pending-button.js";
import {
  ProjectAuthorityProvider,
  useRemoteAuthority,
} from "./project-authority-provider.js";
import { RemoteImage } from "./remote-image.js";
import { RemoteMessageConnectionGuard } from "./remote-message-connection-guard.js";
import { latestReportedModel } from "./reported-model.js";
import { SessionInspector } from "./session-inspector.js";
import { ShortcutHint } from "./shortcut-hint";
import {
  SurfaceError,
  SurfaceErrorBoundary,
} from "./surface-error-boundary.js";
import {
  ChatViewToggle,
  TerminalChatPane,
  TerminalChips,
} from "./terminal-chat-pane.js";
import { VoiceButton } from "./voice-button.js";

/** Images in replies wait for the person to show them (ADR 0277). */
const renderImage = (props: { src: string; alt: string }) => (
  <RemoteImage {...props} />
);

const EMPTY_CHAT_PROMPTS = [
  { empty: "Ready when you are.", composer: "Give me the first move…" },
  { empty: "Where are we headed?", composer: "Name the destination…" },
  { empty: "What are we building?", composer: "Describe the first piece…" },
  { empty: "Let's make something.", composer: "Sketch the idea…" },
  { empty: "Your move.", composer: "Tell me where to start…" },
  { empty: "What's on your mind?", composer: "Drop it here…" },
  { empty: "Big or small, bring it.", composer: "Name the thing to tackle…" },
  { empty: "Let's get into it.", composer: "Point me at the problem…" },
  { empty: "What's next?", composer: "Set the next move…" },
  { empty: "Say the word.", composer: "Give me the word…" },
  { empty: "Blank canvas. Go.", composer: "Draw the first line…" },
  { empty: "What should exist?", composer: "Describe what you want…" },
  { empty: "Start anywhere.", composer: "Give me one thread…" },
  { empty: "I'm all ears.", composer: "Talk me through it…" },
  { empty: "Let's build.", composer: "What comes first?…" },
] as const;

/** One empty list, so what depends on the chips settles. */
const NO_CHIPS: Chip[] = [];

const APP_SOURCE_PATTERN = new RegExp(
  `(?:^|/)${PROJECT_APPS_DIR.replaceAll(".", "\\.")}/([a-z0-9][a-z0-9-]*)/`,
);

/** A sent attachment reads as the composer's pill, with its preview. */
function sentPill(attachment: AgentAttachment) {
  return <ContextPill view={attachment} animateIn={false} testId="sent-pill" />;
}

/**
 * A skill the person ran (ADR 0270) leads its message as a chip, as the
 * palette named it, before the instructions and pills sent with it.
 */
function presentSkillMessage(text: string) {
  const invocation = parseSkillInvocation(text);
  if (!invocation) return undefined;
  return {
    lead: (
      <span
        data-testid="sent-skill"
        className={`mr-1 inline-flex items-center gap-1 px-1.5 py-px align-baseline ${PILL_SURFACE}`}
      >
        <Sparkles className="size-3 shrink-0" aria-hidden="true" />
        {invocation.name}
      </span>
    ),
    text: invocation.rest,
  };
}

/** Project-app name from a file path under .work/apps/<name>/, if any. */
const appNameFromPath = (filePath: string | undefined): string | undefined =>
  filePath?.match(APP_SOURCE_PATTERN)?.[1];

const firstLine = (value: string | undefined): string =>
  (value ?? "").split("\n", 1)[0]?.trim() ?? "";

/** One thing a subagent did, as a row inside its chip. */
const activityRow = (
  item: Item,
): { label: string; icon: string } | undefined => {
  if (item.kind === "command")
    return {
      label: firstLine(item.command) || "Command",
      icon: "SquareTerminal",
    };
  if (item.kind === "file_change")
    return { label: `Edited ${item.path || "a file"}`, icon: "FilePen" };
  if (item.kind === "tool_call")
    return { label: `Used ${stepToolName(item)}`, icon: "Wrench" };
  return undefined;
};

/**
 * Chips the chat's own work makes (not workspace tabs): subagents from the
 * latest turn that delegated work, spinning while they run, their steps
 * inside them; apps the agent worked on; MCP Apps views its tool calls
 * opened (with the views, which open by their `mcpapp:` address).
 * Background commands are terminals, whose chips come with the tabs.
 */
function activityChips(
  state: SessionState | null,
  activeTurnId: string | null,
  uiTools: Record<string, string>,
): { chips: Chip[]; views: ReadonlyMap<string, McpAppRef> } {
  const views = new Map<string, McpAppRef>();
  if (!state) return { chips: [], views };
  const turns = Object.values(state.turns);
  const ordinalOf = new Map(turns.map((turn) => [turn.id, turn.ordinal]));
  let latestDelegation: string | undefined;
  for (const item of state.items) {
    if (item.kind !== "subagent" || !item.turnId) continue;
    const ordinal = ordinalOf.get(item.turnId) ?? 0;
    const current = latestDelegation
      ? (ordinalOf.get(latestDelegation) ?? 0)
      : -1;
    if (ordinal >= current) latestDelegation = item.turnId;
  }
  // Apps the agent worked on (file changes under .work/apps/<name>/);
  // active while the running turn touches them.
  const apps = new Map<string, { active: boolean }>();
  const mcpApps = new Map<string, McpAppRef>();
  const subagents = new Map<
    string,
    {
      label: string;
      ended: boolean;
      steps: { label: string; icon: string }[];
    }
  >();
  for (const item of state.items) {
    const live = item.turnId !== null && item.turnId === activeTurnId;
    if (item.kind === "file_change") {
      const appName = appNameFromPath(item.path);
      if (appName)
        apps.set(appName, {
          active: (apps.get(appName)?.active ?? false) || live,
        });
    }
    if (item.kind === "tool_call") {
      const toolKey = stepToolName(item);
      if (uiTools[toolKey] !== undefined)
        mcpApps.set(item.id, {
          toolKey,
          toolUseId: item.id,
          title: toolKey.split("/").pop() ?? toolKey,
          toolInput: item.input ?? undefined,
          toolResult: item.result ?? undefined,
        });
    }
    if (!latestDelegation || item.turnId !== latestDelegation) continue;
    if (item.kind === "subagent") {
      subagents.set(item.id, {
        label: firstLine(item.title) || item.agentType || "subagent",
        ended: item.status !== "in_progress",
        steps: subagents.get(item.id)?.steps ?? [],
      });
    } else if (item.parentItemId) {
      const step = activityRow(item);
      const entry = subagents.get(item.parentItemId);
      if (step && entry) entry.steps.push(step);
    }
  }
  const chips: Chip[] = [];
  const delegatedTurn = latestDelegation
    ? state.turns[latestDelegation]
    : undefined;
  const harness = delegatedTurn?.providerThreadId
    ? state.providerThreads[delegatedTurn.providerThreadId]?.harness
    : undefined;
  for (const [id, entry] of subagents) {
    const chipId = `subagent:${id}`;
    const working = !entry.ended && latestDelegation === activeTurnId;
    chips.push({
      id: chipId,
      label: entry.label,
      icon: "Bot",
      parentId: null,
      hasChildren: true,
      ...(working ? { signal: "working" as const } : {}),
      data: { kind: "subagent", ...(harness ? { harness } : {}) },
    });
    entry.steps.slice(-20).forEach((step, index) => {
      chips.push({
        id: `${chipId}/${index}`,
        parentId: chipId,
        label: step.label,
        icon: step.icon,
        preview: false,
        data: { kind: "step" },
      });
    });
  }
  for (const [name, app] of apps) {
    chips.push({
      id: `app:${name}`,
      label: name,
      icon: "LayoutGrid",
      url: `app:${name}`,
      ...(app.active ? { signal: "working" as const } : {}),
      data: { kind: "app", name },
    });
  }
  // Newest app views first; older ones age off the rail.
  for (const ref of [...mcpApps.values()].slice(-4)) {
    const url = `mcpapp:${ref.toolUseId}`;
    views.set(url, ref);
    chips.push({
      id: url,
      label: ref.title,
      icon: "AppWindow",
      url,
      data: { kind: "mcpapp" },
    });
  }
  return { chips, views };
}

/** Stable per-chat pick: hash the id so re-renders don't re-roll. */
const emptyChatPromptFor = (localId: string) => {
  let hash = 0;
  for (let i = 0; i < localId.length; i += 1) {
    hash = (hash * 31 + localId.charCodeAt(i)) | 0;
  }
  return (
    EMPTY_CHAT_PROMPTS[Math.abs(hash) % EMPTY_CHAT_PROMPTS.length] ??
    EMPTY_CHAT_PROMPTS[0]
  );
};

/**
 * One chat surface tied to one bottom bubble. Stays mounted while minimized
 * so queued sends and drafts survive; the panel morphs between a floating
 * partial dock and a full workspace tab (the bubble hides while tabbed).
 */
/** A chat on screen, floating or in its settled tab pose. */
const EXPANDED_POSE =
  "translate-y-0 scale-100 opacity-100 transition-[max-width,height,opacity,translate,scale,background-color,border-radius,border-color,box-shadow]";

export function ChatDock(props: ChatDockProps) {
  const localId = props.entry.localId;
  const onSignalsChange = useRef(props.onSignalsChange);
  onSignalsChange.current = props.onSignalsChange;
  // Only removing the chat clears its signals. A render failure replaces
  // its content while the chat and its backend turn continue to exist.
  useEffect(
    () => () =>
      onSignalsChange.current(localId, {
        working: false,
        draft: false,
        awaitingInput: false,
        activity: null,
      }),
    [localId],
  );
  return (
    <SurfaceErrorBoundary
      label={props.title || "Chat"}
      renderFallback={(retry) => <ChatSurfaceError {...props} retry={retry} />}
    >
      <ProjectAuthorityProvider
        projectId={props.projectId}
        localOnly={props.entry.incognito}
      >
        <FilePreviewProjectContext value={props.projectId}>
          <ChatDockContent {...props} />
        </FilePreviewProjectContext>
      </ProjectAuthorityProvider>
    </SurfaceErrorBoundary>
  );
}

function ChatSurfaceError({
  retry,
  projectId,
  entry,
  title,
  tabActive,
  paneRect,
  onClose,
  onEntryChange,
  onFocusRequest,
  registerClose,
  registerMinimize,
}: ChatDockProps & { retry: () => void }) {
  // Tab-strip and bubble actions must reach the fallback, rather than an
  // animation callback whose view React has already unmounted.
  useEffect(() => {
    registerClose?.(() => onClose(entry.localId));
    registerMinimize?.(() => onEntryChange({ ...entry, mode: "min" }));
  }, [entry, onClose, onEntryChange, registerClose, registerMinimize]);
  const isTab = entry.mode === "tab";
  if (entry.mode === "min" || (isTab && !tabActive)) return null;
  return (
    <div
      className={`pointer-events-none absolute inset-y-0 flex flex-col ${
        isTab
          ? "z-10"
          : "inset-x-0 z-30 items-center justify-end px-6 pb-16 pt-3"
      }`}
      style={
        isTab
          ? paneRect
            ? paneInsets(paneRect)
            : { left: 0, right: 0 }
          : undefined
      }
    >
      <div
        data-chat-local-id={entry.localId}
        data-chat-project={projectId}
        data-chat-tab={isTab || undefined}
        data-floating-chat={entry.mode === "partial" || undefined}
        onMouseDownCapture={onFocusRequest}
        className={`pointer-events-auto flex min-h-0 w-full flex-col ${
          isTab
            ? "h-full bg-bg"
            : "max-w-3xl rounded-2xl border border-border bg-bg-raised shadow-2xl"
        }`}
      >
        <SurfaceError
          label={title || "Chat"}
          onRetry={retry}
          onDismiss={() => onClose(entry.localId)}
          dismissLabel="Close chat"
        />
      </div>
    </div>
  );
}

function ChatDockContent({
  projectId,
  entry,
  title,
  projectName,
  placeholder,
  tabActive,
  refreshWhileIdle = false,
  attentionRevision,
  paneRect,
  splitResizing = false,
  bubbleClearance,
  backdropTab = false,
  nativeWindow = false,
  defaultAgentId,
  paletteTargeted,
  chips: heldChips = NO_CHIPS,
  chipsModule,
  onCustomizeChips,
  onOpenSurface,
  onRemoveSurface,
  onOpenMcpApp,
  onFocusRequest,
  pullSelectionNonce = 0,
  chipsRefreshNonce = 0,
  onUnsplit,
  onLinkClick: openLinkDirectly,
  onFileClick,
  onFork,
  onForkCurrent,
  onArchive,
  archived = false,
  inspectRequestNonce,
  onOpenParent,
  onEditAgent,
  onEditModel,
  onEditEffort,
  onEditPermissionMode,
  runtimeSettingsError,
  onEntryChange,
  onEscapeToFloating,
  onClose,
  onCloseStarted,
  onLeaveStarted,
  registerClose,
  registerMinimize,
  registerSend,
  registerSkill,
  registerComposerFocus,
  registerFocusChips,
  registerMessageNavigation,
  onSessionCreated,
  onSessionAgent,
  onSignalsChange,
}: ChatDockProps) {
  // A web link the chat opens to a host it does not trust asks first: the
  // address may carry what the agent read (ADR 0277). Work's own links,
  // and links to trusted hosts, open as they always have.
  const trustedHosts = useTrustedHosts(projectId);
  const [linkAsk, setLinkAsk] = useState<{
    url: string;
    host: string;
    modifiers: OpenModifiers | OpenMode;
  } | null>(null);
  const onLinkClick = useCallback(
    (url: string, modifiers: OpenModifiers | OpenMode) => {
      const host = untrustedHost(trustedHosts, url);
      if (host) setLinkAsk({ url, host, modifiers });
      else openLinkDirectly?.(url, modifiers);
    },
    [trustedHosts, openLinkDirectly],
  );
  const authority = useRemoteAuthority();
  const catalog = useAgentCatalog(authority ? projectId : undefined);
  const [localRunnerError, setLocalRunnerError] = useState<string>();
  const [connectingRunner, setConnectingRunner] = useState(false);
  const [remoteAgentId, setRemoteAgentId] = useState<string>();
  const selectedAgentId = authority
    ? (remoteAgentId ?? catalog.data?.defaultAgentId)
    : (entry.agentId ?? defaultAgentId);
  const emptyPrompt = emptyChatPromptFor(entry.localId);
  const composerPlaceholder = placeholder ?? emptyPrompt.composer;
  const environmentQuery = useEnvironments(projectId, {
    workload: "agent",
    ...(selectedAgentId ? { agentId: selectedAgentId } : {}),
  });
  const compatibleEnvironments =
    environmentQuery.data?.items.filter(
      (item) => item.compatible && item.available && item.allowed,
    ) ?? [];
  const [selectedEnvironment, setSelectedEnvironment] = useState<string>();
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  useEffect(() => {
    if (
      compatibleEnvironments.some(
        (environment) => environment.name === selectedEnvironment,
      ) ||
      compatibleEnvironments.length === 0
    ) {
      return;
    }
    setSelectedEnvironment(
      compatibleEnvironments.find((item) => item.preferred)?.name ??
        environmentQuery.data?.defaultEnvironment ??
        compatibleEnvironments[0]?.name,
    );
  }, [compatibleEnvironments, environmentQuery.data, selectedEnvironment]);
  /**
   * The first message is recording the worktree chosen before it (ADR
   * 0215), or recording it failed and the next send tries again.
   */
  const [recordingWorktree, setRecordingWorktree] = useState(false);
  const [worktreeUnrecorded, setWorktreeUnrecorded] = useState(false);
  // Sent while the agent works, a message reaches it at its next step
  // unless the person chose to queue (ADR 0240).
  const queueMessages = useQueueMessages();
  const chat = useAgentChat(projectId, {
    sessionId: entry.sessionId,
    agentId: selectedAgentId,
    model: entry.model,
    effort: entry.effort,
    environment: selectedEnvironment,
    source: "desktop",
    // Only a chat on screen streams; minimized ones poll while they work,
    // so a window of chats never runs out of connections.
    live: entry.mode === "partial" || (entry.mode === "tab" && tabActive),
    onSessionCreated: async (sessionId) => {
      // Desktop-local privacy flag (ADR 0062): recorded the moment the
      // lazy session gets its id, well before the first turn can settle
      // (and thus before the mirror could ever consider pushing it).
      if (entry.incognito) {
        void desktopApi.sessionSetIncognito(sessionId, true);
      }
      onSessionCreated(entry.localId, sessionId);
      // Chosen before the first message (ADR 0215): recorded before that
      // message is sent, so its turn checks out the chat's own worktree.
      if (!entry.worktree) return;
      setRecordingWorktree(true);
      try {
        await desktopApi.sessionUseOwnWorktree({ projectId, sessionId });
        setWorktreeUnrecorded(false);
      } catch (cause) {
        setWorktreeUnrecorded(true);
        throw new Error(ipcErrorText(cause));
      } finally {
        setRecordingWorktree(false);
      }
    },
  });
  const acknowledgeAttention = useAcknowledgeAgentSessionAttention(projectId);
  const acknowledgingAttention = useRef<string | undefined>(undefined);
  useEffect(() => {
    const acknowledge = () => {
      const session = chat.session;
      // An idle transcript can be cached while the host's session list
      // has already received a new attention request for this chat.
      const revision =
        attentionRevision ??
        (session?.attentionRequired ? session.attentionRevision : undefined);
      if (
        !refreshWhileIdle ||
        !document.hasFocus() ||
        !session ||
        revision === undefined
      )
        return;
      const key = `${session.id}:${revision}`;
      if (acknowledgingAttention.current === key) return;
      acknowledgingAttention.current = key;
      acknowledgeAttention.mutate(
        { sessionId: session.id, observedRevision: revision },
        {
          onError: () => {
            acknowledgingAttention.current = undefined;
          },
        },
      );
    };
    acknowledge();
    window.addEventListener("focus", acknowledge);
    return () => window.removeEventListener("focus", acknowledge);
  }, [refreshWhileIdle, attentionRevision, chat.session, acknowledgeAttention]);
  const watcherQuery = useWatchers(
    projectId,
    chat.sessionId ?? entry.sessionId ?? undefined,
    {
      // This computer's chats follow its hints (ADR 0229).
      refetchInterval:
        refreshWhileIdle || chat.isSending
          ? authority
            ? 5_000
            : LOCAL_CHATS_POLL_MS
          : false,
    },
  );
  const visibleWatchers = watcherQuery.data?.items ?? [];
  const watchersBody = useRef<HTMLDivElement>(null);
  const shownWatchers = useClosingItems(visibleWatchers, CLOSING_MS, (id) => {
    const box = watchersBody.current
      ?.querySelector(`[data-watcher-id="${CSS.escape(id)}"]`)
      ?.closest("[data-collapsible]");
    return (
      box?.getAttribute("data-collapsible") === "open" ||
      transitionPlaying(box, "height")
    );
  });
  const watcherPositions = useRef(
    new Map<string, { left: number; top: number }>(),
  );
  const watcherOrder = shownWatchers
    .map(({ item, present }) => `${item.id}:${present}`)
    .join("|");
  // Match the chip rail's layout motion when a removed token releases its
  // width: surviving watches slide into place, including across wrapped rows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: presence changes release layout; text updates do not
  useLayoutEffect(() => {
    const body = watchersBody.current;
    if (!body) return;
    const measure = (animate: boolean) => {
      const origin = body.getBoundingClientRect();
      const next = new Map<string, { left: number; top: number }>();
      for (const token of body.querySelectorAll<HTMLElement>(
        "[data-watcher-id]",
      )) {
        const id = token.dataset.watcherId;
        const node = token.closest<HTMLElement>("[data-collapsible]");
        if (!id || !node) continue;
        const transform = new DOMMatrixReadOnly(
          getComputedStyle(node).transform,
        );
        const rect = node.getBoundingClientRect();
        const position = {
          left: rect.left - origin.left - transform.m41,
          top: rect.top - origin.top - transform.m42,
        };
        next.set(id, position);
        const before = watcherPositions.current.get(id);
        const duration = motionMs(200);
        if (!animate || !before || !duration) continue;
        const dx = before.left - position.left + transform.m41;
        const dy = before.top - position.top + transform.m42;
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
        for (const animation of node.getAnimations())
          if (animation.id === "watcher-move") animation.cancel();
        node.animate(
          [
            { transform: `translate(${dx}px, ${dy}px)` },
            { transform: "translate(0,0)" },
          ],
          { duration, easing: EASE_STANDARD, id: "watcher-move" },
        );
      }
      watcherPositions.current = next;
    };
    measure(true);
    const observer = new ResizeObserver(() => measure(false));
    observer.observe(body);
    return () => observer.disconnect();
  }, [watcherOrder]);
  const activeEnvironment = chat.session?.environment ?? selectedEnvironment;
  const activeEnvironmentItem = environmentQuery.data?.items.find(
    (item) => item.name === activeEnvironment,
  );
  const activeEnvironmentLabel =
    authority && !activeEnvironmentItem?.clientRequired
      ? `Company server (${activeEnvironmentItem?.label ?? activeEnvironment ?? "default"})`
      : (activeEnvironmentItem?.label ?? activeEnvironment ?? "This device");
  // Where the work runs, for its icon: this computer (the desktop's own
  // environments, or a member's machine) or a company server.
  const onThisMachine =
    !authority || activeEnvironmentItem?.clientRequired === true;
  const isIncognito = Boolean(entry.incognito);
  const [remoteCheckNonce, setRemoteCheckNonce] = useState(0);
  const wasSendingRef = useRef(chat.isSending);
  useEffect(() => {
    if (chat.isSending && !wasSendingRef.current) {
      setRemoteCheckNonce((current) => current + 1);
    }
    wasSendingRef.current = chat.isSending;
  }, [chat.isSending]);
  const activeSessionId = chat.sessionId ?? entry.sessionId;
  // Where the chat works (ADR 0215): its own worktree, or the project
  // folder. Until the first message records a worktree chosen before it,
  // the choice is what the chat shows.
  const worktreeDraft =
    Boolean(entry.worktree) &&
    (!activeSessionId || recordingWorktree || worktreeUnrecorded);
  const checkout = useSessionCheckout(projectId, activeSessionId, {
    enabled: !authority && !recordingWorktree,
  }).data;
  const inWorktree = worktreeDraft || checkout?.kind === "managed";
  const backgroundCommands = useBackgroundCommands(activeSessionId);
  // A reply read aloud from its button, voice on or off (ADR 0268).
  const readingAloud = useVoiceReading();
  const readAloud = useCallback(
    (input: { itemId: string; text: string; agentId: string | null }) =>
      void desktopApi.voiceReadAloud(input),
    [],
  );
  const [moveState, setMoveState] = useState<{
    canMove: boolean;
    reason: string | null;
    moving: boolean;
  }>({
    canMove: false,
    reason: "Start the session before moving it",
    moving: false,
  });
  const [moveCheckNonce, setMoveCheckNonce] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: inspector opening refreshes remote eligibility
  useEffect(() => {
    if (authority) {
      setMoveState({
        canMove: false,
        reason: "Use the Environment control to move this remote session",
        moving: false,
      });
      return;
    }
    if (chat.isSending) {
      setMoveState({
        canMove: false,
        reason: "Wait for the current work to finish",
        moving: false,
      });
      return;
    }
    if (!activeSessionId) {
      setMoveState({
        canMove: false,
        reason: "Start the session before moving it",
        moving: false,
      });
      return;
    }
    let cancelled = false;
    void desktopApi
      .sessionMoveEligibility(projectId, activeSessionId)
      .then((eligibility) => {
        if (!cancelled) setMoveState({ ...eligibility, moving: false });
      })
      .catch(() => {
        if (!cancelled) {
          setMoveState({
            canMove: false,
            reason: "Could not check the linked server",
            moving: false,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, authority, chat.isSending, projectId, moveCheckNonce]);
  // The composer's DOM is the source of truth (see ComposerInput); these
  // mirror what it says so the rest of the dock can react — the prose
  // (recall gate, emptiness, the "/" that opens skills) and how many
  // pills are live.
  const draftRef = useRef("");
  const [hasText, setHasText] = useState(false);
  const [pillCount, setPillCount] = useState(0);
  const composerRef = useRef<ComposerInputHandle>(null);
  useVoiceTranscript(projectId, activeSessionId, composerRef);
  const publishDraft = useComposerDraft({
    localId: entry.localId,
    composer: composerRef,
    onLoaded: ({ saved, superseded }) => {
      // A chat opened with words waiting ("Customize chips"): consume the
      // seed even if the person already started typing, which takes priority.
      const seeded = entryRef.current.draftMessage;
      if (!seeded) return;
      onEntryChangeRef.current({
        ...entryRef.current,
        draftMessage: undefined,
      });
      if (superseded || saved?.message || saved?.attachments.length) return;
      const attachments = seeded.attachments ?? [];
      composerRef.current?.restore({
        message: `${seeded.text}${attachments.length ? " " : ""}${ATTACHMENT_MARKER.repeat(attachments.length)}`,
        attachments,
      });
      // The caret waits after the words, for the person to go on.
      const root = composerRef.current?.element();
      composerRef.current?.focus();
      if (root) {
        const range = document.createRange();
        range.selectNodeContents(root);
        range.collapse(false);
        document.getSelection()?.removeAllRanges();
        document.getSelection()?.addRange(range);
      }
    },
  });
  // Set while the dock itself rewrites the prose (history recall)
  // so the change handler can tell "the user typed" from "we swapped".
  const rewritingRef = useRef(false);
  const rewriteText = (text: string) => {
    rewritingRef.current = true;
    try {
      composerRef.current?.replaceText(text);
    } finally {
      rewritingRef.current = false;
    }
  };

  const isTab = entry.mode === "tab";
  // The CLI's own interface stands in for the transcript and composer
  // (ADR 0391).
  const terminalView = entry.terminal === true;
  const floatingSize = useFloatingChatSize();
  /** The tmux session keeping a terminal chat's CLI, once its view knows. */
  const [terminalTmux, setTerminalTmux] = useState<string>();
  /** Outside a tab, the column the messages and the composer share. */
  const floatingColumn = isTab ? "" : "mx-auto w-full max-w-3xl";
  const frontSurface = entry.mode === "partial" || (isTab && tabActive);
  // Coming forward (a tab switch, an opening), the chat shows settled: for
  // that render and two frames after it, what follows the bubble strip as
  // it folds and a split pane's geometry jump there instead of easing,
  // which would re-lay out the transcript every frame.
  const [arriving, setArriving] = useState(false);
  const [wasFront, setWasFront] = useState(frontSurface);
  // A floating card enters from its bubble. A tab is a settled page, and
  // returning from it to a floating pose morphs an already visible card.
  const [dockEntrance, setDockEntrance] = useState(entry.mode === "partial");
  if (wasFront !== frontSurface) {
    setWasFront(frontSurface);
    setArriving(frontSurface);
    setDockEntrance(frontSurface && !isTab);
  } else if (isTab && dockEntrance) {
    setDockEntrance(false);
  }
  useEffect(() => {
    if (!arriving) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setArriving(false));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [arriving]);
  // Questions, approvals and elicitations waiting on this person; any
  // client answers them, and the chat survives a restart around them.
  const questionRequests = chat.requests.filter(
    (request) => request.kind === "question" && request.questions,
  );
  const shownQuestions = useClosingItems(questionRequests);
  const otherRequests = chat.requests.filter(
    (request) => request.kind !== "question",
  );
  // The requests whose answer is on its way: each card waits on its own,
  // so answering one leaves the others ready.
  const [responding, setResponding] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const respond = (requestId: string, response: RuntimeRequestResponse) => {
    setResponding((current) => new Set(current).add(requestId));
    void chat.respond(requestId, response).finally(() =>
      setResponding((current) => {
        const next = new Set(current);
        next.delete(requestId);
        return next;
      }),
    );
  };
  const activity = chat.activity;

  // Which connection tools carry an MCP Apps view — chips for those tool
  // calls open the embedded app.
  const [uiTools, setUiTools] = useState<Record<string, string>>({});
  useEffect(() => {
    void desktopApi
      .mcpAppsUiTools()
      .then(setUiTools)
      .catch(() => {});
  }, []);

  // Connector icons for the turn event log: `server/tool` names resolve
  // through the connection roster to the connector's icon.
  const [connectorIcons, setConnectorIcons] = useState<Map<string, string>>(
    () => new Map(),
  );
  useEffect(() => {
    void desktopApi
      .connectionsList()
      .then(async (connections) => {
        // As data from main: the window fetches no icon itself (ADR 0277).
        const icons = new Map<string, string>();
        await Promise.all(
          connections.map(async (connection) => {
            const icon = connection.iconUrl
              ? await windowImage({ url: connection.iconUrl })
              : null;
            if (icon) icons.set(connection.serverKey, icon);
          }),
        );
        setConnectorIcons(icons);
      })
      .catch(() => {});
  }, []);
  const resolveToolIcon = useCallback(
    (toolName: string) => {
      const slash = toolName.indexOf("/");
      if (slash <= 0) return undefined;
      return connectorIcons.get(toolName.slice(0, slash));
    },
    [connectorIcons],
  );

  // Work's chips for this chat (ADR 0239): the pull requests it recorded
  // and the chips its agent attached (its session's metadata), what it
  // holds in the workspace (the chips prop), and what its turns made
  // (subagents, apps it edited, app views), from the common event model.
  const activeTurnId = chat.activeTurn?.id ?? null;
  const turnChips = useMemo(
    () =>
      activityChips(
        chat.state,
        chat.connectionLost ? null : activeTurnId,
        uiTools,
      ),
    [chat.state, activeTurnId, chat.connectionLost, uiTools],
  );
  const sessionFields = chat.state?.session;
  const metadata = sessionFields?.metadata;
  const pullRequests = useMemo(() => sessionPullRequests(metadata), [metadata]);
  const pullRequestUrls = useMemo(
    () => pullRequests.map((pr) => pr.url),
    [pullRequests],
  );
  const pullRequestStatuses = usePullRequestStatuses({
    urls: pullRequestUrls,
    enabled: frontSurface,
    refreshNonce: chipsRefreshNonce,
  });
  const builtChips = useMemo(() => {
    // One chip per id: an app tab the workspace holds that this turn also
    // edits is one chip, spinning with the edit, keeping the workspace's
    // attention.
    const own = new Map(
      turnChips.chips
        .filter((chip) => !chip.parentId)
        .map((chip) => [chip.id, chip]),
    );
    const held = heldChips.map((chip) => {
      const mine = own.get(chip.id);
      if (!mine) return chip;
      own.delete(chip.id);
      const signal = chip.signal ?? mine.signal;
      return { ...mine, ...chip, ...(signal ? { signal } : {}) };
    });
    return workChips({
      pullRequests,
      statuses: pullRequestStatuses,
      metadata,
      held: [
        ...held,
        ...turnChips.chips.filter((chip) => chip.parentId || own.has(chip.id)),
      ],
    });
  }, [turnChips, heldChips, metadata, pullRequests, pullRequestStatuses]);
  // The same chips stay the same value while a turn streams, so the rail
  // and a chips module only hear of a change that is one.
  const builtSignature = JSON.stringify(builtChips);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the signature is what changes them
  const defaultChips = useMemo(() => builtChips, [builtSignature]);
  // A chip opens as the chat opens what it holds: an app view as itself,
  // the chat's own tabs as its tabs, anything else as a link of the chat's.
  const openChip = useCallback(
    (url: string, mode: OpenMode) => {
      const view = turnChips.views.get(url);
      if (view) onOpenMcpApp?.(view, mode);
      else if (
        heldChips.some((chip) => chip.url === url) ||
        turnChips.chips.some((chip) => chip.url === url)
      )
        onOpenSurface?.(url, mode);
      else onLinkClick?.(url, mode);
    },
    [turnChips, heldChips, onOpenMcpApp, onOpenSurface, onLinkClick],
  );
  const setSessionMetadata = useSetAgentSessionMetadata(projectId);
  // A chip's ✕: an attached chip or a recorded pull request leaves the
  // chat's metadata (its list is written without it), a tab of the chat's
  // closes. Decided by where the chip came from, never by the kind its
  // data claims: an attached id is a short name, a pull request's its URL.
  const removeChip = async (itemId: string) => {
    const chip = defaultChips.find((candidate) => candidate.id === itemId);
    if (!chip) throw new Error("This chip is no longer here.");
    const without = (key: string, matches: (entry: JsonObject) => boolean) => {
      const listed = metadata?.[key];
      const kept = (Array.isArray(listed) ? listed : []).filter(
        (entry) =>
          !(
            typeof entry === "object" &&
            entry !== null &&
            !Array.isArray(entry) &&
            matches(entry)
          ),
      );
      return kept.length ? kept : null;
    };
    const attached = isAttachedChipId(itemId);
    if (attached || pullRequests.some((pr) => pr.url === itemId)) {
      if (!activeSessionId) throw new Error("This chat has not started yet.");
      await setSessionMetadata.mutateAsync({
        sessionId: activeSessionId,
        metadata: attached
          ? {
              chips: without(
                "chips",
                (entry) =>
                  typeof entry.id === "string" && entry.id.trim() === itemId,
              ),
            }
          : {
              pull_requests: without(
                "pull_requests",
                (entry) =>
                  typeof entry.url === "string" && entry.url.trim() === itemId,
              ),
            },
      });
      return;
    }
    const kind = chipKind(chip);
    if (kind === "browser" || kind === "terminal" || kind === "editor") {
      onRemoveSurface?.(itemId);
      return;
    }
    throw new Error("This chip cannot be removed.");
  };
  const chipActions = useRef({ removeChip, openChip });
  chipActions.current = { removeChip, openChip };
  // The rail keeps one callback while a turn streams (it redraws only
  // when its chips change).
  const openChipFromRail = useCallback(
    (url: string, mode: OpenMode) => chipActions.current.openChip(url, mode),
    [],
  );
  // Published for Work's chips list here: what a chips module reads and
  // acts on, in this window.
  const boardOwner = useMemo(
    () => ({ localId: entry.localId }),
    [entry.localId],
  );
  useEffect(() => {
    if (!activeSessionId) return;
    chipBoard.publish({
      sessionId: activeSessionId,
      owner: boardOwner,
      chips: {
        rows: defaultChips,
        act: async ({ itemId, action }) => {
          // A chip of Work's without an address (a subagent's step) opens
          // nothing; any other verb of Work's ran before it got here.
          if (isOpenAction(action)) return undefined;
          if (action !== "remove")
            throw new Error("Work's chips do not do that.");
          await chipActions.current.removeChip(itemId);
          return undefined;
        },
        open: (url, mode) => chipActions.current.openChip(url, mode),
      },
    });
  }, [activeSessionId, boardOwner, defaultChips]);
  useEffect(() => {
    if (!activeSessionId) return;
    return () =>
      chipBoard.retract({ sessionId: activeSessionId, owner: boardOwner });
  }, [activeSessionId, boardOwner]);
  const chipSession = useMemo(
    () =>
      activeSessionId
        ? {
            id: activeSessionId,
            title: sessionFields?.title ?? null,
            metadata: metadata ?? {},
          }
        : undefined,
    [activeSessionId, sessionFields?.title, metadata],
  );
  // The project's chips module reads while the chat is in view, and its
  // chips stay while it is not, so a chat reopening shows them at once.
  const chipView = useChips({
    projectId,
    module: chipsModule,
    enabled: frontSurface,
    session: chipSession,
    defaults: defaultChips,
    refreshNonce: chipsRefreshNonce,
  });
  const chipRailRef = useRef<ChipRailHandle | null>(null);
  const registerChipRail = useCallback((handle: ChipRailHandle) => {
    chipRailRef.current = handle;
  }, []);
  const customizeChips = useCallback(() => onCustomizeChipsRef.current?.(), []);
  const leaveChips = useCallback(() => composerRef.current?.focus(), []);
  const onCustomizeChipsRef = useRef(onCustomizeChips);
  onCustomizeChipsRef.current = onCustomizeChips;
  // A lurking dock folds its chips inert: the shortcut engages the dock
  // first, then focuses the first chip once they are back. A chat out of
  // view (the workspace brings it back) focuses it as it opens.
  const lurkingRef = useRef(false);
  const expandedRef = useRef(false);
  const chipsOnExpandRef = useRef(Number.NEGATIVE_INFINITY);
  useEffect(() => {
    registerFocusChips?.(() => {
      if (!expandedRef.current) {
        chipsOnExpandRef.current = performance.now();
        return true;
      }
      if (!lurkingRef.current) return chipRailRef.current?.focus() ?? false;
      setDockEngaged(true);
      requestAnimationFrame(() =>
        requestAnimationFrame(() => chipRailRef.current?.focus()),
      );
      return true;
    });
  }, [registerFocusChips]);

  // ↑/↓ in the composer recall previously sent messages, shell-history
  // style: ↑ from an empty (or recalled) draft steps back through what
  // you sent, ↓ steps forward and finally restores the stashed draft.
  // Typing anything exits recall mode.
  // Recalled text names its pills — "fix [sel.md · 3–10]" — since the
  // pills themselves belong to the message that was sent.
  const sentHistory = (chat.state?.items ?? [])
    .filter(
      (item) =>
        item.kind === "user_message" &&
        item.text !== QUESTIONS_DISMISSED_MESSAGE &&
        !item.answer &&
        item.text.trim() !== "",
    )
    .map((item) =>
      item.kind === "user_message"
        ? messageWithAttachmentNames(item.text, item.attachments)
        : "",
    );
  const [recall, setRecall] = useState<{ index: number; stash: string } | null>(
    null,
  );
  // Each direction has two identical animation names. Alternating the name
  // restarts rapid same-direction recalls without dropping the class for a
  // frame, which previously exposed a flicker between text rewrites.
  const [recallMotion, setRecallMotion] = useState<{
    direction: "up" | "down";
    sequence: number;
  } | null>(null);
  const flashRecall = (direction: "up" | "down") => {
    setRecallMotion((current) => ({
      direction,
      sequence: (current?.sequence ?? 0) + 1,
    }));
  };
  const applyRecall = (
    index: number,
    stash: string,
    direction: "up" | "down",
  ) => {
    const content = sentHistory[index];
    if (content === undefined) return;
    setRecall({ index, stash });
    rewriteText(content);
    flashRecall(direction);
  };
  const recallUp = (): boolean => {
    if (sentHistory.length === 0) return false;
    if (recall === null) {
      if (draftRef.current.trim() !== "") return false;
      applyRecall(sentHistory.length - 1, draftRef.current, "up");
      return true;
    }
    if (recall.index === 0) return true; // at the oldest — swallow the key
    applyRecall(recall.index - 1, recall.stash, "up");
    return true;
  };
  const recallDown = (): boolean => {
    if (recall === null) return false;
    if (recall.index >= sentHistory.length - 1) {
      rewriteText(recall.stash);
      setRecall(null);
      flashRecall("down");
      return true;
    }
    applyRecall(recall.index + 1, recall.stash, "down");
    return true;
  };

  const keybindings = useKeybindings();
  const messageNavigation = useRef<ChatMessageNavigation | null>(null);
  const navigationHost = useRef(registerMessageNavigation);
  navigationHost.current = registerMessageNavigation;
  const registerNavigation = useCallback(
    (navigation: ChatMessageNavigation | null) => {
      messageNavigation.current = navigation;
      navigationHost.current?.(navigation);
    },
    [],
  );

  // The agent roster drives composer capabilities (what media this agent
  // accepts), marker names, and the auth-error re-connect action.
  const [roster, setRoster] = useState<{
    agents: AgentInfo[];
    defaultAgentId: string | null;
    /** Committed agents whose definition fails: listed, never picked. */
    invalidIds: string[];
    /** Which lists arrived: an agent absent from one that did not is unknown, not deleted. */
    loaded: { profile: boolean; project: boolean };
  }>({
    agents: [],
    defaultAgentId: null,
    invalidIds: [],
    loaded: { profile: false, project: false },
  });
  // Refetched when the session's agent changes (a switch may involve an
  // agent created after this dock mounted) and on agents-changed
  // broadcasts (a new default agent must reach already-open docks).
  const sessionAgentId = chat.session?.agentId;
  const [rosterNonce, setRosterNonce] = useState(0);
  useEffect(
    () => desktopApi.onAgentsChanged(() => setRosterNonce((n) => n + 1)),
    [],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: sessionAgentId/rosterNonce are refetch triggers, not body dependencies
  useEffect(() => {
    let cancelled = false;
    // Profile roster + the project's committed agents (ADR 0050), merged:
    // a session on a `project:<id>:<slug>` agent shows the definition's
    // name and capabilities wherever profile agents show theirs.
    void Promise.all([
      desktopApi.agentsList(),
      desktopApi.projectAgentsList(projectId).catch(() => null),
    ])
      .then(([data, project]) => {
        if (cancelled) return;
        const committed = project?.agents ?? [];
        setRoster({
          agents: [...data.agents, ...committed.map(projectAgentAsInfo)],
          defaultAgentId: data.defaultAgentId,
          invalidIds: committed
            .filter((agent) => agent.invalid)
            .map((agent) => agent.id),
          loaded: { profile: true, project: project !== null },
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sessionAgentId, projectId, rosterNonce]);
  // The timeline's rows are memoized: what they render through stays
  // stable until what it reads changes.
  const resolveAgentName = useCallback(
    (agentId: string) =>
      roster.agents.find((agent) => agent.id === rosterAgentId(agentId))?.name,
    [roster.agents],
  );
  const renderAgentIcon = useCallback(
    (agentId: string | null) => {
      const agent = roster.agents.find(
        (candidate) => candidate.id === rosterAgentId(agentId ?? ""),
      );
      return agent ? (
        <HarnessIcon
          harness={agent.harness}
          provider={agent.provider}
          className="size-3.5 text-fg-faint"
        />
      ) : undefined;
    },
    [roster.agents],
  );
  // Response links preview what the chat holds as its chips do.
  const chipsShown = chipView.chips;
  const renderLink = useCallback(
    (props: Parameters<NonNullable<ChatTimelineProps["renderLink"]>>[0]) =>
      renderResponseLink({ ...props, chips: chipsShown }),
    [chipsShown],
  );
  // A chat in another project (the assistant's) opens by its bookmark
  // address; the rest by the timeline's own links.
  const sourceHref = useCallback(
    (source: InputSource) =>
      source.kind === "session" &&
      source.projectId &&
      source.projectId !== projectId
        ? chatBookmarkUrl({
            projectId: source.projectId,
            sessionId: source.sessionId,
          })
        : undefined,
    [projectId],
  );
  const activeAgent = authority
    ? undefined
    : roster.agents.find(
        (agent) =>
          agent.id ===
          rosterAgentId(
            chat.session?.agentId ??
              entry.agentId ??
              defaultAgentId ??
              roster.defaultAgentId ??
              "",
          ),
      );
  // The chat's own agent was deleted (ADR 0314): it stops until the person
  // chooses another. Only said once the list it would be in has arrived.
  const chatAgentId = chat.session?.agentId ?? entry.agentId;
  const agentMissing =
    !authority &&
    Boolean(chatAgentId) &&
    (chatAgentId?.startsWith("project:")
      ? roster.loaded.project
      : roster.loaded.profile) &&
    !roster.agents.some(
      (agent) => agent.id === rosterAgentId(chatAgentId ?? ""),
    );
  // Any available agent can continue this chat, with context handed to
  // its harness. Connected projects use their server's agent catalog.
  const otherAgents = authority
    ? 0
    : roster.agents.filter(
        (agent) =>
          agent.id !== activeAgent?.id && !roster.invalidIds.includes(agent.id),
      ).length;
  // The agent's permission mode (the harness's own) and sandboxing (Work's),
  // shown apart in the inspector (ADR 0182). Profile agents change here;
  // committed and server definitions change in their files.
  const remoteAgent = authority
    ? catalog.data?.items.find(
        (agent) => agent.id === (chat.session?.agentId ?? selectedAgentId),
      )
    : undefined;
  const agentPermissions = agentPermissionView({
    agent: activeAgent,
    remote: authority
      ? {
          sandboxing: remoteAgent?.sandboxing,
          harnessPermissions: remoteAgent?.harnessPermissions,
        }
      : undefined,
  });
  // Unknown roster (fetch pending/failed): stay permissive; the server
  // answers with a friendly error if the harness really can't take it.
  const accepts = activeAgent?.accepts ?? ["image", "document"];
  const {
    addFilesTo,
    transferError,
    setTransferError,
    pendingTransfers,
    pendingTransfersRef,
  } = useComposerFiles({ projectId, accepts, owner: composerRef });
  const [inspected, setInspected] = useState(false);
  const modelCatalog = useQuery({
    queryKey: ["desktop", "agent-models", activeAgent?.id],
    queryFn: () =>
      activeAgent
        ? desktopApi.agentModels(activeAgent.id)
        : Promise.resolve({ models: [] }),
    enabled: inspected && !!activeAgent,
    staleTime: 600_000,
  });
  const selectedModel =
    (chat.session ? chat.session.model : entry.model) || activeAgent?.model;
  const reportedModel = latestReportedModel(chat.timeline);
  // Nothing pinned: the harness runs its own default. Ask it which one, for
  // a new chat right away (that is when the question matters) and for any
  // other chat once its inspector opens.
  const harnessDefault = useAgentDefaultModel({
    projectId,
    agent: activeAgent,
    sessionId: chat.sessionId,
    enabled: !authority && !selectedModel && (inspected || !chat.sessionId),
  });
  const runningModel =
    selectedModel || harnessDefault.data?.model?.id || reportedModel;
  const effortModel = modelCatalog.data?.models.find(
    (model) => model.id === runningModel || model.resolvedId === runningModel,
  );
  // Auth failures offer a one-click re-login only for account-auth agents
  // (OpenRouter PKCE, Claude Code / Codex logins); API-key agents are
  // pointed at Settings by the error text itself. Main runs the failed
  // turn again once the sign-in works, however it came back (a re-login
  // here, `/login` in a terminal, a new key): the person already said what
  // they wanted (ADR 0228). It hears of a failure shown here too (one from
  // before this run, or one it has forgotten), and again on a re-login.
  const latestTurn = chat.timeline.at(-1)?.turn;
  const authFailure =
    !authority &&
    latestTurn?.status === "failed" &&
    latestTurn.error?.kind === "auth"
      ? latestTurn.id
      : undefined;
  const authFailureAgentId = sessionAgentId ?? activeAgent?.id;
  const authFailureSessionId = chat.sessionId;
  const reportAuthFailure = useCallback(() => {
    if (!authFailure || !authFailureSessionId || !authFailureAgentId) return;
    void desktopApi
      .agentAuthFailureShown({
        projectId,
        sessionId: authFailureSessionId,
        turnId: authFailure,
        agentId: authFailureAgentId,
      })
      .catch(() => {});
  }, [authFailure, authFailureSessionId, authFailureAgentId, projectId]);
  useEffect(() => {
    reportAuthFailure();
  }, [reportAuthFailure]);

  // Lurk mode: while the agent works and a tab is visible behind the
  // floating dock, the dock shrinks VERTICALLY to a strip — header, the
  // tail of the timeline (the latest preambles; the timeline sticks to
  // its bottom), composer — so the user can watch the tab. Hovering or
  // focusing the dock expands it; leaving re-shrinks unless focus is
  // inside; focusing/clicking outside shrinks; questions and the end of
  // the turn expand it for good.
  const sectionRef = useRef<HTMLElement>(null);
  const [dockHovered, setDockHovered] = useState(false);
  // Starts true: the dock claims focus when it opens, unless it was started
  // to watch the surface behind it.
  const [dockEngaged, setDockEngaged] = useState(!entry.watchBackdrop);
  // The detached window has no tab behind it; the rest of the screen plays
  // that role. Clicking into another app blurs the window, which lurks the
  // chat while the agent works; clicking the dock brings it back.
  const [windowFocused, setWindowFocused] = useState(() =>
    typeof document === "undefined" ? true : document.hasFocus(),
  );
  useEffect(() => {
    if (!nativeWindow) return;
    const onFocus = () => setWindowFocused(true);
    const onBlur = () => setWindowFocused(false);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, [nativeWindow]);
  const nativeBackdrop = nativeWindow && !windowFocused;
  // Deferred focus may run much later in a hidden/throttled window. Explicit
  // input and external focus changes after it was scheduled own focus. The
  // app's own focus moves (this composer's autofocus, a New Tab greeting
  // its user) are excluded from that authority (lib/app-focus).
  const userInteractionRef = useRef(0);
  // A watching dock leaves focus where it is until the person interacts.
  const watchBackdropInteractionRef = useRef(
    entry.watchBackdrop ? userInteractionRef.current : null,
  );
  // When the person last pressed or typed, and last moved the pointer:
  // only signals that follow real input may fold the dock (lurk). Layout
  // moving under a parked pointer, or a row claiming focus as it lands,
  // fires the same events and must not.
  const lastInputAtRef = useRef(Number.NEGATIVE_INFINITY);
  const lastPointerMoveAtRef = useRef(Number.NEGATIVE_INFINITY);
  useLayoutEffect(() => {
    if (!frontSurface) return;
    const inDock = (target: EventTarget | null) =>
      target instanceof Node &&
      (sectionRef.current?.contains(target) === true ||
        chipRailRef.current?.contains(target) === true);
    const onFocusIn = (event: FocusEvent) => {
      // The app's own moves (this composer's autofocus, a New Tab greeting
      // its user) do not stand in for the person: a pending autofocus still
      // lands. Engagement still follows where focus went.
      if (!appIsMovingFocus()) userInteractionRef.current += 1;
      const inside = inDock(event.target);
      if (inside) {
        setDockEngaged(true);
        return;
      }
      if (!focusMovedByPerson(performance.now() - lastInputAtRef.current))
        return;
      setDockEngaged(false);
    };
    // Clicks on unfocusable chrome (blank pane space) never fire focusin,
    // and a click inside a page moves focus with no input this window
    // sees: the press decides too.
    const pressed = (inside: boolean) => {
      userInteractionRef.current += 1;
      lastInputAtRef.current = performance.now();
      setDockEngaged(inside);
    };
    const onPointerDown = (event: PointerEvent) =>
      pressed(inDock(event.target));
    const stopPagePress = onPagePress(() => pressed(false));
    const onKeyDown = () => {
      userInteractionRef.current += 1;
      lastInputAtRef.current = performance.now();
    };
    // A parked pointer that the dock slid away from is still hovering as
    // far as the person is concerned; the next real move settles it.
    const onMouseMove = (event: MouseEvent) => {
      lastPointerMoveAtRef.current = performance.now();
      const box = sectionRef.current?.getBoundingClientRect() ?? null;
      const outside = pointerLeft({
        clientX: event.clientX,
        clientY: event.clientY,
        box,
        msSinceMove: 0,
      });
      // A webview or a changing overlay can miss the enter event. A real
      // move over the card recovers hover, including slow entry from above.
      const inside =
        inDock(event.target) ||
        inDock(document.elementFromPoint(event.clientX, event.clientY));
      setDockHovered((hovered) => !outside && (inside || hovered));
    };
    // Paste and drop can be the first interaction when invoked through a
    // context menu, accessibility tooling, or automation, so there is no
    // preceding keydown/pointerdown for the autofocus guard to observe.
    // Count the transfer itself before a delayed frame can reclaim focus
    // and reset the contenteditable caret to the start of the draft.
    const onTransfer = () => {
      userInteractionRef.current += 1;
    };
    window.addEventListener("focusin", onFocusIn);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousemove", onMouseMove, true);
    window.addEventListener("paste", onTransfer, true);
    window.addEventListener("drop", onTransfer, true);
    return () => {
      stopPagePress();
      window.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("mousemove", onMouseMove, true);
      window.removeEventListener("paste", onTransfer, true);
      window.removeEventListener("drop", onTransfer, true);
    };
  }, [frontSurface]);

  // Proactive auth health (t3-code-inspired): probed while this chat is
  // the front surface — on agent change, window focus, and OS wake — so
  // an expired session prompts BEFORE a send fails, not after. Only
  // session-auth agents (claude-code/codex account or local logins) get
  // the banner; API keys don't rot on a timer.
  const [authHealth, setAuthHealth] = useState<"ok" | "expired" | "missing">(
    "ok",
  );
  // Main's verdict on whether a one-click re-login flow exists for the
  // active agent; the dock renders it verbatim and never re-derives it.
  const [authReauth, setAuthReauth] = useState(false);
  const [authBannerDismissed, setAuthBannerDismissed] = useState(false);
  // Every re-login-able agent: CLI sessions (claude-code/codex, account
  // or local) and OpenRouter's PKCE key. Plain api-key agents are
  // Settings-only and never bannered.
  const sessionAuthAgent =
    activeAgent &&
    (activeAgent.auth === "account" || activeAgent.auth === "local");
  useEffect(() => {
    if (!frontSurface || !sessionAuthAgent || !activeAgent) {
      setAuthHealth("ok");
      // No probe ran for this agent, so no re-login verdict either — a
      // stale true from the previous agent must not offer a broken flow.
      setAuthReauth(false);
      return;
    }
    let cancelled = false;
    const probe = () => {
      desktopApi
        .agentAuthHealth(activeAgent.id)
        .then((report) => {
          if (cancelled) return;
          setAuthReauth(report.reauth);
          setAuthHealth((previous) => {
            if (previous !== report.health) setAuthBannerDismissed(false);
            return report.health;
          });
        })
        .catch(() => {});
    };
    probe();
    const offWake = desktopApi.onAgentAuthMaybeChanged(probe);
    const offLogin = desktopApi.onAgentLoginFinished((result) => {
      if (result.agentId === activeAgent.id) probe();
    });
    window.addEventListener("focus", probe);
    return () => {
      cancelled = true;
      offWake();
      offLogin();
      window.removeEventListener("focus", probe);
    };
  }, [frontSurface, sessionAuthAgent, activeAgent]);

  // Whether a one-click re-login exists is main's verdict (the auth-health
  // probe reports it); the dock only supplies the label and the launcher.
  const reauth =
    activeAgent && authReauth
      ? {
          label:
            activeAgent.provider === "openrouter"
              ? "Reconnect OpenRouter"
              : `Re-login ${activeAgent.name}`,
          run: () => {
            // Main forgets a failure after a while: the one shown here
            // runs again once this re-login finishes, however old it is.
            reportAuthFailure();
            void desktopApi.agentLogin(activeAgent.id);
          },
        }
      : undefined;

  // isWorking, not isSending: it also covers turns this client didn't start
  // (reloads) and can't stick forever — the server settles orphaned turns.
  // Draft and awaiting-input ride along so every indicator surface shares
  // one signal set. Reported only when a value actually flips (the host
  // dedups too). The outer ChatDock clears flags when the chat is removed;
  // unmounting failed content is not evidence that its agent finished.
  const hasDraft = hasText || pillCount > 0;
  const awaitingInput = chat.requests.some(
    (request) => request.blocking && request.answerable,
  );
  // What the chat left running, for its icon to say while it rests: a
  // watch, subagents still at work, a background command.
  const leftRunning = firstWaiting([
    backgroundCommands.some(
      (command) => command.kind === "watch" && command.status === "running",
    )
      ? "watch"
      : null,
    heldChips.some(
      (chip) => chip.data?.kind === "subagent" && chip.signal === "working",
    )
      ? "subagent"
      : null,
    backgroundCommands.some(
      (command) => command.kind === "command" && command.status === "running",
    )
      ? "command"
      : null,
  ]);
  // A turn whose every running step only waits shows what it waits on:
  // the agent is doing nothing but wait.
  const waitingNow = useMemo(
    () => (chat.isWorking ? currentWait(chat.state, activeTurnId) : null),
    [chat.isWorking, chat.state, activeTurnId],
  );
  const iconActivity = chatActivity({
    working: chat.isWorking,
    awaitingInput,
    waitingNow,
    leftRunning,
  });
  useEffect(() => {
    onSignalsChange(entry.localId, {
      working: chat.isWorking,
      draft: hasDraft,
      awaitingInput,
      activity: iconActivity,
    });
  }, [
    chat.isWorking,
    hasDraft,
    awaitingInput,
    iconActivity,
    entry.localId,
    onSignalsChange,
  ]);
  // Fresh values for the window Escape listener without re-subscribing.
  const entryRef = useRef(entry);
  entryRef.current = entry;
  const onEntryChangeRef = useRef(onEntryChange);
  onEntryChangeRef.current = onEntryChange;
  const onEscapeToFloatingRef = useRef(onEscapeToFloating);
  onEscapeToFloatingRef.current = onEscapeToFloating;

  // A started chat's entry names the agent its session runs on and the
  // harness it is bound to, so the palette's pickers target them, even for
  // a chat older than the project's session list (which they read
  // otherwise). A connected project's agents are the server's, never a
  // local entry's.
  const onSessionAgentRef = useRef(onSessionAgent);
  onSessionAgentRef.current = onSessionAgent;
  const boundHarness = chat.session?.harness ?? undefined;
  useEffect(() => {
    if (
      authority ||
      !sessionAgentId ||
      (sessionAgentId === entry.agentId &&
        (!boundHarness || boundHarness === entry.harness))
    )
      return;
    onSessionAgentRef.current?.(entry.localId, {
      agentId: sessionAgentId,
      ...(boundHarness ? { harness: boundHarness } : {}),
    });
  }, [
    authority,
    sessionAgentId,
    boundHarness,
    entry.agentId,
    entry.harness,
    entry.localId,
  ]);

  // Palette "Send to agent": the entry arrives with the message attached;
  // fire it once on mount and strip it so remounts don't re-send.
  // Sent from elsewhere (the palette), it reaches a working agent the way
  // a message typed here does. Read as it sends: it can come as the chat
  // mounts, before the preference has loaded.
  const sendFromElsewhere = async (
    text: string,
    attachments?: AgentChatAttachment[],
  ) => {
    const queue = await desktopApi
      .getPrefs()
      .then((prefs) => normalizePrefs(prefs).chatQueueMessages)
      .catch(() => false);
    return chat.send(text, attachments, {
      dispatch: queue ? "queue" : "steer",
    });
  };
  const sendRef = useRef(sendFromElsewhere);
  sendRef.current = sendFromElsewhere;
  const pendingSentRef = useRef(false);
  useEffect(() => {
    const pending = entryRef.current.pendingMessage;
    if (!pending || pendingSentRef.current) return;
    pendingSentRef.current = true;
    void sendRef.current(pending.text, pending.attachments);
    onEntryChangeRef.current({
      ...entryRef.current,
      pendingMessage: undefined,
      watchBackdrop: undefined,
    });
  }, []);

  // Closing an empty chat plays the same 250ms collapse as minimizing.
  // Both use an explicit exit keyframe so interrupting dock-in cannot make
  // Chromium skip the collapse transition before the delayed unmount.
  const [closing, setClosing] = useState(false);
  // Minimizing a chat stages the same way as registered close: the collapse
  // plays first, then the mode flips to "min". For a tab this also keeps the
  // workspace re-render, tab switch, strip tab-out, and bubble-in out of the
  // tween's critical path.
  const [minimizing, setMinimizing] = useState(false);
  const minimizingRef = useRef(false);
  const closingRef = useRef(false);
  const expanded =
    !closing &&
    !minimizing &&
    (entry.mode === "partial" || (isTab && tabActive));
  // The visual pose: during a staged tab minimize/close the section
  // renders the floating-dock pose while the entry is still mode "tab",
  // so the exit reads as the tab shrinking away toward the bubble strip.
  const presentsAsTab = isTab && !closing && !minimizing;

  const setMode = (mode: ChatMode) => onEntryChange({ ...entry, mode });

  const animatedMinimize = () => {
    if (minimizingRef.current) return;
    minimizingRef.current = true;
    setMinimizing(true);
    onLeaveStarted?.();
  };

  // The mode flip travels through the entry owner and lands a frame or
  // more later. Clearing `minimizing` before it lands would count the chat
  // as expanded again and replay dock-in between the two poses, so the
  // flag holds until the entry reports "min".
  const finishMinimize = () => {
    if (!minimizingRef.current) return;
    if (entryRef.current.mode !== "min")
      onEntryChangeRef.current({ ...entryRef.current, mode: "min" });
  };
  const finishMinimizeRef = useRef(finishMinimize);
  finishMinimizeRef.current = finishMinimize;
  useEffect(() => {
    if (entry.mode !== "min" || !minimizingRef.current) return;
    minimizingRef.current = false;
    setMinimizing(false);
  }, [entry.mode]);

  // An untouched chat has nothing worth keeping — dismissing it (Escape
  // or the minimize button) closes it instead of parking an empty bubble.
  // A typed-but-unsent draft counts as worth keeping.
  const isEmpty =
    chat.timeline.length === 0 &&
    chat.pending.length === 0 &&
    !chat.isSending &&
    chat.queue.length === 0 &&
    draftRef.current.trim() === "" &&
    pillCount === 0;
  const isEmptyRef = useRef(isEmpty);
  isEmptyRef.current = isEmpty;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const animatedClose = () => {
    if (closingRef.current) return;
    // A folded group closes several tabs. Its host checks their drafts and
    // page leave guards first; a cancelled close must leave this chat visible.
    if (entryRef.current.mode === "tab" && entryRef.current.surfacesCollapsed) {
      onCloseRef.current(entryRef.current.localId);
      return;
    }
    closingRef.current = true;
    onCloseStarted?.();
    onLeaveStarted?.();
    setClosing(true);
  };
  const finishClose = () => {
    if (!closingRef.current) return;
    closingRef.current = false;
    onCloseRef.current(entryRef.current.localId);
  };
  const finishCloseRef = useRef(finishClose);
  finishCloseRef.current = finishClose;
  const animatedCloseRef = useRef(animatedClose);
  animatedCloseRef.current = animatedClose;
  const animatedMinimizeRef = useRef(animatedMinimize);
  animatedMinimizeRef.current = animatedMinimize;

  useEffect(() => {
    registerClose?.(() => animatedCloseRef.current());
  }, [registerClose]);
  useEffect(() => {
    registerMinimize?.(() => animatedMinimizeRef.current());
  }, [registerMinimize]);
  useEffect(() => {
    registerSend?.((message) => void sendRef.current(message));
  }, [registerSend]);
  // A skill from the palette (ADR 0270). With no prose in the composer, the
  // attachments there are what it is for, and go with it; a message being
  // written stays.
  const applySkill = (message: string) => {
    const current = composerRef.current?.read({ trim: false });
    const composed =
      current?.text.trim() === "" && current.attachments.length > 0
        ? takeComposer()
        : null;
    void sendRef.current(
      composed ? `${message}\n${composed.message}` : message,
      composed?.files,
    );
  };
  const applySkillRef = useRef(applySkill);
  applySkillRef.current = applySkill;
  useEffect(() => {
    registerSkill?.((message) => applySkillRef.current(message));
  }, [registerSkill]);
  useEffect(() => {
    registerComposerFocus?.(() => composerRef.current?.focusToType());
  }, [registerComposerFocus]);

  // The composer's "/" and "@" menus (ADR 0274): open while the caret ends
  // a word starting with either, anywhere in the message. Escape closes the
  // menu for that word; the next word opens it again.
  const [trigger, setTrigger] = useState<ComposerTrigger | null>(null);
  const [dismissedTrigger, setDismissedTrigger] =
    useState<ComposerTrigger | null>(null);
  // Every opening reads the catalogs fresh: skills are files that change.
  // Counted as the word starts, so the first read already asks for them.
  const [menuOpenings, setMenuOpenings] = useState(0);
  const openedCharRef = useRef<string | null>(null);
  const readTrigger = useCallback(() => {
    const root = composerRef.current?.element();
    const next =
      root && root.ownerDocument.activeElement === root
        ? triggerAtCaret(root)
        : null;
    if (next && next.char !== openedCharRef.current)
      setMenuOpenings((count) => count + 1);
    openedCharRef.current = next?.char ?? null;
    if (!next) setDismissedTrigger(null);
    setTrigger((current) =>
      current &&
      next &&
      sameTrigger(current, next) &&
      current.query === next.query &&
      current.end === next.end
        ? current
        : next,
    );
  }, []);
  // The caret moving (arrows, a click) and focus leaving count as the word
  // changing, not only typing.
  useEffect(() => {
    const onFocusOut = (event: FocusEvent) => {
      if (event.target !== composerRef.current?.element()) return;
      openedCharRef.current = null;
      setTrigger(null);
    };
    document.addEventListener("selectionchange", readTrigger);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("selectionchange", readTrigger);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, [readTrigger]);
  const menuKind =
    trigger && !sameTrigger(trigger, dismissedTrigger) ? trigger.char : null;
  const [skillsRetry, setSkillsRetry] = useState(0);
  const menuQuery = trigger?.query ?? "";
  // "/" starting a message that holds nothing else: the agent's own
  // commands apply, sent as written.
  const slashAlone =
    menuKind === "/" &&
    pillCount === 0 &&
    draftRef.current.trim() === `/${menuQuery}`;
  // "/" starting the message, before any words (pills may come first).
  const slashLeads =
    menuKind === "/" &&
    draftRef.current.trimStart().startsWith(`/${menuQuery}`);
  // The chat's own commands, offered when the inspector offers them.
  const turnBusy = Boolean(chat.isSending || chat.session?.running);
  // A chat in its terminal runs that CLI: it changes agent in the chat
  // view (ADR 0391).
  const editAgent =
    turnBusy || otherAgents === 0 || entry.terminal === true
      ? undefined
      : onEditAgent;
  // The turn that stopped on a deleted agent runs again once the person
  // has chosen another for the chat, while it is still the latest: the
  // latest turn, past notes after it (the agent switch adds one).
  const lastTurn = [...chat.timeline]
    .reverse()
    .find((group) => group.turn)?.turn;
  const [resume, setResume] = useState<{
    turnId: string;
    fromAgentId: string | null | undefined;
  } | null>(null);
  const retryRef = useRef(chat.retry);
  retryRef.current = chat.retry;
  useEffect(() => {
    if (!resume) return;
    if (lastTurn?.id !== resume.turnId) {
      setResume(null);
      return;
    }
    if (
      agentMissing ||
      !sessionAgentId ||
      sessionAgentId === resume.fromAgentId
    )
      return;
    setResume(null);
    void retryRef.current(resume.turnId);
  }, [resume, lastTurn?.id, agentMissing, sessionAgentId]);
  const chooseAgent =
    agentMissing && editAgent
      ? () => {
          if (
            lastTurn?.status === "failed" &&
            lastTurn.error?.kind === "agent_missing"
          )
            setResume({ turnId: lastTurn.id, fromAgentId: sessionAgentId });
          editAgent();
        }
      : undefined;
  const editModel = turnBusy || !activeAgent ? undefined : onEditModel;
  const editEffort =
    turnBusy || supportedEfforts(activeAgent, effortModel).length === 0
      ? undefined
      : onEditEffort;
  const editPermissionMode =
    agentPermissions.editable && !turnBusy ? onEditPermissionMode : undefined;
  const forkCurrent = activeSessionId ? onForkCurrent : undefined;
  const archiveChat = activeSessionId && !archived ? onArchive : undefined;
  // Status opens this chat's inspector, as the palette's Status does.
  const [ownInspectRequests, setOwnInspectRequests] = useState(0);
  const hasSession = Boolean(chat.session);
  // A Claude Code or Codex chat on this computer may go on in its CLI's own
  // interface (ADR 0391): a fresh one, or one imported from that CLI that
  // Work has not continued (its terminal says so when it has).
  // The CLI a terminal chat runs: the tool it came from, or its agent's.
  const terminalCli = terminalChatCli(
    chat.session?.imported?.harness ?? activeAgent?.harness,
  );
  const terminalAgentId =
    !authority &&
    !isIncognito &&
    !entry.worktree &&
    activeAgent &&
    agentRunsInTerminal(activeAgent) &&
    (!chat.sessionId ||
      (chat.session?.imported?.harness === activeAgent.harness &&
        // Once Work has run a turn, the chat stays Work's.
        !Object.values(chat.state?.turns ?? {}).some(
          (turn) => turn.providerThreadId !== null,
        )))
      ? activeAgent.id
      : undefined;
  // A chat a terminal holds shows its terminal wherever it is opened from
  // (history, search, a link): the flag lives on the open chat, the hold
  // in Work.
  const heldCheck = useRef({ entry, onEntryChange });
  heldCheck.current = { entry, onEntryChange };
  const importedFromCli =
    chat.session?.imported?.harness === "claude-code" ||
    chat.session?.imported?.harness === "codex";
  useEffect(() => {
    if (terminalView || authority || !chat.sessionId || !importedFromCli)
      return;
    let current = true;
    desktopApi
      .terminalChatHolds({ projectId, sessionId: chat.sessionId })
      .then((held) => {
        if (!current || !held) return;
        const { entry: latest, onEntryChange: change } = heldCheck.current;
        if (!latest.terminal) change({ ...latest, terminal: true });
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [terminalView, authority, chat.sessionId, importedFromCli, projectId]);
  const openInTerminal = terminalAgentId
    ? () =>
        onEntryChange({
          ...entry,
          terminal: true,
          ...(chat.sessionId ? {} : { agentId: terminalAgentId }),
        })
    : undefined;
  // Hosts hand new callbacks every render; the rows change only when what
  // is offered does, and run whatever the host gave last.
  const commandRunsRef = useRef({
    editAgent,
    editModel,
    editEffort,
    editPermissionMode,
    forkCurrent,
    archiveChat,
    openInTerminal,
  });
  commandRunsRef.current = {
    editAgent,
    editModel,
    editEffort,
    editPermissionMode,
    forkCurrent,
    archiveChat,
    openInTerminal,
  };
  const offered = {
    agent: Boolean(editAgent),
    model: Boolean(editModel),
    effort: Boolean(editEffort),
    permissions: Boolean(editPermissionMode),
    fork: Boolean(forkCurrent),
    archive: Boolean(archiveChat),
    terminal: Boolean(openInTerminal),
  };
  const chatCommands = useMemo(() => {
    const runs = commandRunsRef;
    const commands: ChatCommand[] = [];
    if (hasSession)
      commands.push({
        id: "session-status",
        label: "Status",
        detail: "Session details and actions",
        icon: CircleDot,
        keywords: ["session", "details", "inspector"],
        run: () => setOwnInspectRequests((count) => count + 1),
      });
    if (offered.agent)
      commands.push({
        id: "switch-agent",
        label: "Agent",
        detail: "Switch this chat's agent",
        icon: Bot,
        keywords: ["switch agent"],
        opens: true,
        run: () => runs.current.editAgent?.(),
      });
    if (offered.model)
      commands.push({
        id: "switch-model",
        label: "Model",
        detail: "Change the model",
        icon: Cpu,
        keywords: ["change model"],
        opens: true,
        run: () => runs.current.editModel?.(),
      });
    if (offered.effort)
      commands.push({
        id: "change-effort",
        label: "Effort",
        detail: "Change how much the model reasons",
        icon: Gauge,
        keywords: ["reasoning", "thinking", "change effort"],
        opens: true,
        run: () => runs.current.editEffort?.(),
      });
    if (offered.permissions)
      commands.push({
        id: "change-permission-mode",
        label: "Permissions",
        detail: "Change what the agent does without asking",
        icon: ShieldCheck,
        keywords: ["permission mode", "approvals"],
        opens: true,
        run: () => runs.current.editPermissionMode?.(),
      });
    if (offered.terminal)
      commands.push({
        id: "open-in-terminal",
        label: "Open in terminal",
        detail: `Go on in ${terminalCli}'s own interface, kept in tmux`,
        icon: SquareTerminal,
        keywords: ["terminal", "tmux", "claude code", "codex", "cli", "tui"],
        run: () => runs.current.openInTerminal?.(),
      });
    if (offered.fork)
      commands.push({
        id: "fork-chat",
        label: "Fork chat",
        detail: "Continue in a copy of this chat",
        icon: GitFork,
        keywords: ["fork", "copy", "branch"],
        run: () => runs.current.forkCurrent?.(),
      });
    if (offered.archive)
      commands.push({
        id: "archive-chat",
        label: "Archive chat",
        detail: "Put this chat away, keeping its transcript",
        icon: Archive,
        keywords: ["archive", "hide"],
        run: () => runs.current.archiveChat?.(),
      });
    return commands;
  }, [
    hasSession,
    offered.agent,
    offered.model,
    offered.effort,
    offered.permissions,
    offered.fork,
    offered.archive,
    offered.terminal,
    terminalCli,
  ]);
  const slashRows = useSlashRows({
    active: menuKind === "/",
    refresh: menuOpenings + skillsRetry,
    projectId,
    agent: activeAgent,
    sessionId: activeSessionId ?? null,
    query: menuQuery,
    alone: slashAlone,
    leads: slashLeads,
    commands: chatCommands,
  });
  // "@" searches where the chat works: its own worktree, or the project.
  const mentionRows = useMentionRows({
    active: menuKind === "@",
    refresh: menuOpenings,
    projectId,
    selfTabKey: `chat:${entry.localId}`,
    selfSessionId: activeSessionId ?? null,
    worktreePath:
      checkout && checkout.kind !== "primary" && checkout.present
        ? checkout.path
        : undefined,
    query: menuQuery,
  });
  const menuRows =
    menuKind === "/"
      ? slashRows
      : menuKind === "@"
        ? mentionRows
        : NO_MENU_ROWS;
  const menuOpen = menuRows.length > 0;
  // A new word, or another query, highlights its first row.
  const [menuSelection, setMenuSelection] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the word and its query are the reset signal
  useEffect(() => setMenuSelection(0), [menuKind, menuQuery]);
  const menuSelected = firstPickable(
    menuRows,
    Math.min(menuSelection, menuRows.length - 1),
  );
  const composerFormRef = useRef<HTMLFormElement>(null);
  const menuId = `composer-menu-${entry.localId}`;
  // The composer keeps the keyboard and names the highlighted row.
  useEffect(() => {
    const root = composerRef.current?.element();
    if (!root) return;
    root.setAttribute("aria-autocomplete", "list");
    if (menuOpen && menuSelected >= 0) {
      root.setAttribute("aria-controls", menuId);
      root.setAttribute("aria-activedescendant", `${menuId}-${menuSelected}`);
    } else {
      root.removeAttribute("aria-controls");
      root.removeAttribute("aria-activedescendant");
    }
  }, [menuOpen, menuSelected, menuId]);

  // Complete the mode change from the animation event instead of starting
  // an unmount timer before React has committed the exit pose. The fallback
  // starts after that commit and only covers a suppressed animation event.
  useEffect(() => {
    if (!closing && !minimizing) return;
    const fallback = window.setTimeout(() => {
      if (closing) finishCloseRef.current();
      else finishMinimizeRef.current();
    }, 500);
    return () => window.clearTimeout(fallback);
  }, [closing, minimizing]);

  const dismiss = () => {
    if (isEmpty) animatedClose();
    else animatedMinimize();
  };

  const takeComposer = (): {
    message: string;
    files: AgentChatAttachment[];
  } | null => {
    if (pendingTransfersRef.current > 0) return null;
    const composed = composerRef.current?.read();
    if (!composed) return null;
    const { message, attachments: files } = composed;
    if (!message && files.length === 0) return null;
    composerRef.current?.clear();
    setRecall(null);
    return { message, files };
  };

  const sendDraft = (now: boolean) => {
    const composed = takeComposer();
    if (!composed) return;
    if (now) void chat.sendNow(composed.message, composed.files);
    else
      void chat.send(composed.message, composed.files, {
        dispatch: queueMessages ? "queue" : "steer",
      });
  };
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    sendDraft(false);
  };
  /** ⌘↵ interrupts the running turn and sends the same way. */
  const submitNow = () => sendDraft(true);

  /** Swap the menu's word for text, or remove it, as typing would (undoable). */
  const replaceWord = (range: Range, text: string) => {
    const root = composerRef.current?.element();
    if (!root) return;
    root.focus({ preventScroll: true });
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.execCommand(text ? "insertText" : "delete", false, text);
  };
  /** What a pick teaches the palette's ranking: the same keys it learns. */
  const recordPick = (row: ComposerMenuRow) => {
    if (!row.usage) return;
    const typed = normalizeCommandQuery(menuQuery).trim();
    void desktopApi
      .paletteRecord({
        key: row.usage,
        ...(typed ? { query: typed } : {}),
        visit: paletteCountsVisit(row.usage),
        projectId,
      })
      .catch(() => {});
  };
  /**
   * A row picked: a skill or a mention becomes a pill where the word was,
   * the chat's commands run and take the word away, and an agent's own
   * command is sent as written (Tab keeps it for its arguments).
   */
  const pickMenuRow = (
    row: ComposerMenuRow | undefined,
    how: "enter" | "tab" | "click",
  ) => {
    if (!row || row.disabled || !trigger) return;
    const range = triggerRange(trigger);
    if (!range) return;
    const { pick } = row;
    if (pick.kind === "retry") {
      setSkillsRetry((count) => count + 1);
      return;
    }
    recordPick(row);
    if (pick.kind === "action") {
      replaceWord(range, "");
      pick.run();
      return;
    }
    if (pick.kind === "command") {
      const command = `/${pick.entry.name}`;
      if (how === "tab") {
        replaceWord(range, `${command} `);
        return;
      }
      replaceWord(range, command);
      sendDraft(false);
      return;
    }
    const attachment =
      pick.kind === "skill" ? skillMention(pick.entry) : pick.attachment;
    composerRef.current?.insertPills(
      [{ ...attachment, id: crypto.randomUUID() }],
      { range },
    );
  };
  /** The menu's keys, before recall and sending: it leads while it is open. */
  const menuKeyDown = (event: KeyboardEvent<HTMLDivElement>): boolean => {
    if (!menuOpen || !trigger) return false;
    const plain =
      !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    if (plain && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const step = event.key === "ArrowDown" ? 1 : -1;
      setMenuSelection(stepPickable(menuRows, menuSelected, step));
      return true;
    }
    // Nothing to pick yet (a catalog still loading): the keys do as usual.
    if (plain && (event.key === "Enter" || event.key === "Tab")) {
      if (menuSelected < 0) return false;
      pickMenuRow(
        menuRows[menuSelected],
        event.key === "Tab" ? "tab" : "enter",
      );
      return true;
    }
    if (event.key === "Escape") {
      setDismissedTrigger(trigger);
      return true;
    }
    // "/review the auth change" typed without looking: Space after a
    // skill's whole name puts it in the message.
    if (plain && event.key === " " && trigger.char === "/" && menuQuery) {
      const typed = menuQuery.toLowerCase();
      const exact = menuRows.find(
        (row) =>
          row.pick.kind === "skill" &&
          row.pick.entry.name.toLowerCase() === typed,
      );
      if (exact) {
        pickMenuRow(exact, "enter");
        return true;
      }
    }
    return false;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const primaryModifier = /Mac/.test(navigator.platform)
      ? event.metaKey
      : event.ctrlKey;
    if (menuKeyDown(event)) {
      event.preventDefault();
      return;
    }
    if (
      event.key === "ArrowUp" &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      if (recallUp()) event.preventDefault();
      return;
    }
    if (
      event.key === "ArrowDown" &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      if (recallDown()) event.preventDefault();
      return;
    }
    // Backspace with no prose left pops the newest pill (the palette's
    // chip-pop) — the input already handles a caret sitting right against
    // a pill; this covers a caret parked elsewhere in an otherwise empty
    // composer. emptyButPills, not the trimmed draft: a blank line
    // (Shift+Enter) trims to an empty draft while a deletable break is
    // still under the caret, and that break must win over the pill.
    if (
      event.key === "Backspace" &&
      draftRef.current.trim().length === 0 &&
      composerRef.current?.emptyButPills() &&
      !event.metaKey &&
      !event.altKey
    ) {
      if (composerRef.current?.removeLastPill()) event.preventDefault();
      return;
    }
    if (event.key !== "Enter") return;
    if (primaryModifier) {
      event.preventDefault();
      submitNow();
      return;
    }
    if (!event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  /**
   * Add a text pill (paste, selection, URL, path, tab) inline at the caret
   * (or where it was dropped); capped like the server.
   */
  const addTextPill = (
    pill: AgentTextAttachment,
    at?: { x: number; y: number },
  ) => {
    const composer = composerRef.current;
    if (!composer) return;
    // The same selection can arrive twice (pulled when the chat came to
    // the front, then pasted): one pill.
    const source = pill.source;
    if (
      source.type === "selection" &&
      composer
        .read()
        .attachments.some(
          (attachment) =>
            attachment.kind === "text" &&
            attachment.source.type === "selection" &&
            attachment.source.filePath === source.filePath &&
            attachment.text.replace(/\r\n?/g, "\n") ===
              pill.text.replace(/\r\n?/g, "\n"),
        )
    ) {
      return;
    }
    if (composer.read().attachments.length >= MAX_ATTACHMENTS) {
      setTransferError(
        "This message already has 32 attachments. Send these first, then paste again.",
      );
      return;
    }
    composer.insertPills([{ ...pill, id: crypto.randomUUID() }], { at });
  };
  const addTextPillRef = useRef(addTextPill);
  addTextPillRef.current = addTextPill;

  const addFiles = (files: File[], at?: { x: number; y: number }) =>
    addFilesTo(composerRef.current, files, at);
  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;

  /**
   * What a paste becomes. Files → media pills (capability-gated); a copy
   * out of one of our editors → a selection pill whatever the size (the
   * file + line range is the point, not the byte count); big text, URLs
   * and file paths → text pills (universal — every harness takes text);
   * ordinary short text → plain text at the caret when the paste is
   * aimed at the composer, nothing otherwise. Returns whether it took
   * the paste.
   */
  const consumePaste = (
    data: DataTransfer | null,
    opts: { intoComposer: boolean },
  ): boolean => {
    const paste = readComposerPaste(data);
    if (paste.kind === "files") {
      addFilesRef.current(paste.files);
      return true;
    }
    if (paste.kind === "pill") {
      addTextPillRef.current(paste.pill);
      return true;
    }
    if (!opts.intoComposer || paste.kind === "nothing") return false;
    composerRef.current?.insertText(paste.text);
    return true;
  };
  const consumePasteRef = useRef(consumePaste);
  consumePasteRef.current = consumePaste;

  /** Paste aimed at the composer: always ours (plain text, pills, files). */
  const onComposerPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (consumePaste(event.clipboardData, { intoComposer: true }))
      event.preventDefault();
  };

  // Paste is ALSO handled at the WINDOW while this chat is the front
  // surface: requiring the caret to be exactly in the composer made "copy
  // a screenshot, click the chat, Cmd+V" silently do nothing. Only pastes
  // aimed at no field at all count — pasting a URL into a settings input
  // must stay a plain paste there.
  useEffect(() => {
    if (!frontSurface) return;
    const onWindowPaste = (event: globalThis.ClipboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      const inField =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable);
      if (inField) return;
      if (
        consumePasteRef.current(event.clipboardData, { intoComposer: false })
      ) {
        event.preventDefault();
      }
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [frontSurface]);

  // Editor selection → pill. When this chat BECOMES the front surface
  // (Cmd+N created it, Cmd+M restored it, the user clicked into it) and an
  // editor has a live selection, that selection arrives as a pill: the
  // reference (file · lines) plus the text itself, since files change and
  // the quote pins what was meant. Pull happens on the transition only, so
  // an idle chat never grabs anything; a repeat of the identical selection
  // is not re-added.
  const lastSelectionPillRef = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the front surface changes only; the pill helpers are stable refs
  useEffect(() => {
    if (!frontSurface) return;
    const selection = readEditorSelection();
    if (!selection) return;
    const key = `${selection.filePath}\u0000${selection.startLine ?? ""}\u0000${selection.text}`;
    if (lastSelectionPillRef.current === key) return;
    lastSelectionPillRef.current = key;
    addTextPillRef.current(
      textPill(
        selection.text,
        {
          type: "selection",
          filePath: selection.filePath,
          ...(selection.startLine !== undefined
            ? { startLine: selection.startLine }
            : {}),
          ...(selection.endLine !== undefined
            ? { endLine: selection.endLine }
            : {}),
        },
        selectionName(selection),
      ),
    );
  }, [frontSurface, pullSelectionNonce]);

  // Drag & drop onto the chat surface attaches too (with a drop cue) —
  // dragging an image in is the first thing many people try.
  const [dropActive, setDropActive] = useState(false);
  const dragDepthRef = useRef(0);

  // Expanding (bubble click, new chat) should land the user ready to type.
  // rAF waits out the `inert` removal — focus() is a no-op on inert subtrees.
  // The composer's attach button opens this hidden picker.
  const fileInputRef = useRef<HTMLInputElement>(null);
  const focusComposerInternally = useCallback(() => {
    moveFocusAsApp(() => composerRef.current?.focus());
  }, []);
  // An action taken in the chat (Retry, an approval, a question's answers
  // sent, a queued message sent now) gives the composer its keys back.
  useComposerFocusReturn({
    section: sectionRef,
    composer: () => composerRef.current?.element() ?? null,
    focusComposer: () => composerRef.current?.focusToType(),
    canReturn: () =>
      expandedRef.current && !sectionRef.current?.closest("[inert]"),
  });
  // Restore to here (ADR 0197): undo the turn and every later one, files
  // included, then hand the person their words back in the composer so
  // they can say it differently straight away.
  const rollback = async (
    turnId: string,
    item: UserMessageItem,
  ): Promise<boolean> => {
    const done = await chat.rollback(turnId);
    if (!done) return false;
    const current = composerRef.current?.read({ trim: false });
    if (
      current &&
      current.text.trim() === "" &&
      current.attachments.length === 0
    ) {
      rewriteText(messageWithAttachmentNames(item.text, item.attachments));
      setRecall(null);
    }
    focusComposerInternally();
    return true;
  };
  expandedRef.current = expanded;
  useEffect(() => {
    if (!expanded) return;
    // The focus-chips shortcut opened it: its first chip, not the composer.
    const chipsFirst = performance.now() - chipsOnExpandRef.current < 1000;
    chipsOnExpandRef.current = Number.NEGATIVE_INFINITY;
    if (
      !chipsFirst &&
      watchBackdropInteractionRef.current === userInteractionRef.current
    )
      return;
    const userInteraction = userInteractionRef.current;
    const frame = requestAnimationFrame(() => {
      if (chipsFirst && chipRailRef.current?.focus()) return;
      if (userInteractionRef.current === userInteraction) {
        focusComposerInternally();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [expanded, focusComposerInternally]);
  // Stepping down from a tab to the floating dock (Escape) keeps the
  // user IN the chat: the tab that surfaces behind it (a New Tab palette
  // autofocuses its input) must not steal focus — Cmd+W right after
  // should still close the chat, and typing should still land here.
  // The surfacing tab may mount (and focus) a couple of frames later,
  // after its pane-in animation — so claim focus now, next frame, and
  // once more after that animation window (tab-in is 200ms).
  // Stepping up from floating into a tab (Cmd+N over a New Tab, expanding)
  // lands the person in the chat too, even when its autofocus never ran:
  // a key pressed before that frame cancels it (as the move's own Cmd+N
  // does on a slow machine), and the move itself focuses nothing.
  const previousModeRef = useRef(entry.mode);
  useEffect(() => {
    const previous = previousModeRef.current;
    previousModeRef.current = entry.mode;
    const steppedDown = previous === "tab" && entry.mode === "partial";
    const steppedUp = previous === "partial" && entry.mode === "tab";
    if (!steppedDown && !steppedUp) return;
    const userInteraction = userInteractionRef.current;
    const focus = () => {
      if (userInteractionRef.current !== userInteraction) return;
      // Stepping up keeps a focus already in the chat (a question's answer).
      if (
        steppedUp &&
        sectionRef.current?.contains(document.activeElement) &&
        document.activeElement !== sectionRef.current
      )
        return;
      focusComposerInternally();
    };
    focus();
    const frame = requestAnimationFrame(focus);
    const timer = window.setTimeout(focus, 260);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [entry.mode, focusComposerInternally]);

  // Window-level so Escape works regardless of what has focus. Escape steps
  // the chat down one size: full tab → floating dock → bubble. At most one
  // chat is the active tab or floating at a time, so at most one listener;
  // open popovers get first dibs via defaultPrevented.
  const escapeTarget = entry.mode === "partial" || (isTab && tabActive);
  useEffect(() => {
    if (!escapeTarget) return;
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (event.defaultPrevented) return;
      // A staged minimize is already in flight; don't fight its timeout.
      if (minimizingRef.current) return;
      event.preventDefault();
      if (entryRef.current.mode === "tab") {
        // Claim focus before the workspace mode flip. The floating pose can
        // commit before the effect below runs; without this synchronous
        // handoff, a Cmd+W in that frame may be attributed to the tab that
        // just surfaced behind the chat.
        focusComposerInternally();
        onEscapeToFloatingRef.current?.(entryRef.current.localId);
        onEntryChangeRef.current({ ...entryRef.current, mode: "partial" });
      } else if (isEmptyRef.current) {
        // Escaping an untouched floating chat closes it — no empty bubble.
        animatedCloseRef.current();
      } else {
        animatedMinimizeRef.current();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [escapeTarget, focusComposerInternally]);

  // The agent works and there is nothing to send: the send button stops it.
  const stopsTurn =
    chat.isWorking &&
    !awaitingInput &&
    !draftRef.current.trim() &&
    pillCount === 0;
  // In a split, a tabbed chat occupies only its (ratio-sized) share of
  // the view; floating chats always overlay the full area.
  const splitPane = presentsAsTab && tabActive && paneRect !== undefined;
  const workDisplay = useWorkDisplay();
  const lurking =
    entry.mode === "partial" &&
    expanded &&
    (backdropTab || nativeBackdrop) &&
    chat.isWorking &&
    !awaitingInput &&
    !dockHovered &&
    (!dockEngaged || nativeBackdrop) &&
    !dropActive;
  lurkingRef.current = lurking;
  // An open question fits the card it is in. Half a tall window is more
  // than a floating card holds, so its body's most is what the timeline and
  // the requests share, less everything else in the requests: the panel's
  // header and Submit and the composer below always show, and only the
  // options scroll. Everything else is measured around the question's own
  // box, which glides after its body (aroundQuestionBody).
  const requestsRef = useRef<HTMLDivElement>(null);
  const requestsContentRef = useRef<HTMLDivElement>(null);
  const asking = shownQuestions.length > 0;
  useLayoutEffect(() => {
    const requests = requestsRef.current;
    const content = requestsContentRef.current;
    const section = sectionRef.current;
    if (!asking || !requests || !content || !section) return;
    const timeline = section.querySelector<HTMLElement>(".cat-timeline");
    let applied: number | undefined;
    const fit = () => {
      const body = requests.querySelector<HTMLElement>(
        "[data-question-body]:not([inert] *)",
      );
      if (!body) return;
      const room = requests.clientHeight + (timeline?.offsetHeight ?? 0);
      const most = Math.floor(room - aroundQuestionBody({ content, body }));
      // Rounding moves the sum a pixel either way; that is no new room.
      if (applied !== undefined && Math.abs(most - applied) < 2) return;
      applied = most;
      requests.style.setProperty(
        "--cat-question-max-height",
        `max(8rem, min(50vh - 7rem, ${most}px))`,
      );
    };
    fit();
    const observer = new ResizeObserver(fit);
    for (const node of [section, requests, content, timeline])
      if (node) observer.observe(node);
    return () => {
      observer.disconnect();
      requests.style.removeProperty("--cat-question-max-height");
    };
  }, [asking]);
  return (
    <div
      className={`pointer-events-none absolute ${presentsAsTab ? "z-10" : "z-30"} flex flex-col items-center justify-end ${
        arriving
          ? "transition-none"
          : splitResizing
            ? "transition-[padding] duration-250 ease-standard"
            : "transition-[padding,left,right,top,bottom] duration-250 ease-standard"
      } ${
        splitPane && paneRect
          ? `border-border p-0 ${paneInnerBorders(paneRect)}`
          : presentsAsTab
            ? "inset-0 p-0"
            : "inset-0 px-6 pb-16 pt-3"
      }`}
      style={splitPane && paneRect ? paneInsets(paneRect) : undefined}
    >
      <section
        ref={sectionRef}
        onClick={(event) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.shiftKey ||
            !(event.target instanceof HTMLElement) ||
            event.target.closest(
              'a, button, input, textarea, select, label, [contenteditable], [role="button"], [role="dialog"], [role="menu"], pre, code',
            ) ||
            !window.getSelection()?.isCollapsed ||
            [...event.target.childNodes].some(
              (node) =>
                node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
            )
          )
            return;
          focusComposerInternally();
        }}
        onKeyDown={(event) => {
          if (
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            (event.target instanceof Element &&
              event.target.closest(
                '[role="dialog"], [role="menu"], [role="listbox"]',
              ))
          )
            return;
          const navigation = messageNavigation.current;
          const move = matchesBinding(
            event,
            keybindings["chat-previous-message"],
          )
            ? navigation?.previous
            : matchesBinding(event, keybindings["chat-next-message"])
              ? navigation?.next
              : undefined;
          if (!move) return;
          event.preventDefault();
          move(event.repeat);
        }}
        onMouseEnter={() => setDockHovered(true)}
        onMouseLeave={(event) => {
          // Only a pointer that actually went elsewhere ends the hover;
          // a leave the layout produced keeps the dock where it is.
          if (
            pointerLeft({
              clientX: event.clientX,
              clientY: event.clientY,
              box: event.currentTarget.getBoundingClientRect(),
              msSinceMove: performance.now() - lastPointerMoveAtRef.current,
            })
          )
            setDockHovered(false);
        }}
        onMouseDownCapture={onFocusRequest}
        onDragEnter={(event) => {
          if (!isComposerTransfer(event.dataTransfer)) return;
          event.preventDefault();
          dragDepthRef.current += 1;
          setDropActive(true);
        }}
        onDragOver={(event) => {
          if (!isComposerTransfer(event.dataTransfer)) return;
          event.preventDefault();
        }}
        onDragLeave={() => {
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) setDropActive(false);
        }}
        onDrop={(event) => {
          // Acceptance follows the transfer itself, not dropActive: that
          // state only paints the cue and may not have committed yet when a
          // quick dragenter → drop sequence completes in one browser turn.
          if (!isComposerTransfer(event.dataTransfer)) return;
          // A question's answer box took the drop for itself.
          const claimed = event.isDefaultPrevented();
          event.preventDefault();
          dragDepthRef.current = 0;
          setDropActive(false);
          if (claimed) return;
          // Dropped onto the composer itself: the pill lands where the
          // pointer let go; anywhere else on the chat: at the caret/end.
          const overComposer =
            event.target instanceof HTMLElement &&
            event.target.closest("[data-composer-input]") !== null;
          const at = overComposer
            ? { x: event.clientX, y: event.clientY }
            : undefined;
          const tab = tabPillFromDrag(event.dataTransfer);
          if (tab) {
            addTextPill(tab, at);
            return;
          }
          addFiles(filesFrom(event.dataTransfer), at);
        }}
        data-palette-target={(paletteTargeted && !isTab) || undefined}
        data-floating-chat={entry.mode === "partial" || undefined}
        // The size its person dragged (styles.css reads the width).
        style={
          floatingSize
            ? ({
                "--floating-chat-width": `${floatingSize.width}px`,
                "--floating-chat-height": `${floatingSize.height}px`,
              } as CSSProperties)
            : undefined
        }
        data-chat-tab={(presentsAsTab && tabActive) || undefined}
        // Which half of a split it fills: its side by the divider stays
        // square when it takes the frame's corners (styles.css).
        data-pane-edges={
          splitPane && paneRect ? paneOuterEdges(paneRect) : undefined
        }
        data-lurking={lurking || undefined}
        data-chat-local-id={entry.localId}
        data-chat-project={projectId}
        onAnimationEnd={(event) => {
          if (
            event.target !== event.currentTarget ||
            event.animationName !== "dock-out"
          ) {
            return;
          }
          if (closing) finishCloseRef.current();
          else if (minimizing) finishMinimizeRef.current();
        }}
        // Growing into a tab, its card's edge (border, corners, shadow) and
        // colour ease into the tab's along with its size: nothing switches
        // off in the first frame.
        className={`pointer-events-auto relative flex w-full origin-bottom flex-col overflow-hidden duration-250 ease-standard ${
          presentsAsTab
            ? "h-full max-w-full rounded-none border border-bg bg-bg"
            : `${
                lurking
                  ? "h-44"
                  : "h-[min(var(--floating-chat-height,560px),100%)]"
              } max-w-3xl rounded-2xl border bg-bg-raised shadow-2xl ${
                paletteTargeted && !isTab ? "border-accent" : "border-border"
              }`
        } ${
          closing || minimizing
            ? "pointer-events-none translate-y-4 scale-[0.985] opacity-0 transition-[max-width,height,opacity,translate,scale,background-color,border-radius,border-color,box-shadow] animate-dock-out"
            : expanded
              ? `${EXPANDED_POSE} ${dockEntrance ? "animate-dock-in" : ""}`
              : presentsAsTab
                ? // Behind another tab: hidden at once, as a page is, in its
                  // own settled pose. Nothing about its box changes, so
                  // bringing it forward shows it in the same frame. Preserve its
                  // laid-out transcript too: resuming
                  // a skipped long Markdown tree can stall the return frame.
                  `${EXPANDED_POSE} invisible pointer-events-none`
                : // Minimized: kept (drafts, scroll,
                  // queued sends) but skipped by style, layout and paint,
                  // which a long transcript otherwise pays on every frame
                  // while it streams (docs/performance.md). The skip is a
                  // discrete step after the fade, so content stays drawn
                  // through it, whichever exit led here. Only this
                  // state transitions it: coming back, a transition's first
                  // frame would still skip the chat as it focuses its
                  // composer.
                  "pointer-events-none translate-y-4 scale-[0.985] opacity-0 transition-[max-width,height,opacity,translate,scale,background-color,border-radius,border-color,box-shadow,content-visibility] transition-discrete [content-visibility:hidden]"
        }`}
        aria-label={title}
        aria-hidden={!expanded}
        inert={!expanded ? true : undefined}
      >
        {entry.mode === "partial" && expanded && !lurking && (
          <FloatingChatResize />
        )}
        <span className="sr-only" aria-live="polite">
          {activity ?? lastReplyText(chat.timeline)}
        </span>
        {/* Drop cue: an accent dashed veil while files hover the chat. */}
        {dropActive && (
          <div className="pointer-events-none absolute inset-2 z-20 grid animate-fade-in place-items-center rounded-xl border-2 border-dashed border-accent/60 bg-accent/5">
            <span className="rounded-full border border-border bg-bg-raised px-3 py-1.5 text-xs text-fg">
              Drop to attach
            </span>
          </div>
        )}
        {/* The tab already names the chat — in tab mode the header collapses
          and its controls float over the timeline's top-right corner. */}
        <div
          data-testid="chat-status-chrome"
          // Its controls open popovers that keep focus while they are open.
          {...{ [OWN_FOCUS_ATTR]: "" }}
          className={`flex shrink-0 items-center gap-2 border-b px-3 transition-[height,border-color] duration-250 ease-standard ${presentsAsTab ? "h-0 border-transparent" : terminalView ? "h-10 border-border" : "h-12 border-border"}`}
        >
          <header
            // Fades with the header's collapse rather than vanishing first.
            className={`min-w-0 flex-1 overflow-hidden text-xs font-semibold transition-[opacity,visibility] duration-150 ease-standard ${presentsAsTab ? "invisible opacity-0" : ""}`}
            aria-hidden={presentsAsTab}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="flex min-w-0 flex-col leading-tight">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate">{title}</span>
                  {isIncognito && (
                    <span
                      className="flex shrink-0 items-center gap-1 rounded-full border border-border-strong bg-bg-inset px-1.5 py-0.5 text-[10px] font-medium text-fg-muted"
                      title="Incognito: stays on this machine, never synced to a linked server"
                      data-testid="chat-incognito-badge"
                    >
                      <Ghost className="size-3" />
                      Incognito
                    </span>
                  )}
                  {chat.session?.owner === "project" && (
                    <ShortcutHint label="Project chat: everyone in the project can see and continue it">
                      <span
                        className="flex shrink-0 items-center gap-1 rounded-full border border-border-strong bg-bg-inset px-1.5 py-0.5 text-[10px] font-medium text-fg-muted"
                        data-testid="chat-project-badge"
                      >
                        <Box className="size-3" />
                        Project
                      </span>
                    </ShortcutHint>
                  )}
                </span>
                {projectName && !terminalView && (
                  <span className="max-w-40 truncate text-[10px] font-normal text-fg-faint">
                    {projectName}
                  </span>
                )}
              </span>
            </span>
          </header>
          {/* Agent progress sits immediately left of the chat control bar;
          both stay above timeline content scrolled beneath them. */}
          <div
            data-testid="chat-status-controls"
            data-chat-controls=""
            className={`z-10 flex shrink-0 items-center gap-1 ${presentsAsTab ? "absolute right-2 top-2" : "relative"}`}
          >
            <TodoProgress
              todos={chat.session?.todos ?? []}
              useDismiss={usePopoverDismiss}
            />
            <span className="flex items-center gap-0.5 rounded-lg border border-border bg-bg-raised p-0.5">
              {terminalView && chipSession && chipView.chips.length > 0 && (
                <TerminalChips count={chipView.chips.length}>
                  <ChipRail
                    chips={chipView.chips}
                    visible={expanded && frontSurface && !lurking}
                    source={chipView.source}
                    session={chipView.session}
                    failure={chipView.failure}
                    {...(chipView.access ? { access: chipView.access } : {})}
                    onOpen={openChipFromRail}
                    onCustomize={customizeChips}
                    onLeave={leaveChips}
                    register={registerChipRail}
                  />
                </TerminalChips>
              )}
              <ChatViewToggle
                projectId={projectId}
                entry={entry}
                cli={terminalCli}
                tmuxSession={terminalTmux}
                onOpenInTerminal={openInTerminal}
                onEntryChange={onEntryChange}
              />
              <SessionInspector
                compact={terminalView}
                projectId={projectId}
                onOpenArtifact={(target) => onLinkClick?.(target, "tab")}
                awaitingInput={awaitingInput}
                session={chat.session}
                fallbackTitle={title}
                harness={activeAgent?.harness ?? boundHarness}
                provider={activeAgent?.provider}
                environmentLabel={activeEnvironmentLabel}
                environmentControl={
                  authority &&
                  chat.sessionId &&
                  compatibleEnvironments.length > 1 ? (
                    <AgentEnvironmentControl
                      projectId={projectId}
                      sessionId={chat.sessionId}
                      agentId={chat.session?.agentId ?? undefined}
                      currentEnvironment={
                        chat.session?.environment ?? undefined
                      }
                      currentEnvironmentLabel={activeEnvironmentLabel}
                      busy={chat.isWorking}
                    />
                  ) : chat.session?.environment ? (
                    <span
                      className="flex min-w-0 items-center gap-1.5 text-fg"
                      data-testid="chat-environment-badge"
                    >
                      {onThisMachine ? (
                        <Laptop className="size-3" />
                      ) : (
                        <Server className="size-3" />
                      )}
                      <span className="truncate">{activeEnvironmentLabel}</span>
                    </span>
                  ) : authority || compatibleEnvironments.length > 1 ? (
                    <select
                      aria-label={authority ? "Run on" : "Environment"}
                      data-testid="chat-environment-select"
                      value={selectedEnvironment ?? ""}
                      onChange={(event) =>
                        setSelectedEnvironment(event.target.value)
                      }
                      className="max-w-36 rounded-md border border-border bg-bg-inset px-1.5 py-0.5 text-[10px] font-medium text-fg-muted outline-none"
                    >
                      {(authority
                        ? (environmentQuery.data?.items.filter(
                            (item) => item.allowed,
                          ) ?? [])
                        : compatibleEnvironments
                      ).map((environment) => (
                        <option
                          key={environment.name}
                          value={environment.name}
                          disabled={
                            !environment.available || !environment.compatible
                          }
                        >
                          {environment.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    activeEnvironmentLabel
                  )
                }
                onManageConnections={
                  activeEnvironment ? () => setConnectionsOpen(true) : undefined
                }
                agentName={
                  authority
                    ? (catalog.data?.items.find(
                        (agent) =>
                          agent.id ===
                          (chat.session?.agentId ?? selectedAgentId),
                      )?.name ?? "Project agent")
                    : (activeAgent?.name ??
                      (agentMissing ? "Deleted agent" : "Unknown agent"))
                }
                model={
                  (selectedModel &&
                    modelId(selectedModel, modelCatalog.data?.models)) ||
                  (harnessDefault.data?.model
                    ? defaultModelLabel(activeAgent, harnessDefault.data.model)
                    : reportedModel ||
                      defaultModelLabel(activeAgent, undefined))
                }
                modelIsDefault={
                  !selectedModel &&
                  Boolean(harnessDefault.data?.model || reportedModel)
                }
                reportedModel={
                  sameModel(reportedModel, runningModel) ? null : reportedModel
                }
                onInspect={() => {
                  setInspected(true);
                  setMoveCheckNonce((value) => value + 1);
                }}
                effort={
                  effectiveEffort(
                    activeAgent,
                    (chat.session ? chat.session.modelEffort : entry.effort) ??
                      activeAgent?.effort,
                    effortModel,
                  ) ?? "Unavailable"
                }
                onEditAgent={editAgent}
                agentDisabledReason={
                  otherAgents > 0 && (chat.isSending || chat.session?.running)
                    ? "Agent can be changed after the current turn finishes."
                    : undefined
                }
                onEditModel={editModel}
                onEditEffort={editEffort}
                permissionMode={agentPermissions.permissionMode}
                sandboxing={agentPermissions.sandboxing}
                onEditPermissionMode={editPermissionMode}
                permissionModeDisabledReason={
                  !agentPermissions.permissionMode
                    ? undefined
                    : !agentPermissions.editable
                      ? agentPermissions.readOnlyReason
                      : chat.isSending || chat.session?.running
                        ? "The permission mode can be changed after the current turn finishes."
                        : undefined
                }
                modelDisabledReason={
                  chat.isSending || chat.session?.running
                    ? "Finish the current turn to change the model."
                    : !activeAgent
                      ? "Choose an agent to select a model."
                      : undefined
                }
                effortDisabledReason={
                  chat.isSending || chat.session?.running
                    ? "Reasoning can be changed after the current turn finishes."
                    : supportedEfforts(activeAgent, effortModel).length === 0
                      ? "This model does not offer a reasoning setting."
                      : undefined
                }
                worktree={!authority && inWorktree}
                folder={
                  authority ? undefined : (
                    <ChatFolder
                      projectId={projectId}
                      sessionId={activeSessionId}
                      busy={Boolean(chat.isSending || chat.session?.running)}
                      draftWorktree={worktreeDraft}
                      onDraftWorktreeChange={(worktree) =>
                        onEntryChange({
                          ...entry,
                          worktree: worktree || undefined,
                        })
                      }
                    />
                  )
                }
                incognito={isIncognito}
                openRequest={(inspectRequestNonce ?? 0) + ownInspectRequests}
                moving={moveState.moving}
                moveError={moveState.canMove ? moveState.reason : undefined}
                moveDisabledReason={
                  moveState.canMove
                    ? null
                    : (moveState.reason ?? "Session cannot move to a server")
                }
                onMove={
                  // A connected project's chats already live on its server;
                  // moving them is the Environment control (ADR 0098).
                  activeSessionId && !authority
                    ? () => {
                        if (!moveState.canMove || moveState.moving) return;
                        setMoveState((current) => ({
                          ...current,
                          moving: true,
                        }));
                        void desktopApi
                          .sessionMoveToServer(projectId, activeSessionId)
                          .then(() =>
                            setMoveState({
                              canMove: false,
                              reason: "This session now runs on the server",
                              moving: false,
                            }),
                          )
                          .catch((error) =>
                            setMoveState({
                              canMove: true,
                              reason:
                                error instanceof Error
                                  ? error.message
                                  : "The session could not be moved",
                              moving: false,
                            }),
                          );
                      }
                    : undefined
                }
                onFork={forkCurrent}
                onArchive={activeSessionId ? onArchive : undefined}
                archived={archived}
                onOpenParent={onOpenParent}
              />
              {isTab && onUnsplit && (
                <ShortcutHint
                  label="Full width"
                  shortcut={formatBinding(keybindings["split-view"])}
                >
                  <button
                    type="button"
                    className="grid size-7 cursor-pointer place-items-center rounded-md text-fg-muted transition-colors duration-150 hover:bg-bg-overlay hover:text-fg"
                    onClick={onUnsplit}
                    aria-label="Full width"
                  >
                    <Columns2 className="size-3.5" />
                  </button>
                </ShortcutHint>
              )}
              <ShortcutHint
                label={isTab ? "Pop out to floating chat" : "Open as tab"}
                shortcut={
                  isTab ? "Esc" : formatBinding(keybindings["chat-to-tab"])
                }
              >
                <button
                  type="button"
                  className="grid size-7 cursor-pointer place-items-center rounded-md text-fg-muted transition-colors duration-150 hover:bg-bg-overlay hover:text-fg"
                  onClick={() => setMode(isTab ? "partial" : "tab")}
                  aria-label={
                    isTab ? "Pop out to floating chat" : "Open as tab"
                  }
                >
                  {isTab ? (
                    <PictureInPicture2 className="size-3.5" />
                  ) : (
                    <Maximize2 className="size-3.5" />
                  )}
                </button>
              </ShortcutHint>
              <ShortcutHint
                label={isEmpty ? "Close chat" : "Minimize to bubble"}
                shortcut={formatBinding(
                  keybindings[isEmpty ? "close-tab" : "toggle-chat-minimized"],
                )}
              >
                <button
                  type="button"
                  className="grid size-7 cursor-pointer place-items-center rounded-md text-fg-muted transition-colors duration-150 hover:bg-bg-overlay hover:text-fg"
                  onClick={dismiss}
                  aria-label={
                    isEmpty ? "Close chat" : "Minimize chat to bubble"
                  }
                >
                  <Minus className="size-3.5" />
                </button>
              </ShortcutHint>
            </span>
          </div>
        </div>
        {/* The scroller spans the whole surface, so its scrollbar sits at
          the edge of the tab or the floating panel (which the dock host
          widens past the column, styles.css), while everything else keeps
          a centered, readable column. */}
        <div className="relative isolate flex min-h-0 w-full flex-1 flex-col">
          <ThemeBackdrop surface="chat" />
          <ClosingCollapsible open={visibleWatchers.length > 0}>
            <div
              ref={watchersBody}
              className={`mx-auto flex w-full shrink-0 flex-wrap gap-1 border-b border-border-subtle px-3 py-2 ${
                isTab ? "max-w-4xl" : "max-w-3xl"
              }`}
              data-testid="chat-watchers"
            >
              {shownWatchers.map(({ item: watcher, present }) => (
                <ClosingCollapsible key={watcher.id} open={present}>
                  <span
                    data-watcher-id={watcher.id}
                    className="inline-flex min-w-0 items-center gap-1.5 rounded-md bg-bg-overlay px-2 py-1 text-[11px] text-fg-muted"
                    title={`${watcher.triggerKinds.join(", ")} · ${watcher.environment ?? "Default environment"}`}
                  >
                    <Hourglass
                      className={`size-3 shrink-0 ${
                        watcher.status === "active"
                          ? "text-accent"
                          : "text-fg-faint"
                      }`}
                    />
                    <button
                      type="button"
                      className="max-w-48 truncate rounded hover:underline"
                      onClick={() =>
                        onLinkClick?.(`artifact:${watcher.id}`, "tab")
                      }
                    >
                      {watcher.workflowName}
                    </button>
                    <span
                      className="text-fg-faint"
                      title={
                        watcher.expiresAt
                          ? `Expires ${new Date(watcher.expiresAt).toLocaleString()}`
                          : undefined
                      }
                    >
                      {watcher.status}
                    </span>
                    {watcher.nextRunAt && (
                      <span>
                        Next · {new Date(watcher.nextRunAt).toLocaleString()}
                      </span>
                    )}
                    {watcher.lastRun && (
                      <button
                        type="button"
                        className={`rounded hover:underline ${watcher.lastRun.status === "failed" ? "text-danger" : "text-fg-muted"}`}
                        onClick={() =>
                          onLinkClick?.(`run:${watcher.lastRun?.id}`, "tab")
                        }
                      >
                        Last run · {watcher.lastRun.status}
                      </button>
                    )}
                    {watcher.lastError && (
                      <span
                        className="max-w-64 truncate text-danger"
                        title={watcher.lastError}
                      >
                        {watcher.lastError}
                      </span>
                    )}
                    {(watcher.status === "active" ||
                      watcher.status === "paused") && (
                      <button
                        type="button"
                        className="ml-0.5 grid size-4 cursor-pointer place-items-center rounded text-fg-faint hover:bg-bg-muted hover:text-fg"
                        aria-label={`Stop watcher ${watcher.workflowName}`}
                        disabled={watcherQuery.stop.isPending}
                        data-disabled-reason="Stopping this watcher"
                        onClick={() => watcherQuery.stop.mutate(watcher.id)}
                      >
                        <X className="size-3" />
                      </button>
                    )}
                  </span>
                </ClosingCollapsible>
              ))}
            </div>
          </ClosingCollapsible>
          {watcherQuery.stop.error && (
            <p
              role="alert"
              className={`px-3 py-2 text-xs text-danger ${floatingColumn}`}
            >
              {watcherQuery.stop.error.message}
            </p>
          )}
          {/* A terminal chat (ADR 0391): its CLI's own interface where the
            transcript would be; its chips sit in the header's menu. */}
          {terminalView ? (
            <TerminalChatPane
              projectId={projectId}
              entry={entry}
              cli={terminalCli}
              visible={expanded && frontSurface && !lurking}
              tab={isTab}
              className={lurking ? "hidden" : "min-h-0 flex-1"}
              onTmuxSession={setTerminalTmux}
              onEntryChange={onEntryChange}
            />
          ) : (
            <ResourceLinkBoundary
              projectId={projectId}
              onOpen={(url, mode) => onLinkClick?.(url, mode)}
            >
              <ChatTimeline
                visible={expanded && !lurking}
                focusMessageId={entry.focusMessageId}
                backgroundCommands={backgroundCommands}
                className={lurking ? "hidden" : "min-h-0 flex-1"}
                contentClassName={`transition-[max-width,padding-top] duration-250 ease-standard ${
                  isTab
                    ? "mx-auto w-full max-w-4xl pt-12"
                    : "mx-auto w-full max-w-3xl"
                }`}
                timeline={chat.timeline}
                isLoading={chat.isLoading}
                isReconnecting={chat.connectionLost}
                requests={chat.state?.requests}
                pending={chat.pending}
                activeTurnId={activeTurnId}
                activity={
                  chat.connectionLost || awaitingInput ? undefined : activity
                }
                workDisplay={workDisplay}
                queue={chat.queue}
                onEditQueued={chat.editQueued}
                onCancelQueued={chat.cancelQueued}
                onSendQueuedNow={chat.sendQueuedNow}
                onSteerNow={chat.steerNow}
                onHoldQueued={chat.holdQueued}
                onRetry={(turnId) => void chat.retry(turnId)}
                onInterrupt={(turnId) => void chat.interrupt(turnId)}
                onRollback={rollback}
                onResendFailed={(commandId) =>
                  void chat.resendFailed(commandId)
                }
                onDismissFailed={chat.dismissFailed}
                hasOlder={chat.hasOlder}
                isLoadingOlder={chat.isLoadingOlder}
                onLoadOlder={chat.loadOlder}
                onReauth={reauth?.run}
                reauthLabel={reauth?.label}
                onChooseAgent={chooseAgent}
                resolveAgentName={resolveAgentName}
                renderAgentIcon={renderAgentIcon}
                sourceHref={sourceHref}
                renderAttachment={sentPill}
                presentUserMessage={presentSkillMessage}
                Hint={ShortcutHint}
                error={chat.error?.message ?? null}
                emptyState={emptyPrompt.empty}
                onLinkClick={onLinkClick}
                renderLink={renderLink}
                renderImage={renderImage}
                onFileClick={onFileClick}
                resolveToolIcon={resolveToolIcon}
                onFork={entry.sessionId ? onFork : undefined}
                onReadAloud={readAloud}
                readingAloud={readingAloud}
                registerMessageNavigation={registerNavigation}
              />
            </ResourceLinkBoundary>
          )}
          {/* The strip has room for one line: what the agent is doing now
            (the timeline's activity row, with its spinner), never a slice
            of the transcript that happens to fit. */}
          {lurking && (
            <div
              data-testid="lurk-status"
              className={`flex min-h-0 flex-1 items-center gap-2 px-4 text-xs text-fg-muted ${floatingColumn}`}
            >
              <LoaderCircle
                className="size-4 shrink-0 animate-spin"
                aria-hidden="true"
              />
              <ActivityText text={activity ?? "Working…"} />
            </div>
          )}
          {runtimeSettingsError ? (
            <div className={floatingColumn}>
              <p
                role="alert"
                className="mx-4 mb-2 rounded-md border border-danger/20 bg-danger/5 px-3 py-2 text-xs text-danger"
              >
                Could not update chat settings: {runtimeSettingsError}
              </p>
            </div>
          ) : null}
          {/* Keep the composer clear of the bubble UI: bottom padding for
            the expanded strip, side padding for the corner bubble. */}
          <div
            // Only a chat in front eases: one behind another tab is laid
            // out but not drawn, and easing its padding there resized its
            // chips on every frame of a motion nobody sees.
            className={`flex min-h-0 w-full flex-col ${arriving || !frontSurface ? "" : "transition-[max-width,padding] duration-250 ease-standard"} ${
              isTab
                ? `mx-auto max-w-4xl ${
                    bubbleClearance === "strip"
                      ? "pb-[52px]"
                      : bubbleClearance === "corner"
                        ? "px-16"
                        : ""
                  }`
                : "mx-auto max-w-3xl"
            }`}
          >
            {/* The chips (ADR 0239): what the chat holds, recorded and
              made, above its composer. They yield while the dock lurks (its
              few rows belong to the latest activity), CSS-folded rather
              than unmounted so their motion state survives the lurk. */}
            {chipSession && !terminalView && (
              // One column no wider than the composer: an auto column
              // would grow to a wide chip's whole title and spill past it.
              <div
                className={`grid shrink-0 grid-cols-1 transition-[grid-template-rows,opacity] duration-250 ease-standard ${
                  lurking
                    ? "grid-rows-[0fr] opacity-0"
                    : "grid-rows-[1fr] opacity-100"
                }`}
                inert={lurking ? true : undefined}
              >
                <div
                  className={`min-h-0 min-w-0 ${lurking ? "overflow-hidden" : ""}`}
                >
                  <ChipRail
                    chips={chipView.chips}
                    visible={expanded && frontSurface && !lurking}
                    source={chipView.source}
                    session={chipView.session}
                    failure={chipView.failure}
                    {...(chipView.access ? { access: chipView.access } : {})}
                    onOpen={openChipFromRail}
                    onCustomize={customizeChips}
                    onLeave={leaveChips}
                    register={registerChipRail}
                  />
                </div>
              </div>
            )}
            {!terminalView && (
              <>
                {authority &&
                  !chat.sessionId &&
                  catalog.data?.startingActions.map((action) => (
                    <button
                      type="button"
                      key={`${action.label}:${action.prompt}`}
                      className="mx-3 mb-2 rounded border border-border px-3 py-2 text-left text-xs hover:bg-bg-overlay"
                      onClick={() => {
                        setRemoteAgentId(action.agentId);
                        rewriteText(action.prompt);
                      }}
                    >
                      {action.label}
                    </button>
                  ))}
                {authority && !chat.sessionId && (
                  <label className="mx-3 mb-2 block text-xs text-fg-muted">
                    Project agent
                    <select
                      aria-label="Project agent"
                      value={selectedAgentId ?? ""}
                      onChange={(event) => {
                        setRemoteAgentId(event.target.value);
                        setSelectedEnvironment(undefined);
                      }}
                      className="ml-2 rounded border border-border bg-bg px-2 py-1 text-fg"
                    >
                      <option value="" disabled>
                        Choose an agent
                      </option>
                      {catalog.data?.items.map((agent) => (
                        <option
                          key={agent.id}
                          value={agent.id}
                          disabled={!agent.available}
                        >
                          {agent.name}
                          {agent.available ? "" : " (unavailable)"}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {authority && !chat.sessionId && catalog.isError && (
                  <div role="alert" className="mx-3 mb-2 text-xs text-danger">
                    <p>Could not load this project's assistants.</p>
                    <button
                      type="button"
                      className="mt-1 underline"
                      onClick={() => void catalog.refetch()}
                    >
                      Try again
                    </button>
                  </div>
                )}
                {authority &&
                  !chat.sessionId &&
                  catalog.data &&
                  !catalog.isError &&
                  !catalog.data.items.some((agent) => agent.available) && (
                    <div
                      role="status"
                      className="mx-3 mb-2 text-xs text-fg-muted"
                    >
                      <p>No assistant is ready for this project.</p>
                      {catalog.data.items.map((agent) => (
                        <p key={agent.id} className="mt-1">
                          {catalog.data.items.length > 1
                            ? `${agent.name}: `
                            : ""}
                          {agent.reason ??
                            (agent.environments.items.some(
                              (item) => item.allowed,
                            )
                              ? "An allowed place to run is unavailable. Connect this device below if offered, or ask the project builder to check execution settings."
                              : "Ask the project builder to give your role access to a place to run the assistant.")}
                        </p>
                      ))}
                      {catalog.data.items.length === 0 && (
                        <p className="mt-1">
                          Ask the project builder to enable an assistant for
                          your role.
                        </p>
                      )}
                      <button
                        type="button"
                        className="mt-1 underline"
                        onClick={() => {
                          void catalog.refetch();
                          void environmentQuery.refetch();
                        }}
                      >
                        Check again
                      </button>
                    </div>
                  )}
                {authority &&
                  environmentQuery.data?.items
                    .filter(
                      (item) =>
                        item.clientRequired && item.allowed && !item.available,
                    )
                    .map((item) =>
                      // Connected but still unavailable: say why, rather than
                      // offering to connect again.
                      item.machineOnline ? (
                        <p
                          key={item.name}
                          role="status"
                          className="mx-3 mb-2 text-xs text-fg-muted"
                        >
                          {item.label}: {item.reasons.join(" ")}
                        </p>
                      ) : (
                        <div
                          key={item.name}
                          className="mx-3 mb-2 text-xs text-fg-muted"
                        >
                          <PendingButton
                            type="button"
                            pending={connectingRunner}
                            onClick={() => {
                              setConnectingRunner(true);
                              setLocalRunnerError(undefined);
                              void desktopApi
                                .remoteEnableLocalExecution({
                                  projectId,
                                  environment: item.name,
                                })
                                .then(async () => {
                                  await Promise.all([
                                    catalog.refetch(),
                                    environmentQuery.refetch(),
                                  ]);
                                  setSelectedEnvironment(item.name);
                                })
                                .catch((error) =>
                                  setLocalRunnerError(
                                    error instanceof Error
                                      ? error.message
                                      : "Could not connect local execution",
                                  ),
                                )
                                .finally(() => setConnectingRunner(false));
                            }}
                            className="rounded border border-border px-2 py-1"
                          >
                            Connect this device
                          </PendingButton>
                          <p className="mt-1">
                            Let the assistant work on this device. Project
                            permissions and conversation history stay on the
                            company server.
                          </p>
                        </div>
                      ),
                    )}
                {transferError && (
                  <div
                    role="alert"
                    data-testid="attachment-error"
                    className="mx-3 flex gap-2 text-xs text-danger"
                  >
                    <p className="whitespace-pre-wrap">{transferError}</p>
                    <button
                      type="button"
                      aria-label="Dismiss attachment error"
                      onClick={() => setTransferError(undefined)}
                    >
                      Dismiss
                    </button>
                  </div>
                )}
                {localRunnerError && (
                  <p role="alert" className="mx-3 text-xs text-danger">
                    {localRunnerError}
                  </p>
                )}
                <RemoteMessageConnectionGuard
                  projectId={projectId}
                  checkNonce={remoteCheckNonce}
                />
                {agentMissing && (
                  <div
                    data-testid="agent-missing-banner"
                    className="mx-3 mb-1 flex shrink-0 animate-fade-in items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 py-1.5 pl-3 pr-1.5 text-xs text-fg"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {chooseAgent
                        ? "This chat's agent was deleted."
                        : "This chat's agent was deleted. Add an agent in Settings to continue."}
                    </span>
                    {chooseAgent && (
                      <button
                        type="button"
                        onClick={chooseAgent}
                        className="shrink-0 cursor-pointer rounded-md bg-warning/20 px-2 py-1 font-medium transition-colors duration-150 hover:bg-warning/30"
                      >
                        Choose an agent
                      </button>
                    )}
                  </div>
                )}
                {/* Proactive auth banner: the session is knowably dead
              (probe on focus/wake) — offer the re-login BEFORE a send
              fails. Dismissible; a health change re-arms it. */}
                {authHealth !== "ok" &&
                  !authBannerDismissed &&
                  sessionAuthAgent &&
                  reauth && (
                    <div
                      data-testid="auth-health-banner"
                      className="mx-3 mb-1 flex shrink-0 animate-fade-in items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 py-1.5 pl-3 pr-1.5 text-xs text-fg"
                    >
                      <span className="min-w-0 flex-1 truncate">
                        {authHealth === "expired"
                          ? `${activeAgent?.name}'s session has expired.`
                          : `${activeAgent?.name} isn't signed in.`}
                      </span>
                      <button
                        type="button"
                        onClick={reauth.run}
                        className="shrink-0 cursor-pointer rounded-md bg-warning/20 px-2 py-1 font-medium transition-colors duration-150 hover:bg-warning/30"
                      >
                        {reauth.label}
                      </button>
                      <button
                        type="button"
                        onClick={() => setAuthBannerDismissed(true)}
                        className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-fg-faint transition-colors duration-150 hover:bg-bg-overlay hover:text-fg"
                        aria-label="Dismiss"
                      >
                        <X className="size-3" />
                      </button>
                    </div>
                  )}
                {chat.authenticationRequired?.requirements.map(
                  (requirement) => (
                    <AuthenticationRequiredCard
                      key={`${chat.authenticationRequired?.environment}:${requirement.alias}`}
                      projectId={projectId}
                      environment={
                        chat.authenticationRequired?.environment ?? ""
                      }
                      requirement={requirement}
                      onOpenLink={(url) => onLinkClick?.(url, "tab")}
                      onAuthorized={chat.resumeAfterAuthentication}
                    />
                  ),
                )}
                {/* Shrinks before the composer does: a card too short for its
                requests scrolls them, never pushing the composer out. */}
                <div
                  ref={requestsRef}
                  className="max-h-[50vh] min-h-0 overflow-y-auto"
                >
                  {/* Its own box: grows with what it holds while the box around
                  it is squeezed and scrolls, so the dock sees a question
                  that finishes opening there. */}
                  <div ref={requestsContentRef}>
                    {otherRequests.map((request) => (
                      <ApprovalCard
                        key={request.id}
                        request={request}
                        viewerId={authority?.externalUserId}
                        busy={!expanded || responding.has(request.id)}
                        onRespond={(response) => respond(request.id, response)}
                        onOpenUrl={(url) => onLinkClick?.(url, "tab")}
                      />
                    ))}
                    {/* Answered (or dismissed), a question reads as answered at
                  once: its panel closes as it was while the answer takes
                  its place in the conversation, and one whose answer is
                  refused opens again. */}
                    {shownQuestions.map(
                      ({ item: request, present }) =>
                        request.questions && (
                          <ClosingCollapsible key={request.id} open={present}>
                            <AgentQuestionPanel
                              questions={request.questions}
                              blocking={request.blocking}
                              onSubmit={(response) => {
                                answerSentHere(request.id);
                                respond(request.id, response);
                              }}
                              onAnswerFiles={addFilesTo}
                              onDismiss={() =>
                                respond(request.id, {
                                  kind: "question",
                                  answers: [QUESTIONS_DISMISSED_MESSAGE],
                                })
                              }
                              // A file still attaching to an answer goes with it.
                              // A closing panel is inert, not dimmed.
                              disabled={!expanded || pendingTransfers > 0}
                            />
                          </ClosingCollapsible>
                        ),
                    )}
                  </div>
                </div>
                <form
                  ref={composerFormRef}
                  // The buttons inside share the composer's corners: their
                  // radius is the composer's minus its inset (DESIGN.md).
                  className="field relative m-3 mt-1 flex shrink-0 flex-col bg-bg-raised [--composer-inset:6px] [--composer-radius:12px] rounded-(--composer-radius) p-(--composer-inset)"
                  onSubmit={submit}
                >
                  <ComposerMenu
                    id={menuId}
                    open={menuOpen}
                    label={menuKind === "@" ? "Mention" : "Skills and commands"}
                    anchorRef={composerFormRef}
                    rows={menuRows}
                    selected={menuSelected}
                    onHover={setMenuSelection}
                    onPick={(row) => pickMenuRow(row, "click")}
                  />
                  <div className="flex items-center gap-2">
                    {/* Any file attaches — as media when the agent takes it,
                  as a path pill otherwise — so the picker never filters
                  and never hides. */}
                    {/* Preparation shows in place on the attach button: a
                  status row above the composer shifted the whole dock
                  (and an open question) up and back for every paste. */}
                    <ShortcutHint
                      label={
                        pendingTransfers > 0
                          ? "Preparing attachments…"
                          : "Attach files"
                      }
                    >
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-[calc(var(--composer-radius)-var(--composer-inset))] text-fg-muted transition-colors duration-150 hover:bg-bg-overlay hover:text-fg"
                        aria-label="Attach files"
                      >
                        {pendingTransfers > 0 ? (
                          <LoaderCircle className="size-4 animate-spin" />
                        ) : (
                          <Paperclip className="size-4" />
                        )}
                      </button>
                    </ShortcutHint>
                    {pendingTransfers > 0 && (
                      <span role="status" className="sr-only">
                        Preparing attachments…
                      </span>
                    )}
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      className="hidden"
                      onChange={(event) => {
                        addFiles([...(event.target.files ?? [])]);
                        event.target.value = "";
                      }}
                    />
                    {/* Prose and pills in one flow: pastes, selections, links,
                  tabs, images and documents sit inline where they were
                  dropped, enter with pill-in and leave with pill-out. */}
                    <ComposerInput
                      ref={composerRef}
                      onAnimationEnd={(event) => {
                        if (event.animationName.startsWith("input-recall-")) {
                          setRecallMotion((current) =>
                            current &&
                            event.animationName ===
                              `input-recall-${current.direction}-${current.sequence % 2 === 0 ? "b" : "a"}`
                              ? null
                              : current,
                          );
                        }
                      }}
                      wrapperClassName="min-w-0 flex-1"
                      className={`max-h-24 min-h-9 overflow-y-auto px-2.5 py-1.5 text-sm leading-6 ${
                        recallMotion
                          ? `animate-input-recall-${recallMotion.direction}-${recallMotion.sequence % 2 === 0 ? "b" : "a"}`
                          : ""
                      }`}
                      onChange={(state) => {
                        const previous = draftRef.current;
                        draftRef.current = state.text;
                        publishDraft();
                        setPillCount(state.pillCount);
                        setHasText(state.text.trim() !== "");
                        readTrigger();
                        // Typing (or pasting) exits history-recall mode; the
                        // dock's own rewrites (recall itself) don't count.
                        if (
                          recall !== null &&
                          !rewritingRef.current &&
                          state.text !== previous
                        )
                          setRecall(null);
                      }}
                      onKeyDown={onKeyDown}
                      onPaste={onComposerPaste}
                      onOpenTab={
                        onOpenSurface
                          ? (key, mode) => onOpenSurface(key, mode)
                          : undefined
                      }
                      onOpenPath={
                        onFileClick
                          ? (path, mode) =>
                              onFileClick(path, modifiersForMode(mode))
                          : undefined
                      }
                      maxPills={MAX_ATTACHMENTS}
                      placeholder={
                        // An open question takes free-text answers here too,
                        // beside each question's Other answer (ADR 0195, 0244).
                        // A permission request is no question: typing declines it.
                        questionRequests.length > 0
                          ? "Answer in your own words…"
                          : accepts.length > 0
                            ? composerPlaceholder
                            : `${composerPlaceholder.replace(/…$/, "")} (text only)…`
                      }
                      ariaLabel="Message the assistant"
                    />
                    {/* Voice in this chat (ADR 0216): talk to its agent, then
                  carry on typing. Company chats live on the server. */}
                    {!authority && (
                      <VoiceButton
                        projectId={projectId}
                        nativeMenus={nativeWindow}
                        chat={{
                          sessionId: chat.sessionId,
                          agentId:
                            chat.session?.agentId ?? selectedAgentId ?? null,
                          agentName: activeAgent?.name ?? null,
                          ensureSession: chat.ensureSession,
                          focusComposer: () =>
                            composerRef.current?.focusToType(),
                        }}
                      />
                    )}
                    {/* Nothing to send while the agent works: the button stops
                  the running turn instead. One button in the send button's
                  place and colour, the theme's accent: only its glyph
                  changes, crossing over, and its dimming eases. */}
                    <ShortcutHint
                      label={
                        stopsTurn
                          ? "Stop"
                          : // A message during a blocking question reaches the
                            // agent at once (ADR 0195); otherwise it reaches it
                            // at its next step, or queues (ADR 0240).
                            chat.isWorking && !awaitingInput
                            ? `${queueMessages ? "Queue" : "Send"} (${/Mac/.test(navigator.platform) ? "⌘↵" : "Ctrl+Enter"} ${queueMessages ? "sends now" : "stops and sends"})`
                            : "Send"
                      }
                      shortcut={stopsTurn ? undefined : "↵"}
                    >
                      <button
                        type={stopsTurn ? "button" : "submit"}
                        className="button-primary size-8 rounded-[calc(var(--composer-radius)-var(--composer-inset))] p-0 disabled:opacity-35"
                        onClick={
                          stopsTurn ? () => void chat.interrupt() : undefined
                        }
                        disabled={
                          !stopsTurn &&
                          (pendingTransfers > 0 ||
                            (!draftRef.current.trim() && pillCount === 0))
                        }
                        data-disabled-reason={
                          stopsTurn
                            ? undefined
                            : "Write a message or attach a file first"
                        }
                        aria-label={
                          stopsTurn ? "Stop the agent" : "Send message"
                        }
                        data-testid={stopsTurn ? "chat-stop" : undefined}
                      >
                        <span className="grid place-items-center *:col-start-1 *:row-start-1 *:transition-[opacity,scale] *:duration-150 *:ease-standard">
                          <ArrowUp
                            aria-hidden="true"
                            className={`size-4 ${stopsTurn ? "scale-50 opacity-0" : ""}`}
                          />
                          <Square
                            aria-hidden="true"
                            className={`size-3 fill-current ${stopsTurn ? "" : "scale-50 opacity-0"}`}
                          />
                        </span>
                      </button>
                    </ShortcutHint>
                  </div>
                </form>
              </>
            )}
          </div>
        </div>
      </section>
      <Modal
        open={connectionsOpen}
        onClose={() => setConnectionsOpen(false)}
        width={560}
        labelledBy="environment-connections-title"
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div>
            <h2
              id="environment-connections-title"
              className="text-sm font-semibold"
            >
              Environment connections
            </h2>
            <p className="mt-0.5 text-xs text-fg-muted">
              {activeEnvironmentLabel}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setConnectionsOpen(false)}
            className="grid size-7 cursor-pointer place-items-center rounded-md text-fg-muted hover:bg-bg-overlay hover:text-fg"
            aria-label="Close"
          >
            <X className="size-4" />
          </button>
        </div>
        {activeEnvironment && (
          <EnvironmentConnections
            projectId={projectId}
            environment={activeEnvironment}
            onOpenLink={(url) => onLinkClick?.(url, "tab")}
          />
        )}
      </Modal>
      <LinkTrustDialog
        ask={linkAsk}
        onClose={() => setLinkAsk(null)}
        onOpen={() => {
          setLinkAsk(null);
          if (linkAsk) openLinkDirectly?.(linkAsk.url, linkAsk.modifiers);
        }}
        onTrust={async () => {
          if (!linkAsk) return;
          await desktopApi.trustHost(linkAsk.host);
          setLinkAsk(null);
          openLinkDirectly?.(linkAsk.url, linkAsk.modifiers);
        }}
      />
    </div>
  );
}

/** The latest thing the agent wrote, for the screen reader's live line. */
function lastReplyText(
  turns: ReturnType<typeof useAgentChat>["timeline"],
): string | undefined {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const entries = turns[index]?.entries ?? [];
    for (let at = entries.length - 1; at >= 0; at -= 1) {
      const entry = entries[at];
      if (entry?.kind === "reply" && entry.item.text.trim())
        return entry.item.text;
    }
  }
  return undefined;
}
