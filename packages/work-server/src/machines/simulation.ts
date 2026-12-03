import { createHash } from "node:crypto";
import {
  DEFAULT_LOST_AFTER_MINUTES,
  type MachineEvent,
  type MachineFacts,
  type MachinePreparation,
  type MachinePrincipal,
  type MachinesHook,
  type MachineVerb,
  normalizePrincipals,
  type PersonFacts,
  preparedFor,
  SIGN_IN_WAIT_MINUTES,
  type WaitingWork,
} from "./contract.js";
import {
  lostAfterMsOf,
  MachinePassFencedError,
  type MachinePassSummary,
  type MachinePhase,
  type MachineRecord,
  type MachineWorld,
  machineStateOf,
  machineTakes,
  type PlannedMachine,
  runMachinePass,
} from "./sequencer.js";

/*
 * A simulated Work for testing a machines hook (ADR 0349): the real
 * sequencer over machines, work and people kept in memory, with a clock a
 * test moves. A machine the hook's `create` answered for boots and
 * connects by itself after `bootSeconds`; a test places work, ends it,
 * kills a machine, or enrolls one by hand, and reads what the hook was
 * asked to do. A machine the hook prepares for an Environment is prepared
 * after `prepareSeconds`, and a chat placed on a machine that is not pays
 * for the image and the caches itself, which {@link SimulatedWork.startOf}
 * tells. No server, database or cloud is involved.
 */

/** One call the simulated Work made into the hook. */
export interface SimulatedCall {
  verb: MachineVerb;
  name: string;
  /** ISO 8601, by the simulation's clock. */
  at: string;
  ref: string | null;
  idempotencyKey: string | null;
  /** What the hook answered; undefined when it threw. */
  answer?: unknown;
  /** What it threw. */
  error?: string;
}

/** How a piece of work started on its machine. */
export interface SimulatedStart {
  machine: string;
  /** ISO 8601, by the simulation's clock. */
  at: string;
  /**
   * What its own preparation had to do there: build or pull the
   * Environment's image, fill its caches. Both false on a machine prepared
   * for its Environment.
   */
  imageBuilt: boolean;
  cachesFilled: boolean;
}

interface SimulatedPreparation {
  project: string;
  environment: string;
  status: MachinePreparation["status"];
  commit: string | null;
  error: string | null;
  since: number;
  /** When it is prepared, while it is preparing. */
  readyAt: number | null;
}

interface SimulatedMachine {
  name: string;
  managed: boolean;
  ref: string | null;
  enrollment: { code: string; idempotencyKey: string } | null;
  generation: number;
  labels: Readonly<Record<string, string>>;
  for: readonly MachinePrincipal[] | null;
  spare: boolean;
  project: string | null;
  preparations: SimulatedPreparation[];
  /** Its worker connected and `onConnected` has not heard yet. */
  connectedPending: boolean;
  trusted: boolean;
  options: Readonly<Record<string, unknown>>;
  lostAfterMinutes: number | null;
  reason: string | null;
  phase: MachinePhase;
  phaseSince: number;
  startAskedAt: number | null;
  refused: { count: number; at: number } | null;
  droppedAt: number | null;
  disabledAt: number | null;
  reset: { for: readonly MachinePrincipal[] | null } | null;
  notice: string | null;
  lastError: { verb: MachineVerb; message: string; at: number } | null;
  destroyRequestedAt: number | null;
  revoked: boolean;
  /** Its worker runs and reaches the server. */
  alive: boolean;
  /** When its worker connects, once it boots. */
  connectsAt: number | null;
  lastSeenAt: number | null;
  /** Its workspaces: the work on it, busy, quiet or stopped (ADR 0361). */
  holding: HeldWorkspace[];
  lastReleasedAt: number | null;
  resets: number;
  /** When its install said hello; null while nothing from it arrived. */
  helloAt: number | null;
  /** When Work said it has not connected; null before. */
  unconnectedNotedAt: number | null;
  /** Machines of its name before it, in a row, that never connected. */
  replacedUnconnected: number;
}

/**
 * A workspace a machine holds (ADR 0361): `busy` while its chat works,
 * `quiet` once its turn ended and nobody uses it, `stopped` once its
 * machine stopped with it. A stopped one keeps its reservation.
 */
interface HeldWorkspace {
  work: WaitingWork;
  state: "busy" | "quiet" | "stopped";
  /** When it became quiet. */
  quietAt: number | null;
}

export interface SimulatedWorkOptions {
  hook: MachinesHook;
  /** ISO 8601 start of the simulation's clock. */
  start?: string;
  /** Seconds a created or started machine takes to connect (default 60). */
  bootSeconds?: number;
  /**
   * Seconds a preparation takes: the image build and the cache fills
   * (default 600).
   */
  prepareSeconds?: number;
  /** A preparation that fails, with this error, instead of finishing. */
  failPreparation?: (args: {
    machine: string;
    project: string;
    environment: string;
  }) => string | undefined;
  /** Workspaces one machine holds at once (default 4). */
  workspacesPerMachine?: number;
  /** How machines isolate agents (default "sandbox"). */
  isolation?: "process" | "sandbox";
  people?: readonly PersonFacts[];
  controlPlaneUrl?: string;
  /**
   * Whether another replica took the sequencer's claim, asked before every
   * change a pass makes: true ends the pass there, as a moved claim does.
   */
  claimLost?: () => boolean;
}

