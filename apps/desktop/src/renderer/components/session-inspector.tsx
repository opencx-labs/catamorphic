import type { AgentSession } from "@catamorphic/react/types";
import {
  Archive,
  ChevronDown,
  CircleDot,
  CircleHelp,
  Ghost,
  GitBranch,
  GitFork,
  KeyRound,
  LoaderCircle,
  Server,
} from "lucide-react";
import type { ReactNode } from "react";
import { ChatGlyph } from "./chat-icon.js";
import { HarnessIcon } from "./harness-icon.js";
import { InspectorFact } from "./inspector-fact.js";
import { ResourceInspector } from "./resource-inspector.js";
import { SessionArtifacts } from "./session-artifacts.js";
import { ShortcutHint } from "./shortcut-hint.js";

const SOURCE_LABELS: Record<AgentSession["source"], string> = {
  desktop: "Desktop",
  mobile: "Mobile",
  slack: "Slack",
  claude: "Claude",
  mcp: "MCP client",
  api: "API",
};

export function SessionInspector({
  projectId,
  onOpenArtifact,
  awaitingInput = false,
  session,
  fallbackTitle,
  agentName,
  harness,
  provider,
  environmentControl,
  environmentLabel,
  onManageConnections,
  folder,
  worktree = false,
  incognito,
  openRequest,
  onInspect,
  moving,
  model = "Agent default",
  modelIsDefault = false,
  reportedModel,
  effort = "Default",
  permissionMode,
  sandboxing,
  onEditAgent,
  onEditModel,
  onEditEffort,
  onEditPermissionMode,
  agentDisabledReason,
  modelDisabledReason,
  effortDisabledReason,
  permissionModeDisabledReason,
  moveDisabledReason,
  moveError,
  onMove,
  onFork,
  onArchive,
  archived = false,
  onOpenParent,
  compact = false,
}: {
  /**
   * Only the status and the harness's icon (a terminal chat, whose CLI
   * names itself); the menu and its label are the same.
   */
  compact?: boolean;
  projectId?: string;
  onOpenArtifact?: (target: string) => void;
  awaitingInput?: boolean;
  session: AgentSession | null | undefined;
  fallbackTitle: string;
  agentName: string;
  harness?: string;
  provider?: string;
  environmentControl?: ReactNode;
  /** The environment's name as its control shows it, for its row's copy. */
  environmentLabel?: string;
  onManageConnections?: () => void;
  /** The Folder row (ChatFolder), where the chat works (ADR 0215). */
  folder?: ReactNode;
  /** The chat works, or will, in its own worktree: the trigger says so. */
  worktree?: boolean;
  incognito: boolean;
  openRequest?: number;
  onInspect?: () => void;
  moving: boolean;
  model?: string;
  /** Nothing pins the model: it is the harness's own default. */
  modelIsDefault?: boolean;
  reportedModel?: string | null;
  effort?: string;
  /**
   * The harness's own permission mode in its own words (ADR 0182); null
   * when the harness has none.
   */
  permissionMode?: string | null;
  /** What may leave the agent's sandbox (ADR 0182), as a label. */
  sandboxing?: string | null;
  /** Open the chat's agent picker. */
  onEditAgent?: () => void;
  onEditModel?: () => void;
  onEditEffort?: () => void;
  onEditPermissionMode?: () => void;
  agentDisabledReason?: string;
  modelDisabledReason?: string;
  effortDisabledReason?: string;
  permissionModeDisabledReason?: string;
  moveDisabledReason?: string | null;
  moveError?: string | null;
  onMove?: () => void;
  onFork?: () => void;
  onArchive?: () => void;
  archived?: boolean;
  onOpenParent?: () => void;
}) {
  const busy = session?.running && !awaitingInput;
  const state = archived
    ? "Archived"
    : !session
      ? "New"
      : awaitingInput
        ? "Waiting for your answer"
        : session.running
          ? "Working"
          : session.attentionRequired
            ? "Needs attention"
            : session.status === "closed"
              ? "Archived"
              : session.resumable
                ? "Paused"
                : "Ready";
  const source = incognito
    ? "This device"
    : session
      ? SOURCE_LABELS[session.source]
      : "Desktop";
  return (
    <ResourceInspector
      label="Session status and actions"
      pinOnClick
      openRequest={openRequest}
      onOpen={onInspect}
      content={(dismiss) => (
        <>
          <SessionInspectorContent
            session={session}
            fallbackTitle={fallbackTitle}
            agentName={agentName}
            environmentControl={environmentControl}
            environmentLabel={environmentLabel}
            onManageConnections={
              onManageConnections
                ? () => {
                    dismiss();
                    onManageConnections();
                  }
                : undefined
            }
            folder={folder}
            incognito={incognito}
            moving={moving}
            model={model}
            modelIsDefault={modelIsDefault}
            reportedModel={reportedModel}
            effort={effort}
            onEditAgent={
              onEditAgent
                ? () => {
                    dismiss();
                    onEditAgent();
                  }
                : undefined
            }
            agentDisabledReason={agentDisabledReason}
            onEditModel={
              onEditModel
                ? () => {
                    dismiss();
                    onEditModel();
                  }
                : undefined
            }
            onEditEffort={
              onEditEffort
                ? () => {
                    dismiss();
                    onEditEffort();
                  }
                : undefined
            }
            permissionMode={permissionMode}
            sandboxing={sandboxing}
            onEditPermissionMode={
              onEditPermissionMode
                ? () => {
                    dismiss();
                    onEditPermissionMode();
                  }
                : undefined
            }
            modelDisabledReason={modelDisabledReason}
            effortDisabledReason={effortDisabledReason}
            permissionModeDisabledReason={permissionModeDisabledReason}
            moveDisabledReason={moveDisabledReason}
            moveError={moveError}
            onMove={onMove}
            onFork={onFork}
            onArchive={onArchive}
            archived={archived}
            onOpenParent={onOpenParent}
          />
          {projectId && session && onOpenArtifact && (
            <SessionArtifacts
              projectId={projectId}
              sessionId={session.id}
              onOpen={(target) => {
                dismiss();
                onOpenArtifact(target);
              }}
            />
          )}
        </>
      )}
    >
      {(triggerProps) => (
        <button
          {...triggerProps}
          type="button"
          aria-label={`Session status: ${agentName}, ${state}, from ${source}${worktree ? ", in its own worktree" : ""}`}
          className={`flex h-7 max-w-56 cursor-pointer items-center gap-1.5 rounded-md text-[11px] font-medium text-fg-muted transition-colors hover:bg-bg-overlay hover:text-fg ${compact ? "px-1.5" : "px-2"}`}
          data-testid="session-inspector-trigger"
        >
          <span
            className="grid size-3 shrink-0 place-items-center"
            aria-hidden="true"
          >
            <LoaderCircle
              className={`col-start-1 row-start-1 size-3 text-accent transition-opacity duration-200 ${busy ? "animate-spin opacity-100" : "opacity-0"}`}
            />
            <span
              className={`col-start-1 row-start-1 transition-[opacity,transform] duration-200 ${busy ? "scale-75 opacity-0" : "scale-100 opacity-100"}`}
            >
              {awaitingInput ? (
                <CircleHelp className="size-3 text-accent" />
              ) : incognito ? (
                <Ghost className="size-3" />
              ) : (
                <CircleDot className="size-3 text-accent" />
              )}
            </span>
          </span>
          <HarnessIcon
            harness={harness}
            provider={provider}
            className="size-3.5"
          />
          {!compact && <span className="truncate">{agentName}</span>}
          {worktree ? (
            <GitBranch
              className="size-3 shrink-0 text-fg-faint"
              aria-hidden="true"
              data-testid="session-inspector-worktree"
            />
          ) : null}
          {!compact && (
            <span className="shrink-0 rounded bg-bg-inset px-1.5 py-0.5 text-[9px] font-medium text-fg-faint">
              {source}
            </span>
          )}
        </button>
      )}
    </ResourceInspector>
  );
}

