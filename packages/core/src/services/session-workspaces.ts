import type { DB, Json } from "@catamorphic/db";
import {
  type BaseHistory,
  borrowFromMirror,
  type GitCredentials,
  mirrorChangedFiles,
  mirrorPins,
  type ProjectManager,
  pinInMirror,
  unpinMirrorRef,
} from "@catamorphic/git";
import { getTracer, withSpan } from "@catamorphic/otel";
import type { Kysely } from "kysely";
import { z } from "zod";
import type { Identity } from "../identity.js";
import type { ResolvedConnectionBinding } from "./connection-types.js";

const tracer = getTracer("@catamorphic/core");

/**
 * Where a chat's workspace starts (ADR 0178): a branch, tag, commit, or
 * full ref such as `refs/pull/42/head` of the project's linked remote.
 * `update` says how a later delivery moves a chat already at another base:
 * `rebase` (default) replays the chat's own commits onto the new base,
 * `reset` discards them.
 */
export const SessionWorkspaceRequestSchema = z.strictObject({
  ref: z.string().trim().min(1).max(255),
  update: z.enum(["reset", "rebase"]).optional(),
});

export type SessionWorkspaceRequest = z.infer<
  typeof SessionWorkspaceRequestSchema
>;

/** The base a workspace stands on: the ref asked for and its commit. */
export interface SessionWorkspaceBase {
  ref: string;
  commit: string;
  /**
   * `origin`: a commit of the project's own `main`, which the host's
   * mirror of the linked repository does not pin (ADR 0344).
   */
  source?: "origin";
}

/** A base a later delivery asked for, applied before the next turn. */
export interface SessionWorkspaceMove extends SessionWorkspaceBase {
  update: "reset" | "rebase";
}

/** The mirror ref that keeps a session's current base. */
export function basePin(sessionId: string): string {
  return `refs/work/base/${sessionId}`;
}

/** The mirror ref that keeps a base a delivery asked to move to. */
export function movePin(sessionId: string): string {
  return `refs/work/move/${sessionId}`;
}

/** The mirror ref that keeps the base a session just moved off. */
export function previousPin(sessionId: string): string {
  return `refs/work/previous/${sessionId}`;
}

/** The mirror ref that keeps a commit a session's own was compared with. */
export function comparedPin(sessionId: string): string {
  return `refs/work/compared/${sessionId}`;
}

/**
 * Where a repository that reads a chat's ref keeps each commit brought
 * for a comparison (ADR 0374): one ref per commit, all under this prefix.
 */
export const COMPARED_REFS = "refs/work/compared/";

const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where the project's origin keeps a session's pins (ADR 0376). */
export function originPins(sessionId: string): string {
  return `refs/work/pins/${sessionId}/`;
}

/**
 * The ref of the project's origin that keeps what a session's mirror pin
 * holds (ADR 0376): `refs/work/pins/<session>/<kind>`, and one ref per
 * commit compared. The mirror borrows the origin's objects, so a pinned
 * commit may be one it reads only there; as a ref there, everything it
 * reaches is a root of every compaction until the session is released.
 */
export function originPin(input: {
  sessionId: string;
  pin: string;
  commit: string;
}): string {
  if (!input.pin.startsWith("refs/"))
    throw new Error(`'${input.pin}' is not a ref`);
  const name = input.pin.slice("refs/".length);
  const own = name.endsWith(`/${input.sessionId}`)
    ? name.slice(0, -input.sessionId.length - 1)
    : name;
  const kind = own.startsWith("work/") ? own.slice("work/".length) : own;
  return `${originPins(input.sessionId)}${
    input.pin === comparedPin(input.sessionId)
      ? `compared/${input.commit}`
      : kind
  }`;
}

/**
 * Which of `sessionIds` the database records, and whether each is closed:
 * what a replica reads before it forgets pins from its mirror (ADR 0376).
 * A session missing from the result has no record.
 */