/** The simulated Work: machines, work and people in memory, and a clock. */
export class SimulatedWork {
  /** Every call into the hook, in order. */
  readonly calls: SimulatedCall[] = [];
  /** Every machine event, in order. */
  readonly events: MachineEvent[] = [];
  /** Every line a pass logged, in order. */
  readonly log: string[] = [];
  /** What the latest plan failed with, or null. */
  planError: string | null = null;
  people: PersonFacts[];
  private clock: number;
  // Replica memory (single process): test fixtures are never shared by a server.
  private readonly machines = new Map<string, SimulatedMachine>();
  private waitingWork: WaitingWork[] = [];
  // Replica memory (single process): placement decisions in this simulation.
  private readonly waitingFor = new Map<
    string,
    { name: string; state: "starting" | "resuming" }
  >();
  // Replica memory (single process): how each piece of work started here.
  private readonly starts = new Map<string, SimulatedStart>();
  private workCount = 0;
  private generations = 0;
  // Replica memory (single process): machines that a test keeps disconnected.
  private readonly neverConnect = new Set<string>();
  /** A create whose answer is lost on its way back, once. */
  private answerLost = false;
  // Replica memory (single process): names whose machine never connected.
  private readonly unconnected = new Map<
    string,
    { count: number; at: number }
  >();

  constructor(private readonly options: SimulatedWorkOptions) {
    this.clock = Date.parse(options.start ?? "2026-01-01T00:00:00.000Z");
    this.people = [...(options.people ?? [])];
  }

  /** The simulation's time (ISO 8601). */
  get now(): string {
    return new Date(this.clock).toISOString();
  }

  /** Machines as the plan reads them. */
  facts(): MachineFacts[] {
    return this.records().map((record) => record.facts);
  }

  machine(name: string): MachineFacts | undefined {
    return this.facts().find((machine) => machine.name === name);
  }

  /** Work still waiting for a machine. */
  waiting(): readonly WaitingWork[] {
    return this.waitingWork;
  }

  /** The machine being started or resumed for a piece of waiting work. */
  startingFor(
    workId: string,
  ): { name: string; state: "starting" | "resuming" } | undefined {
    return this.waitingFor.get(workId);
  }

  /** Where a piece of work runs, once it has a machine. */
  placedOn(workId: string): string | undefined {
    for (const machine of this.machines.values())
      if (machine.holding.some((held) => held.work.id === workId))
        return machine.name;
    return undefined;
  }

  /**
   * How a piece of work started: on which machine, and whether its own
   * preparation built the image or filled the caches there.
   */
  startOf(workId: string): SimulatedStart | undefined {
    return this.starts.get(workId);
  }

  /** Add work that needs a machine; it waits until one takes it. */
  addWork(
    work: Partial<Omit<WaitingWork, "id">> & { project: string },
  ): WaitingWork {
    this.workCount += 1;
    const added: WaitingWork = {
      id: `work-${this.workCount}`,
      kind: "chat",
      user: null,
      key: null,
      environment: "default",
      pool: {},
      requirements: { resources: {}, capabilities: [] },
      reason: "unavailable",
      waitingSince: this.now,
      machine: null,
      ...work,
    };
    this.waitingWork.push(added);
    this.place();
    return added;
  }

  /** The work ended: its workspace is given back. */
  finishWork(workId: string): void {
    this.waitingWork = this.waitingWork.filter((work) => work.id !== workId);
    for (const machine of this.machines.values()) {
      const before = machine.holding.length;
      machine.holding = machine.holding.filter(
        (held) => held.work.id !== workId,
      );
      if (machine.holding.length < before) machine.lastReleasedAt = this.clock;
    }
  }

  /**
   * The work's turn ended and nobody uses its workspace (ADR 0361): the
   * machine keeps it, quiet, and may stop with it.
   */
  quietWork(workId: string): void {
    const held = this.heldWorkspace(workId);
    if (held?.state !== "busy") return;
    held.state = "quiet";
    held.quietAt = this.clock;
  }

  /**
   * The work's chat works again in its kept workspace (ADR 0361): a quiet
   * one is busy at once; a stopped one is woken while its machine serves,
   * or waits for that machine by name.
   */
  workAgain(workId: string): void {
    const machine = [...this.machines.values()].find((candidate) =>
      candidate.holding.some((held) => held.work.id === workId),
    );
    const held = this.heldWorkspace(workId);
    if (!machine || !held || held.state === "busy") return;
    if (held.state === "quiet" || this.serves(machine)) {
      held.state = "busy";
      held.quietAt = null;
      return;
    }
    if (this.waitingWork.some((work) => work.id === workId)) return;
    this.waitingWork.push({
      ...held.work,
      reason: "unavailable",
      machine: machine.name,
      waitingSince: this.now,
    });
  }