export function SessionInspectorContent({
  session,
  fallbackTitle,
  agentName,
  environmentControl,
  environmentLabel,
  onManageConnections,
  folder,
  incognito,
  moving = false,
  model = "Agent default",
  modelIsDefault = false,
  reportedModel,
  effort = "Default",
  permissionMode,
  sandboxing,
  onEditAgent,
  onEditModel,
  onEditEffort,
  onEditPermissionMode,
  agentDisabledReason,
  modelDisabledReason,
  effortDisabledReason,
  permissionModeDisabledReason,
  moveDisabledReason,
  moveError,
  onMove,
  onFork,
  onArchive,
  archived = false,
  onOpenParent,
}: {
  session: AgentSession | null | undefined;
  fallbackTitle: string;
  agentName: string;
  environmentControl?: ReactNode;
  /** The environment's name as its control shows it, for its row's copy. */
  environmentLabel?: string;
  onManageConnections?: () => void;
  /** The Folder row (ChatFolder), where the chat works (ADR 0215). */
  folder?: ReactNode;
  incognito: boolean;
  moving?: boolean;
  model?: string;
  /** Nothing pins the model: it is the harness's own default. */
  modelIsDefault?: boolean;
  reportedModel?: string | null;
  effort?: string;
  /**
   * The harness's own permission mode in its own words (ADR 0182); null
   * when the harness has none.
   */
  permissionMode?: string | null;
  /** What may leave the agent's sandbox (ADR 0182), as a label. */
  sandboxing?: string | null;
  /** Open the chat's agent picker. */
  onEditAgent?: () => void;
  onEditModel?: () => void;
  onEditEffort?: () => void;
  onEditPermissionMode?: () => void;
  agentDisabledReason?: string;
  modelDisabledReason?: string;
  effortDisabledReason?: string;
  permissionModeDisabledReason?: string;
  moveDisabledReason?: string | null;
  moveError?: string | null;
  onMove?: () => void;
  onFork?: () => void;
  onArchive?: () => void;
  archived?: boolean;
  onOpenParent?: () => void;
}) {
  const state = archived
    ? "Archived"
    : !session
      ? "New"
      : session.running
        ? "Working"
        : session.attentionRequired
          ? "Needs attention"
          : session.status === "closed"
            ? "Archived"
            : session.resumable
              ? "Paused"
              : "Ready";
  const source = incognito
    ? "This device"
    : session
      ? SOURCE_LABELS[session.source]
      : "Desktop";
  const title = session?.title ?? fallbackTitle;
  return (
    <div data-testid="session-inspector-content">
      <header className="flex items-start gap-2.5 border-b border-border pb-3">
        <ChatGlyph
          icon={session?.icon}
          fork={Boolean(session?.parentSessionId)}
          className="mt-0.5 size-4 shrink-0 text-accent"
        />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[13px] font-semibold text-fg">
            {title}
          </h2>
          {session?.activity ? (
            <p className="mt-1 line-clamp-2 text-[11px] leading-4 text-fg-muted">
              {session.activity}
            </p>
          ) : null}
        </div>
      </header>

      <dl className="grid grid-cols-[6.5rem_1fr] gap-x-3 gap-y-2 py-3 text-[11px]">
        <InspectorRow
          label="Agent"
          value={agentName}
          onEdit={onEditAgent}
          disabledReason={agentDisabledReason}
        />
        <InspectorRow
          label="Model"
          value={model}
          tag={modelIsDefault ? "default" : undefined}
          onEdit={onEditModel}
          disabledReason={modelDisabledReason}
        />
        {reportedModel && reportedModel !== model ? (
          <InspectorRow
            label="Last reply"
            value={reportedModel}
            copyLabel="Copy last reply's model"
          />
        ) : null}
        <InspectorRow
          label="Reasoning"
          // The harness's own name for the level ("high", "xhigh"), as the
          // effort picker lists it.
          value={effort}
          onEdit={onEditEffort}
          disabledReason={effortDisabledReason}
        />
        {permissionMode ? (
          <InspectorRow
            label="Permission mode"
            value={permissionMode}
            onEdit={onEditPermissionMode}
            disabledReason={permissionModeDisabledReason}
          />
        ) : null}
        {sandboxing ? (
          <InspectorRow label="Sandboxing" value={sandboxing} />
        ) : null}
        <InspectorRow label="Source" value={source} />
        <InspectorRow label="Status" value={state} />
        <InspectorFact
          term="Environment"
          copy={environmentLabel ?? session?.environment ?? "Default"}
          oneLine
        >
          {environmentControl ?? session?.environment ?? "Default"}
        </InspectorFact>
        {onManageConnections && (
          <InspectorFact term="Connections">
            <button
              type="button"
              onClick={onManageConnections}
              aria-label="Manage environment connections"
              className="-mx-1.5 flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-fg transition-colors hover:bg-bg-raised"
            >
              <KeyRound aria-hidden="true" className="size-3" />
              Manage connections
            </button>
          </InspectorFact>
        )}
        {folder}
        {incognito ? <InspectorRow label="Privacy" value="Incognito" /> : null}
        {session?.handoffStatus === "pending" ? (
          <InspectorRow label="Sync" value="Moving between hosts" />
        ) : session && session.mirrorSequence > 0 ? (
          <InspectorRow label="Sync" value="Mirrored conversation" />
        ) : null}
        {session?.parentSessionId ? (
          <InspectorRow label="Lineage" value="Forked conversation" />
        ) : null}
        {session ? (
          <InspectorRow
            label="Updated"
            copyLabel="Copy update time"
            value={new Date(session.updatedAt).toLocaleString([], {
              dateStyle: "medium",
              timeStyle: "short",
            })}
          />
        ) : null}
      </dl>

      {moveError && (
        <p role="alert" className="mb-2 text-xs text-danger">
          {moveError}
        </p>
      )}
      {(onFork || onArchive || onMove || onOpenParent) && (
        <div className="grid grid-cols-2 gap-1 border-t border-border pt-2">
          {onFork ? (
            <InspectorAction icon={GitFork} label="Fork" onClick={onFork} />
          ) : null}
          {onOpenParent ? (
            <InspectorAction
              icon={GitBranch}
              label="Original"
              onClick={onOpenParent}
            />
          ) : null}
          {onMove ? (
            <InspectorAction
              icon={moving ? LoaderCircle : Server}
              label={moving ? "Moving" : "Move to server"}
              onClick={onMove}
              disabled={Boolean(moveDisabledReason) || moving}
              title={
                moving
                  ? "Moving this session to the server"
                  : (moveDisabledReason ?? undefined)
              }
              spinning={moving}
            />
          ) : null}
          {onArchive ? (
            <InspectorAction
              icon={Archive}
              label={archived ? "Unarchive" : "Archive"}
              onClick={onArchive}
              danger={!archived}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}

function InspectorRow({
  label,
  value,
  copyLabel,
  tag,
  onEdit,
  disabledReason,
}: {
  label: string;
  /** Shown, and what the row copies (never its tag). */
  value: string;
  copyLabel?: string;
  /** Faint qualifier after the value (e.g. "default"); never truncated. */
  tag?: string;
  onEdit?: () => void;
  disabledReason?: string;
}) {
  const tagged = tag ? (
    <span className="shrink-0 text-fg-faint">{tag}</span>
  ) : null;
  // The copy button keeps its place: a long value truncates, and its hint
  // shows it whole, as the project popup's paths do.
  // Disabled controls use the shared delegated hint, so hovering the value
  // explains why it cannot change instead of repeating the model name.
  const shown = disabledReason ? (
    <span className="min-w-0 truncate">{value}</span>
  ) : (
    <ShortcutHint label={value} className="min-w-0">
      <span className="min-w-0 truncate">{value}</span>
    </ShortcutHint>
  );
  return (
    <InspectorFact term={label} copy={value} copyLabel={copyLabel} oneLine>
      {onEdit || disabledReason ? (
        <button
          type="button"
          aria-label={`Change ${label.toLowerCase()}`}
          onClick={onEdit}
          disabled={Boolean(disabledReason)}
          data-disabled-reason={disabledReason}
          className="group -mx-1.5 flex w-[calc(100%+0.75rem)] min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-left transition-colors duration-150 ease-standard hover:bg-bg-raised focus-ring-inset"
        >
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            {shown}
            {tagged}
          </span>
          <ChevronDown
            aria-hidden="true"
            className="size-3 shrink-0 text-fg-faint group-hover:text-fg-muted"
          />
        </button>
      ) : (
        <span className="flex min-w-0 items-baseline gap-1.5">
          {shown}
          {tagged}
        </span>
      )}
    </InspectorFact>
  );
}

function InspectorAction({
  icon: Icon,
  label,
  onClick,
  disabled,
  title,
  danger,
  spinning,
}: {
  icon: typeof Archive;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  danger?: boolean;
  spinning?: boolean;
}) {
  const button = (
    <button
      type="button"
      onClick={() => {
        if (!disabled) onClick();
      }}
      aria-disabled={disabled}
      aria-description={disabled ? title : undefined}
      data-disabled-reason={disabled ? title : undefined}
      className={`flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[11px] transition-colors aria-disabled:cursor-not-allowed aria-disabled:opacity-45 ${
        danger
          ? "text-danger hover:bg-danger/10"
          : "text-fg-muted hover:bg-bg-raised hover:text-fg"
      }`}
    >
      <Icon className={`size-3.5 ${spinning ? "animate-spin" : ""}`} />
      {label}
    </button>
  );
  return button;
}