export async function recordedSessions(input: {
  db: Kysely<DB>;
  sessionIds: readonly string[];
}): Promise<ReadonlyMap<string, "open" | "closed">> {
  if (input.sessionIds.length === 0) return new Map();
  const rows = await input.db
    .selectFrom("agent_sessions")
    .select(["id", "status"])
    .where("id", "in", [...input.sessionIds])
    .execute();
  return new Map(
    rows.map((row) => [row.id, row.status === "closed" ? "closed" : "open"]),
  );
}

export function parseWorkspaceRequest(value: unknown): SessionWorkspaceRequest {
  const parsed = SessionWorkspaceRequestSchema.safeParse(value);
  if (!parsed.success)
    throw new Error(
      'workspace must be { ref: "<branch, tag, commit, or refs/...>", update?: "reset" | "rebase" }',
    );
  return parsed.data;
}

export function parseWorkspaceBase(
  value: Json | null,
): SessionWorkspaceBase | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { ref, commit, source } = value;
  return typeof ref === "string" && typeof commit === "string"
    ? { ref, commit, ...(source === "origin" ? { source } : {}) }
    : null;
}

/**
 * What a new workspace's agent is told once, before its first turn: its
 * base is not the one its project would have given it (ADR 0344).
 */
export function workspaceNotice(value: Json | null): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return typeof value.notice === "string" ? value.notice : null;
}

export function parseWorkspaceMove(
  value: Json | null,
): SessionWorkspaceMove | null {
  const base = parseWorkspaceBase(value);
  if (!base || !value || typeof value !== "object" || Array.isArray(value))
    return null;
  const update = value.update === "reset" ? "reset" : "rebase";
  return { ...base, update };
}

export function workspaceJson(
  base: SessionWorkspaceBase,
  notice?: string,
): Json {
  return {
    ref: base.ref,
    commit: base.commit,
    ...(base.source ? { source: base.source } : {}),
    ...(notice ? { notice } : {}),
  };
}

export function workspaceMoveJson(move: SessionWorkspaceMove): Json {
  return { ref: move.ref, commit: move.commit, update: move.update };
}

/**
 * What the agent is told when a delivery asked for a base its checkout may
 * not move to: the folder is a person's own, not the chat's (ADR 0178).
 */
export function workspaceMoveRefusedNote(input: {
  to: SessionWorkspaceBase;
}): string {
  return `[Workspace] A delivery asked to move this workspace to ${input.to.ref} at ${input.to.commit.slice(0, 12)}. This chat works in a folder it does not own, so nothing was moved. Fetch that ref yourself if you need it.`;
}

/** What the agent is told before a turn whose workspace base moved. */
export function workspaceMoveNote(input: {
  from: SessionWorkspaceBase | null;
  to: SessionWorkspaceBase;
  update: "reset" | "rebase";
  outcome:
    | { status: "moved"; head: string }
    | { status: "conflict"; head: string; files: string[] };
  /**
   * The files that differ between the two bases; `unknown` when they could
   * not be read, which is said and never shown as no difference; null when
   * there was no earlier base to compare with.
   */
  changed: { files: string[]; total: number } | "unknown" | null;
}): string {
  const short = (commit: string) => commit.slice(0, 12);
  const from = input.from
    ? `${input.from.ref} at ${short(input.from.commit)}`
    : "where it was";
  const lines = [
    `[Workspace] The base of this workspace moved from ${from} to ${input.to.ref} at ${short(input.to.commit)}.`,
  ];
  if (input.outcome.status === "conflict") {
    lines.push(
      `Rebasing your commits onto it stopped on conflicts in ${input.outcome.files.join(", ") || "some files"}, so nothing was changed: your checkout is still at ${short(input.outcome.head)}. The new base is available as refs/work/base; rebase onto it and resolve the conflicts if you need the new changes.`,
    );
  } else if (input.update === "reset") {
    lines.push(
      `Your checkout was reset to the new base; earlier local changes and commits were discarded.`,
    );
  } else {
    lines.push(
      "Your commits were rebased onto it, on the branch you were on, and your uncommitted changes are in your working tree as before.",
    );
  }
  if (input.changed === "unknown") {
    lines.push(
      "What changed between the two bases could not be read here: compare them yourself if it matters (git diff --name-only between the two commits, once you have fetched both).",
    );
  } else if (input.changed && input.changed.total > 0) {
    const more = input.changed.total - input.changed.files.length;
    lines.push(
      `Changed between the two bases: ${input.changed.files.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`,
    );
  }
  return lines.join("\n");
}