  private heldWorkspace(workId: string): HeldWorkspace | undefined {
    for (const machine of this.machines.values()) {
      const held = machine.holding.find((entry) => entry.work.id === workId);
      if (held) return held;
    }
    return undefined;
  }

  /** It takes work now: running, live, and neither dropped nor being reset. */
  private serves(machine: SimulatedMachine): boolean {
    return (
      machine.phase === "running" &&
      this.live(machine) &&
      machine.droppedAt === null &&
      machine.reset === null
    );
  }

  /**
   * A machine's stopped workspaces go with it (ADR 0361): work waiting for
   * it waits for any machine open to it instead. A sign-in stays for its
   * member's machine (ADR 0363).
   */
  private forgetStopped(machine: SimulatedMachine): void {
    machine.holding = machine.holding.filter(
      (held) => held.state !== "stopped",
    );
    this.waitingWork = this.waitingWork.map((work) =>
      work.machine === machine.name && work.kind !== "sign-in"
        ? { ...work, machine: null }
        : work,
    );
  }

  /** An operator enrolls a machine by hand; it connects after it boots. */
  enrollByHand(args: {
    name: string;
    for?: readonly MachinePrincipal[];
    labels?: Readonly<Record<string, string>>;
    trusted?: boolean;
  }): void {
    const machine = this.blank({
      name: args.name,
      managed: false,
      spare: false,
      project: null,
      for: args.for === undefined ? null : normalizePrincipals(args.for),
      labels: args.labels ?? {},
      trusted: args.trusted ?? false,
      options: {},
      lostAfterMinutes: null,
      reason: null,
    });
    machine.connectsAt = this.clock + this.bootMs;
    this.machines.set(args.name, machine);
  }

  /** The machine dies: its worker stops calling. Its platform is the test's to end. */
  lose(name: string): void {
    const machine = this.require(name);
    machine.alive = false;
    machine.connectsAt = null;
  }

  /** A machine that was only unreachable calls again. */
  revive(name: string): void {
    const machine = this.require(name);
    if (machine.phase !== "running" || machine.revoked) return;
    machine.alive = true;
    machine.lastSeenAt = this.clock;
  }

  /** A machine by this name never connects once created. */
  neverConnects(name: string): void {
    this.neverConnect.add(name);
  }

  /** When Work recorded that a machine has not connected; null before. */
  unconnectedSince(name: string): string | null {
    const at = this.machines.get(name)?.unconnectedNotedAt ?? null;
    return at === null ? null : iso(at);
  }

  /** Whatever kept machines of this name from connecting is fixed. */
  mayConnect(name: string): void {
    this.neverConnect.delete(name);
    const machine = this.machines.get(name);
    if (machine?.phase === "starting" && machine.ref !== null)
      machine.connectsAt ??= this.clock + this.bootMs;
  }

  /**
   * The machine's install reaches the server before it installs anything
   * (ADR 0369): it has a route. Nothing for a machine that already connected.
   */
  hello(name: string): void {
    const machine = this.require(name);
    if (machine.phase === "starting") machine.helloAt ??= this.clock;
  }

  /**
   * An operator revokes a machine (ADR 0369): one that never connected is
   * destroyed by the next pass, and the plan makes it again.
   */
  revoke(name: string): void {
    const machine = this.require(name);
    if (!machine.managed || machine.phase !== "starting") return;
    if (machine.ref !== null) machine.unconnectedNotedAt ??= this.clock;
    machine.phase = "destroying";
    machine.phaseSince = this.clock;
    machine.destroyRequestedAt ??= this.clock;
    machine.connectsAt = null;
  }

  /** An operator disables or enables a machine. */
  setDisabled(name: string, disabled: boolean): void {
    this.require(name).disabledAt = disabled ? this.clock : null;
  }

  /**
   * A member begins a sign-in on a stopped machine of their own (ADR
   * 0363): work for exactly that machine, which it takes once it serves
   * (the app begins the sign-in again there). It holds no workspace, and
   * after {@link SIGN_IN_WAIT_MINUTES} it waits no more.
   */
  beginSignIn(args: {
    machine: string;
    member: string;
    project: string;
    environment?: string;
  }): WaitingWork {
    return this.addWork({
      kind: "sign-in",
      machine: args.machine,
      user: args.member,
      project: args.project,
      ...(args.environment ? { environment: args.environment } : {}),
    });
  }

  /**
   * The next create's answer is lost on its way back (the server stopped,
   * the network failed): the hook made its machine, and Work must ask again.
   */
  loseNextCreateAnswer(): void {
    this.answerLost = true;
  }