/**
 * Fetches refs of a project's linked remote into the host's mirror of it
 * (ADR 0178), with the origin's credentials, on the control plane. Sandboxes
 * never see those credentials; they are seeded from what the mirror holds.
 */
export class SessionWorkspaces {
  constructor(
    private readonly deps: {
      projectManager: ProjectManager;
      /** The project's linked remote and the credentials to fetch it with. */
      origin: (input: { identity: Identity; projectId: string }) => Promise<{
        url: string;
        /** The repository's default branch: where a chat starts. */
        branch?: string;
        credentials?: GitCredentials;
      } | null>;
      /**
       * How much of a base's past the project's copies are given: none
       * for a project that follows a repository (ADR 0371), all otherwise.
       */
      history: (input: {
        tenantId: string;
        projectId: string;
      }) => Promise<BaseHistory>;
      /**
       * Credentials from a session's own Git-capable binding for the
       * remote, preferred over the host's code-host credentials.
       */
      bindingCredentials?: (input: {
        identity: Identity;
        projectId: string;
        bindings: readonly ResolvedConnectionBinding[];
        remoteUrl: string;
      }) => Promise<GitCredentials | undefined>;
      /**
       * Which of these sessions are recorded, and whether each is closed
       * ({@link recordedSessions}). With it, this replica's mirror
       * forgets, before it fetches, the pins of chats that closed and of
       * chats with no record that no start here holds: their objects may
       * be gone from the origin (ADR 0376).
       */
      recordedSessions?: (input: {
        sessionIds: readonly string[];
      }) => Promise<ReadonlyMap<string, "open" | "closed">>;
    },
  ) {}

  /**
   * Replica memory (a): the chats this replica is starting, from before
   * their base is fetched until their record commits or their start ends
   * without one (a request it serves). Only a start pins in this
   * replica's mirror for a chat with no record, and the mirror is this
   * replica's alone; a restart ends the starts and empties this.
   */
  private readonly starting = new Set<string>();

  /**
   * Hold the pins a chat being started makes in this replica's mirror until
   * {@link endStart}: before its record commits, it is neither open nor
   * closed to anyone who reads the database. This process's starts are all
   * the starts this mirror has only because each process has a mirror of
   * its own (`ProjectManager.mirrorPath`, on its own disk): if processes
   * ever shared one, another's start would hold nothing here, and its
   * fresh pins would be forgotten again before it stood on them.
   */
  beginStart(input: { sessionId: string }): void {
    this.starting.add(input.sessionId);
  }

  /**
   * The start of a chat ended: its record committed, which keeps its pins
   * from now on, or the start gave back what it pinned.
   */
  endStart(input: { sessionId: string }): void {
    this.starting.delete(input.sessionId);
  }

  /**
   * Forget from this replica's mirror every pin the project's origin no
   * longer keeps at the commit it names (ADR 0384): a chat moved on, or
   * released, by another replica, whose pins here would name objects a
   * compaction removes. And the pins of chats that closed, and of chats
   * with no record that no start here holds (one a stopped process left).
   * A chat pins its base before it is recorded: its start holds the pins
   * until then, and its record after. The mirror's pins are read before
   * the origin's: a pin this process writes meanwhile is kept in the
   * origin first, and is dropped only from the value read.
   */
  private async forgetUnkeptPins(input: {
    tenantId: string;
    projectId: string;
    mirrorPath: string;
    /** The start's: stops the waits for the pin's and the mirror's lock. */
    signal?: AbortSignal;
  }): Promise<void> {
    const pins = await mirrorPins({
      mirrorPath: input.mirrorPath,
      prefixes: [
        "refs/work/base/",
        "refs/work/move/",
        "refs/work/previous/",
        "refs/work/compared/",
      ],
    });
    const sessionOf = (pin: string) => {
      const id = pin.slice(pin.lastIndexOf("/") + 1);
      return SESSION_ID.test(id) ? id : null;
    };
    const sessionIds = [
      ...new Set(pins.flatMap(({ pin }) => sessionOf(pin) ?? [])),
    ];
    if (sessionIds.length === 0) return;
    const kept = await this.deps.projectManager.originRefs({
      tenantId: input.tenantId,
      projectId: input.projectId,
      prefix: "refs/work/pins/",
    });
    // The starts held now, read before the records: a start that ends
    // after this has a committed record by then, or gave its pins back.
    const starting = new Set(this.starting);
    const records = this.deps.recordedSessions
      ? await this.deps.recordedSessions({ sessionIds })
      : null;
    for (const { pin, commit } of pins) {
      const id = sessionOf(pin);
      if (!id) continue;
      const record = records?.get(id);
      const gone =
        records !== null &&
        (record === "closed" || (!record && !starting.has(id)));
      const unkept =
        kept !== null &&
        kept.get(originPin({ sessionId: id, pin, commit })) !== commit;
      if (gone || unkept)
        await unpinMirrorRef({
          mirrorPath: input.mirrorPath,
          pin,
          expected: commit,
          ...(input.signal ? { signal: input.signal } : {}),
        });
    }
  }

  /** How much of a base's past this project's copies are given. */
  history(input: {
    tenantId: string;
    projectId: string;
  }): Promise<BaseHistory> {
    return this.deps.history(input);
  }

  mirrorPath(input: { tenantId: string; projectId: string }): string {
    const path = this.deps.projectManager.mirrorPath(input);
    if (!path)
      throw new Error(
        "This host keeps no project mirror, so workspaces cannot start at a ref",
      );
    return path;
  }

  /** Fetch `ref` and pin the commit it names for the session. */
  async fetch(input: {
    identity: Identity;
    projectId: string;
    sessionId: string;
    ref: string;
    pin: string;
    /** The session's connection bindings, when it has any. */
    bindings?: readonly ResolvedConnectionBinding[];
    /**
     * The start's: its waits for the mirror and the origin end, and Git
     * with them, when it aborts (ADR 0383).
     */
    signal?: AbortSignal;
  }): Promise<SessionWorkspaceBase> {
    const { signal } = input;
    return withSpan(
      {
        tracer,
        name: "agent.session.workspace.fetch",
        attributes: {
          "catamorphic.project.id": input.projectId,
          "catamorphic.tenant.id": input.identity.tenantId,
          "catamorphic.agent.session.id": input.sessionId,
          "catamorphic.git.ref": input.ref,
        },
      },
      async () => {
        const origin = await this.deps.origin({
          identity: input.identity,
          projectId: input.projectId,
        });
        if (!origin)
          throw new Error(
            `This project has no linked remote to fetch '${input.ref}' from`,
          );
        const viaBinding =
          input.bindings?.length && this.deps.bindingCredentials
            ? await this.deps.bindingCredentials({
                identity: input.identity,
                projectId: input.projectId,
                bindings: input.bindings,
                remoteUrl: origin.url,
              })
            : undefined;
        const credentials = viaBinding ?? origin.credentials;
        // What the project's origin already holds is not downloaded again
        // (ADR 0356). Lending is a saving, never a condition of the fetch.
        const coldMain = await Promise.resolve()
          .then(() =>
            this.deps.projectManager.lendToMirror({
              tenantId: input.identity.tenantId,
              projectId: input.projectId,
              ...(signal ? { signal } : {}),
            }),
          )
          .catch((error: unknown) => {
            // A start that was stopped says so just below.
            if (signal?.aborted) return;
            console.warn(
              `[catamorphic] The mirror of project ${input.projectId} could not borrow from its origin`,
              error,
            );
          });
        signal?.throwIfAborted();
        const mirrorPath = this.mirrorPath({
          tenantId: input.identity.tenantId,
          projectId: input.projectId,
        });
        await this.forgetUnkeptPins({
          tenantId: input.identity.tenantId,
          projectId: input.projectId,
          mirrorPath,
          ...(signal ? { signal } : {}),
        });
        const { commit } = await pinInMirror({
          mirrorPath,
          ...(coldMain ? { coldMain } : {}),
          url: origin.url,
          ...(credentials ? { credentials } : {}),
          ref: input.ref,
          pin: input.pin,
          ...(signal ? { signal } : {}),
          // One commit for a project that follows the repository (ADR
          // 0371); a repository Work created, and a person's own folder,
          // are given the branch whole.
          history: await this.history({
            tenantId: input.identity.tenantId,
            projectId: input.projectId,
          }),
          // The origin keeps what the pin reaches, as a ref of the
          // session's, before the pin is written (ADR 0384): the mirror
          // reads through the origin whatever it already held.
          keep: (commit) =>
            this.deps.projectManager.keepInOrigin({
              tenantId: input.identity.tenantId,
              projectId: input.projectId,
              from: mirrorPath,
              commit,
              ref: originPin({
                sessionId: input.sessionId,
                pin: input.pin,
                commit,
              }),
              ...(signal ? { signal } : {}),
            }),
        });
        return { ref: input.ref, commit };
      },
    );
  }