  /** Move the clock; machines boot, renew, and take waiting work as it passes. */
  advance(args: { seconds?: number; minutes?: number }): void {
    const until =
      this.clock + (args.seconds ?? 0) * 1_000 + (args.minutes ?? 0) * 60_000;
    while (this.clock < until) {
      this.clock = Math.min(until, this.clock + 5_000);
      this.tick();
    }
    this.tick();
  }

  /** One pass of the real sequencer over the simulation. */
  async pass(): Promise<MachinePassSummary> {
    this.tick();
    const summary = await runMachinePass({
      hook: this.recordingHook(),
      world: this.world(),
      verbTimeoutMs: 5_000,
      planTimeoutMs: 5_000,
      log: (line) => this.log.push(line),
      fence: async () => {
        if (this.options.claimLost?.()) throw new MachinePassFencedError();
      },
    });
    this.tick();
    return summary;
  }

  /** Passes a few seconds apart until one changes nothing, or `limit` ran. */
  async settle(args: { limit?: number; seconds?: number } = {}): Promise<{
    quiet: boolean;
    passes: MachinePassSummary[];
  }> {
    const passes: MachinePassSummary[] = [];
    for (let index = 0; index < (args.limit ?? 40); index += 1) {
      const before = this.calls.length;
      const summary = await this.pass();
      passes.push(summary);
      const verbs = this.calls
        .slice(before)
        .filter((call) => call.verb !== "describe");
      if (verbs.length === 0 && quietSummary(summary) && !this.transient())
        return { quiet: true, passes };
      this.advance({ seconds: args.seconds ?? 30 });
    }
    return { quiet: false, passes };
  }

  /** Something is still on its way: a boot, a stop, a destruction. */
  private transient(): boolean {
    return [...this.machines.values()].some(
      (machine) =>
        machine.phase === "stopping" ||
        machine.phase === "destroying" ||
        (machine.phase === "resuming" && machine.alive === false) ||
        (machine.phase === "starting" &&
          machine.connectsAt !== null &&
          !this.neverConnect.has(machine.name)) ||
        (machine.connectedPending && this.live(machine)) ||
        (this.live(machine) &&
          machine.preparations.some((entry) => entry.status === "preparing")),
    );
  }

  private get bootMs(): number {
    return (this.options.bootSeconds ?? 60) * 1_000;
  }

  private require(name: string): SimulatedMachine {
    const machine = this.machines.get(name);
    if (!machine) throw new Error(`The simulation has no machine '${name}'`);
    return machine;
  }

  private blank(args: {
    name: string;
    managed: boolean;
    for: readonly MachinePrincipal[] | null;
    spare: boolean;
    project: string | null;
    labels: Readonly<Record<string, string>>;
    trusted: boolean;
    options: Readonly<Record<string, unknown>>;
    lostAfterMinutes: number | null;
    reason: string | null;
  }): SimulatedMachine {
    return {
      ...args,
      preparations: [],
      connectedPending: false,
      ref: null,
      enrollment: null,
      generation: 0,
      phase: "starting",
      phaseSince: this.clock,
      startAskedAt: null,
      refused: null,
      droppedAt: null,
      disabledAt: null,
      reset: null,
      notice: null,
      lastError: null,
      destroyRequestedAt: null,
      revoked: false,
      alive: false,
      connectsAt: null,
      lastSeenAt: null,
      holding: [],
      lastReleasedAt: null,
      resets: 0,
      helloAt: null,
      unconnectedNotedAt: null,
      replacedUnconnected: 0,
    };
  }

  private newEnrollment(machine: SimulatedMachine): void {
    this.generations += 1;
    machine.generation = this.generations;
    const code = `wke_simulated_${machine.name}_${this.generations}`;
    machine.enrollment = {
      code,
      idempotencyKey: createHash("sha256").update(code).digest("hex"),
    };
  }

  private live(machine: SimulatedMachine): boolean {
    return (
      machine.alive &&
      !machine.revoked &&
      machine.disabledAt === null &&
      (machine.phase === "running" || machine.phase === "resuming")
    );
  }

  /** Boot what is due, renew what is alive, and place waiting work. */
  private tick(): void {
    for (const machine of this.machines.values()) {
      if (
        machine.connectsAt !== null &&
        machine.connectsAt <= this.clock &&
        !this.neverConnect.has(machine.name) &&
        machine.disabledAt === null &&
        (machine.phase === "starting" || machine.phase === "resuming")
      ) {
        const kind =
          machine.phase === "starting"
            ? "machine.connected"
            : "machine.started";
        machine.phase = "running";
        machine.phaseSince = this.clock;
        machine.startAskedAt = null;
        machine.alive = true;
        machine.connectsAt = null;
        machine.connectedPending = true;
        machine.unconnectedNotedAt = null;
        machine.replacedUnconnected = 0;
        this.emit(kind, machine);
      }
      if (this.live(machine)) machine.lastSeenAt = this.clock;
      // A preparation ends once its image is built and its caches filled.
      for (const preparation of machine.preparations)
        if (
          preparation.status === "preparing" &&
          preparation.readyAt !== null &&
          preparation.readyAt <= this.clock &&
          this.live(machine)
        ) {
          const error = this.options.failPreparation?.({
            machine: machine.name,
            project: preparation.project,
            environment: preparation.environment,
          });
          preparation.status = error === undefined ? "prepared" : "failed";
          preparation.error = error ?? null;
          preparation.since = this.clock;
          preparation.readyAt = null;
        }
    }
    this.place();
  }