  /**
   * Where a chat that named no ref starts (ADR 0344): the default branch
   * of the project's linked repository, fetched now; without one, or when
   * it cannot be reached, the project's own `main`. `notice` says what the
   * agent must know about a base that is not the repository's.
   */
  async defaultBase(input: {
    identity: Identity;
    projectId: string;
    sessionId: string;
    bindings?: readonly ResolvedConnectionBinding[];
    /** The start's, as for {@link fetch}. */
    signal?: AbortSignal;
  }): Promise<{ base: SessionWorkspaceBase; notice?: string }> {
    const own = async (): Promise<SessionWorkspaceBase> => ({
      ref: "main",
      commit: await this.deps.projectManager.mainCommit({
        tenantId: input.identity.tenantId,
        projectId: input.projectId,
      }),
      source: "origin",
    });
    const origin = await this.deps
      .origin({ identity: input.identity, projectId: input.projectId })
      .catch(() => null);
    if (!origin) return { base: await own() };
    const branch = origin.branch ?? "main";
    try {
      return {
        base: await this.fetch({
          ...input,
          ref: branch,
          pin: basePin(input.sessionId),
        }),
      };
    } catch (error) {
      // A start that was stopped stops: it stands on nothing.
      if (input.signal?.aborted) throw input.signal.reason;
      const base = await own();
      const why = error instanceof Error ? error.message : String(error);
      return {
        base,
        notice: `[Workspace] The project's repository could not be reached when this chat started (${why.slice(0, 300)}), so this workspace stands on Work's own copy of the project (main at ${base.commit.slice(0, 12)}) and not on ${branch} as the repository has it now. Fetch ${branch} from origin and rebase onto it once the repository is reachable.`,
      };
    }
  }

  /**
   * The files that differ between a session's old base and its new one,
   * or `unknown`. The new base was just fetched. The old one is a commit
   * the repository holds, pinned in the mirror of the replica that fetched
   * it: where this mirror lacks it (another replica moved the chat), it is
   * fetched by its id first.
   */
  async changedFiles(input: {
    identity: Identity;
    projectId: string;
    sessionId: string;
    from: string;
    to: string;
    bindings?: readonly ResolvedConnectionBinding[];
  }): Promise<{ files: string[]; total: number } | "unknown"> {
    const mirrorPath = this.deps.projectManager.mirrorPath({
      tenantId: input.identity.tenantId,
      projectId: input.projectId,
    });
    if (!mirrorPath) return "unknown";
    const differ = () =>
      mirrorChangedFiles({
        mirrorPath,
        from: input.from,
        to: input.to,
        limit: 30,
      });
    const held = await differ();
    if (held) return held;
    await this.fetch({
      identity: input.identity,
      projectId: input.projectId,
      sessionId: input.sessionId,
      ref: input.from,
      pin: previousPin(input.sessionId),
      ...(input.bindings ? { bindings: input.bindings } : {}),
    }).catch(() => null);
    return (await differ()) ?? "unknown";
  }

  /**
   * Make a commit of the project's repository readable in a repository
   * that reads a session's ref (ADR 0374), for a comparison with the
   * session's own (the base of a pull request, say). A chat on a project
   * that follows a repository holds the commit it stands on and not the
   * commits around it (ADR 0371), so one it is asked about is fetched
   * from the code host by its id. Only a
   * commit the code host serves arrives: an id that names something else
   * the origin holds (another chat's checkpoint) is refused there.
   *
   * The fetch is signed with the credentials the project's own following
   * uses for its remote. Only a project with none is fetched with a
   * member's connection, resolved as that member (the session's owner),
   * whoever asked: the caller never borrows another's connection.
   */
  async bring(input: {
    identity: Identity;
    projectId: string;
    sessionId: string;
    commit: string;
    /** A repository on this machine that reads the session's ref (ADR 0374). */
    repoPath: string;
    /** The session's owner and its connection bindings, when it has any. */
    member?: {
      identity: Identity;
      bindings: readonly ResolvedConnectionBinding[];
    };
  }): Promise<void> {
    const scope = {
      tenantId: input.identity.tenantId,
      projectId: input.projectId,
    };
    const origin = await this.deps.origin({
      identity: input.identity,
      projectId: input.projectId,
    });
    const member =
      !origin?.credentials && input.member?.bindings.length
        ? input.member
        : undefined;
    const pin = comparedPin(input.sessionId);
    await this.fetch({
      identity: member?.identity ?? input.identity,
      projectId: input.projectId,
      sessionId: input.sessionId,
      ref: input.commit,
      pin,
      ...(member ? { bindings: member.bindings } : {}),
    });
    await borrowFromMirror({
      mirrorPath: this.mirrorPath(scope),
      pin,
      repoPath: input.repoPath,
      into: `${COMPARED_REFS}${input.commit}`,
      history: await this.history(scope),
    });
  }

  /**
   * Forget the pin of a move that settled (ADR 0384), in the mirror and
   * then in the origin, where it still names that move's commit: nothing
   * reads it again, and the origin need not keep it for the chat's life.
   */
  async forgetMove(input: {
    tenantId: string;
    projectId: string;
    sessionId: string;
    commit: string;
  }): Promise<void> {
    const pin = movePin(input.sessionId);
    const mirrorPath = this.deps.projectManager.mirrorPath(input);
    if (mirrorPath)
      await unpinMirrorRef({ mirrorPath, pin, expected: input.commit });
    await this.deps.projectManager.dropRefFromOrigin({
      tenantId: input.tenantId,
      projectId: input.projectId,
      ref: originPin({
        sessionId: input.sessionId,
        pin,
        commit: input.commit,
      }),
      expected: input.commit,
    });
  }

  /**
   * Forget a closed session's pins, in the mirror and then in the origin:
   * a mirror pin never outlives the origin's (ADR 0384).
   */
  async release(input: {
    tenantId: string;
    projectId: string;
    sessionId: string;
  }): Promise<void> {
    const mirrorPath = this.deps.projectManager.mirrorPath(input);
    if (mirrorPath) {
      await unpinMirrorRef({ mirrorPath, pin: basePin(input.sessionId) });
      await unpinMirrorRef({ mirrorPath, pin: movePin(input.sessionId) });
      await unpinMirrorRef({ mirrorPath, pin: previousPin(input.sessionId) });
      await unpinMirrorRef({ mirrorPath, pin: comparedPin(input.sessionId) });
    }
    await this.deps.projectManager.dropFromOrigin({
      tenantId: input.tenantId,
      projectId: input.projectId,
      prefix: originPins(input.sessionId),
    });
  }
}