  private place(): void {
    const capacity = this.options.workspacesPerMachine ?? 4;
    const isolation = this.options.isolation ?? "sandbox";
    // A sign-in that waited its time is no reason for a machine.
    this.waitingWork = this.waitingWork.filter(
      (work) =>
        work.kind !== "sign-in" ||
        this.clock - Date.parse(work.waitingSince) <
          SIGN_IN_WAIT_MINUTES * 60_000,
    );
    this.waitingWork = this.waitingWork.filter((work) => {
      // A sign-in needs its machine serving (ADR 0363).
      if (work.kind === "sign-in") {
        const machine = work.machine ? this.machines.get(work.machine) : null;
        if (!machine || !this.serves(machine) || !machineTakes(machine, work))
          return true;
        this.starts.set(work.id, {
          machine: machine.name,
          at: this.now,
          imageBuilt: false,
          cachesFilled: false,
        });
        this.waitingFor.delete(work.id);
        return false;
      }
      // Its stopped workspace is woken where it is kept (ADR 0361).
      if (work.machine !== null) {
        const keeper = this.machines.get(work.machine);
        const held = keeper?.holding.find((entry) => entry.work.id === work.id);
        if (!keeper || !held) return true;
        if (!this.serves(keeper)) return true;
        held.state = "busy";
        held.quietAt = null;
        this.waitingFor.delete(work.id);
        return false;
      }
      const takers = [...this.machines.values()]
        .filter(
          (machine) =>
            machine.phase === "running" &&
            this.live(machine) &&
            machine.droppedAt === null &&
            machine.reset === null &&
            machine.holding.length < capacity &&
            (machine.trusted ||
              isolation === "sandbox" ||
              (machine.for !== null && machine.for.length === 1)) &&
            machineTakes(machine, work),
        )
        // Narrowest first: a machine for fewer principals before a shared
        // one; among those, one prepared for the work's Environment.
        .sort(
          (left, right) =>
            (left.for?.length ?? Number.POSITIVE_INFINITY) -
              (right.for?.length ?? Number.POSITIVE_INFINITY) ||
            Number(this.warm(right, work)) - Number(this.warm(left, work)),
        );
      const taker = takers[0];
      if (!taker) return true;
      const warm = this.warm(taker, work);
      taker.holding.push({ work, state: "busy", quietAt: null });
      // A spare is handed to the first chat key placed on it, in the step
      // that places the chat (ADR 0360): no second key lands there.
      if (taker.spare && work.key !== null && work.kind !== "fill") {
        taker.for = [{ project: work.project, key: work.key }];
        taker.spare = false;
      }
      this.starts.set(work.id, {
        machine: taker.name,
        at: this.now,
        imageBuilt: !warm,
        cachesFilled: !warm,
      });
      this.waitingFor.delete(work.id);
      return false;
    });
  }

  private warm(machine: SimulatedMachine, work: WaitingWork): boolean {
    return preparedFor({
      machine: { preparations: this.preparationsOf(machine) },
      project: work.project,
      environment: work.environment,
    });
  }

  private preparationsOf(machine: SimulatedMachine): MachinePreparation[] {
    return machine.preparations.map((preparation) => ({
      project: preparation.project,
      environment: preparation.environment,
      status: preparation.status,
      commit: preparation.commit,
      error: preparation.error,
      since: iso(preparation.since),
    }));
  }

  private emit(kind: MachineEvent["kind"], machine: SimulatedMachine): void {
    const event: MachineEvent = {
      kind,
      at: this.now,
      machine: {
        name: machine.name,
        ref: machine.ref,
        managed: machine.managed,
        labels: machine.labels,
        for: machine.for,
        project: machine.project,
        options: machine.options,
        reason: machine.reason,
      },
    };
    this.events.push(event);
    void Promise.resolve(this.options.hook.onEvent?.(event)).catch(() => {});
  }

  private records(): MachineRecord[] {
    const capacity = this.options.workspacesPerMachine ?? 4;
    return [...this.machines.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((machine) => {
        const seen = machine.lastSeenAt ?? machine.phaseSince;
        const state = machineStateOf({
          phase: machine.phase,
          dropped: machine.droppedAt !== null,
          disabled: machine.disabledAt !== null,
          live: this.live(machine),
          unseenForMs: this.clock - seen,
          lostAfterMs: lostAfterMsOf({
            lostAfterMinutes: machine.lostAfterMinutes,
            defaultMinutes: DEFAULT_LOST_AFTER_MINUTES,
          }),
          startAskedForMs:
            machine.startAskedAt === null
              ? null
              : this.clock - machine.startAskedAt,
          phaseForMs: this.clock - machine.phaseSince,
        });
        const since =
          state === "unreachable" || state === "lost"
            ? machine.phase === "resuming"
              ? (machine.startAskedAt ?? seen)
              : seen
            : state === "disabled"
              ? (machine.disabledAt ?? machine.phaseSince)
              : state === "draining"
                ? (machine.droppedAt ?? machine.phaseSince)
                : machine.phaseSince;
        const connected = machine.phase !== "starting";
        const live = machine.holding.filter((held) => held.state !== "stopped");
        const facts: MachineFacts = {
          name: machine.name,
          ref: machine.ref,
          managed: machine.managed,
          state,
          since: iso(since),
          labels: machine.labels,
          for: machine.for,
          spare: machine.spare,
          project: machine.project,
          preparations: this.preparationsOf(machine),
          trusted: machine.trusted,
          options: machine.options,
          reason: machine.reason,
          holding: {
            workspaces: live.length,
            stopped: machine.holding.length - live.length,
            for: normalizePrincipals(
              live.map(({ work }) =>
                work.user !== null
                  ? { user: work.user }
                  : work.key !== null
                    ? { project: work.project, key: work.key }
                    : { project: work.project },
              ),
            ),
          },
          quietSince:
            (state === "serving" || state === "draining") &&
            live.every((held) => held.state === "quiet")
              ? iso(
                  Math.max(
                    machine.phaseSince,
                    machine.lastReleasedAt ?? 0,
                    ...live.map((held) => held.quietAt ?? 0),
                  ),
                )
              : null,
          lastSeenAt:
            machine.lastSeenAt === null ? null : iso(machine.lastSeenAt),
          capacity: connected ? { workspaces: capacity } : null,
          usage: connected
            ? {
                workspaces: machine.holding.length,
                cpuMillis: 0,
                memoryMb: 0,
                storageMb: 0,
              }
            : null,
          disk: null,
          isolation: connected ? (this.options.isolation ?? "sandbox") : null,
          signedIn: [],
          replacedUnconnected: machine.replacedUnconnected,
          notice: machine.notice,
          lastError: machine.lastError
            ? {
                verb: machine.lastError.verb,
                message: machine.lastError.message,
                at: iso(machine.lastError.at),
              }
            : null,
        };
        return {
          facts,
          phase: machine.phase,
          phaseSince: iso(machine.phaseSince),
          idempotencyKey: machine.enrollment?.idempotencyKey ?? null,
          dropped: machine.droppedAt !== null,
          refused: machine.refused
            ? { count: machine.refused.count, at: iso(machine.refused.at) }
            : null,
          reset: machine.reset,
          startAsked: machine.startAskedAt !== null,
          destroyRequestedAt:
            machine.destroyRequestedAt === null
              ? null
              : iso(machine.destroyRequestedAt),
          lostAfterMinutes: machine.lostAfterMinutes,
          revoked: machine.revoked,
          connectedPending: machine.connectedPending,
          helloAt: machine.helloAt === null ? null : iso(machine.helloAt),
          unconnectedNotedAt:
            machine.unconnectedNotedAt === null
              ? null
              : iso(machine.unconnectedNotedAt),
        };
      });
  }

  /** The hook, with every call recorded and a lost answer simulated. */
  private recordingHook(): MachinesHook {
    const { hook } = this.options;
    const record = async <T>(
      call: Pick<SimulatedCall, "verb" | "name" | "ref" | "idempotencyKey">,
      run: () => Promise<T>,
    ): Promise<T> => {
      const entry: SimulatedCall = { ...call, at: this.now };
      this.calls.push(entry);
      try {
        const answer = await run();
        entry.answer = answer;
        return answer;
      } catch (error) {
        entry.error = error instanceof Error ? error.message : String(error);
        throw error;
      }
    };
    const target = (args: {
      name: string;
      ref: string | null;
      idempotencyKey: string | null;
    }) => ({
      name: args.name,
      ref: args.ref,
      idempotencyKey: args.idempotencyKey,
    });
    const stop = hook.stop?.bind(hook);
    const start = hook.start?.bind(hook);
    const describe = hook.describe?.bind(hook);
    const onConnected = hook.onConnected?.bind(hook);
    return {
      plan: (facts) => hook.plan(facts),
      ...(onConnected
        ? {
            onConnected: (args) =>
              record(
                {
                  verb: "onConnected",
                  name: args.machine.name,
                  ref: args.machine.ref,
                  idempotencyKey: null,
                },
                async () => {
                  await onConnected(args);
                },
              ),
          }
        : {}),
      create: async (request) => {
        const entry: SimulatedCall = {
          verb: "create",
          name: request.name,
          ref: null,
          idempotencyKey: request.enrollment.idempotencyKey,
          at: this.now,
        };
        this.calls.push(entry);
        const answer = await hook.create(request).catch((error: unknown) => {
          entry.error = error instanceof Error ? error.message : String(error);
          throw error;
        });
        entry.answer = answer;
        if (this.answerLost) {
          // The hook answered (and may have made its machine); Work never
          // heard it.
          this.answerLost = false;
          entry.error = "simulated: the answer was lost on its way back";
          throw new Error(
            "simulated: the answer to create was lost on its way back",
          );
        }
        return answer;
      },
      destroy: (args) =>
        record({ verb: "destroy", ...target(args) }, () => hook.destroy(args)),
      ...(stop
        ? {
            stop: (args) =>
              record({ verb: "stop", ...target(args) }, () => stop(args)),
          }
        : {}),
      ...(start
        ? {
            start: (args) =>
              record({ verb: "start", ...target(args) }, () => start(args)),
          }
        : {}),
      ...(describe
        ? {
            describe: (args) =>
              record({ verb: "describe", ...target(args) }, () =>
                describe(args),
              ),
          }
        : {}),
    };
  }

  private world(): MachineWorld {
    const set = (name: string, change: (machine: SimulatedMachine) => void) => {
      const machine = this.machines.get(name);
      if (machine) change(machine);
    };
    const phase = (machine: SimulatedMachine, next: MachinePhase) => {
      machine.phase = next;
      machine.phaseSince = this.clock;
      machine.startAskedAt = null;
    };
    /** Revoke its worker and begin destroying it. */
    const condemn = (machine: SimulatedMachine) => {
      phase(machine, "destroying");
      machine.destroyRequestedAt ??= this.clock;
      machine.revoked = true;
      machine.alive = false;
      machine.connectsAt = null;
      // Its work is retired: its busy chats wait for another machine. A
      // quiet or stopped workspace goes with it; its chat continues from
      // its save when it next works (ADR 0361).
      this.forgetStopped(machine);
      for (const { work, state } of machine.holding)
        if (state === "busy")
          this.waitingWork.push({
            ...work,
            machine: null,
            waitingSince: this.now,
          });
      machine.holding = [];
    };
    return {
      controlPlaneUrl:
        this.options.controlPlaneUrl ?? "https://work.example.test",
      now: async () => this.now,
      records: async () => this.records(),
      work: async () => [...this.waitingWork],
      people: async () => [...this.people],
      intend: async ({ machine: planned }: { machine: PlannedMachine }) => {
        if (this.machines.has(planned.name)) return false;
        const machine = this.blank({
          name: planned.name,
          managed: true,
          for: planned.for,
          spare: planned.spare,
          project: planned.project,
          labels: planned.labels,
          trusted: planned.trusted,
          options: planned.options,
          lostAfterMinutes: planned.lostAfterMinutes,
          reason: planned.reason,
        });
        // What a machine of this name left behind, within a day.
        const left = this.unconnected.get(planned.name);
        this.unconnected.delete(planned.name);
        if (left && this.clock - left.at < 24 * 60 * 60_000)
          machine.replacedUnconnected = left.count;
        this.newEnrollment(machine);
        this.machines.set(planned.name, machine);
        return true;
      },
      enrollment: async ({ name }) =>
        this.machines.get(name)?.enrollment ?? null,
      reissue: async ({ name }) =>
        set(name, (machine) => {
          if (
            machine.managed &&
            !machine.enrollment &&
            machine.phase === "starting"
          )
            this.newEnrollment(machine);
        }),
      created: async ({ name, ref }) =>
        set(name, (machine) => {
          // Starting on its platform from now (ADR 0369).
          if (machine.phase === "starting" && machine.ref === null)
            machine.phaseSince = this.clock;
          machine.ref = ref;
          machine.refused = null;
          if (machine.phase === "starting")
            machine.connectsAt ??= this.clock + this.bootMs;
        }),
      refused: async ({ name, reason }) =>
        set(name, (machine) => {
          machine.enrollment = null;
          machine.refused = {
            count: (machine.refused?.count ?? 0) + 1,
            at: this.clock,
          };
          machine.lastError = {
            verb: "create",
            message: `Its platform refused: ${reason}`,
            at: this.clock,
          };
        }),
      configure: async ({ name, ...settings }) =>
        set(name, (machine) => {
          machine.labels = settings.labels;
          machine.trusted = settings.trusted;
          machine.reason = settings.reason;
          machine.lostAfterMinutes = settings.lostAfterMinutes;
          machine.spare = settings.spare;
          machine.project = settings.project;
        }),
      prepare: async ({ name, project, environment, commit }) => {
        const machine = this.require(name);
        const existing = machine.preparations.find(
          (entry) =>
            entry.project === project && entry.environment === environment,
        );
        // Joined as it is, unless it failed: then it starts again.
        if (!existing || existing.status === "failed") {
          const started: SimulatedPreparation = {
            project,
            environment,
            status: "preparing",
            commit: commit ?? null,
            error: null,
            since: this.clock,
            readyAt: this.clock + (this.options.prepareSeconds ?? 600) * 1_000,
          };
          machine.preparations = [
            ...machine.preparations.filter((entry) => entry !== existing),
            started,
          ];
        }
        const preparation = this.preparationsOf(machine).find(
          (entry) =>
            entry.project === project && entry.environment === environment,
        );
        if (!preparation) throw new Error("The preparation was not recorded");
        return preparation;
      },
      heardConnected: async ({ name }) =>
        set(name, (machine) => {
          machine.connectedPending = false;
        }),
      setFor: async ({ name, for: principals }) =>
        set(name, (machine) => {
          machine.for = principals;
          machine.reset = null;
        }),
      beginReset: async ({ name, for: principals }) =>
        set(name, (machine) => {
          machine.reset = { for: principals };
        }),
      reset: async ({ name }) => {
        const machine = this.require(name);
        if (!this.live(machine)) return "offline";
        if (machine.holding.some((held) => held.state !== "stopped"))
          return "busy";
        this.forgetStopped(machine);
        machine.for = machine.reset?.for ?? machine.for;
        machine.reset = null;
        machine.resets += 1;
        // Nothing of a preparation is left on a reset machine.
        machine.preparations = [];
        return "done";
      },
      drop: async ({ name }) =>
        set(name, (machine) => {
          machine.droppedAt ??= this.clock;
        }),
      undrop: async ({ name }) =>
        set(name, (machine) => {
          machine.droppedAt = null;
        }),
      retire: async ({ name }) => {
        const machine = this.require(name);
        if (
          machine.holding.some((held) => held.state !== "stopped") &&
          !machine.revoked
        )
          return false;
        condemn(machine);
        return true;
      },
      declareLost: async ({ name, unseenForMs }) => {
        const machine = this.require(name);
        if (this.live(machine) && machine.phase === "running") return false;
        const seen = machine.lastSeenAt ?? machine.phaseSince;
        if (machine.phase === "running" && this.clock - seen < unseenForMs)
          return false;
        condemn(machine);
        return true;
      },
      // Its quiet workspaces stop with it (ADR 0361); a busy one keeps it.
      beginStop: async ({ name }) => {
        const machine = this.require(name);
        if (
          machine.holding.some((held) => held.state === "busy") ||
          machine.phase !== "running"
        )
          return false;
        for (const held of machine.holding) {
          held.state = "stopped";
          held.quietAt = null;
        }
        phase(machine, "stopping");
        return true;
      },
      stopped: async ({ name }) =>
        set(name, (machine) => {
          phase(machine, "stopped");
          machine.alive = false;
        }),
      beginResume: async ({ name }) => {
        const machine = this.require(name);
        if (machine.phase !== "stopped") return false;
        phase(machine, "resuming");
        return true;
      },
      // Stopped on its platform, not by Work: resumed with what it holds.
      resumeStopped: async ({ name }) => {
        const machine = this.require(name);
        if (machine.phase !== "running" || this.live(machine)) return false;
        phase(machine, "resuming");
        return true;
      },
      startAsked: async ({ name }) =>
        set(name, (machine) => {
          machine.startAskedAt = this.clock;
          machine.connectsAt = this.clock + this.bootMs;
        }),
      forget: async ({ name, unconnected }) => {
        const machine = this.machines.get(name);
        if (machine) this.forgetStopped(machine);
        this.machines.delete(name);
        if (unconnected !== undefined)
          this.unconnected.set(name, { count: unconnected, at: this.clock });
      },
      note: async ({ name, notice }) =>
        set(name, (machine) => {
          machine.notice = notice;
        }),
      unconnected: async ({ name, notice }) =>
        set(name, (machine) => {
          machine.unconnectedNotedAt = this.clock;
          machine.notice = notice;
        }),
      failed: async ({ name, verb, message }) =>
        set(name, (machine) => {
          machine.lastError = { verb, message, at: this.clock };
        }),
      succeeded: async ({ name, verb }) =>
        set(name, (machine) => {
          if (machine.lastError?.verb === verb) machine.lastError = null;
        }),
      event: async (event) => {
        this.events.push(event);
        await Promise.resolve(this.options.hook.onEvent?.(event)).catch(
          () => {},
        );
      },
      planned: async ({ error }) => {
        this.planError = error;
      },
      waiting: async ({ machines }) => {
        this.waitingFor.clear();
        for (const [work, machine] of machines)
          this.waitingFor.set(work, machine);
      },
    };
  }

  /** How often a machine was reset before its principals changed. */
  resetsOf(name: string): number {
    return this.machines.get(name)?.resets ?? 0;
  }
}

function iso(time: number): string {
  return new Date(time).toISOString();
}

/** A pass that changed nothing and failed at nothing. */
export function quietSummary(summary: MachinePassSummary): boolean {
  return (
    summary.planError === undefined &&
    summary.created.length +
      summary.updated.length +
      summary.reset.length +
      summary.released.length +
      summary.lost.length +
      summary.stopped.length +
      summary.resumed.length +
      summary.destroying.length +
      summary.destroyed.length +
      summary.failed.length ===
      0
  );
}
