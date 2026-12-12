import { createHash } from "node:crypto";
import type {
  DesiredMachine,
  MachineConnected,
  MachineFacts,
  MachinePlanFacts,
  MachinePrincipal,
  MachinesHook,
  PersonFacts,
  WaitingWork,
} from "@catamorphic/work-server";

/*
 * Small policies for a machines hook's `plan` (ADR 0349): host code from
 * the `machines-policies` pack, yours to change. Policy is code: Work asks
 * `plan` for the machines that should exist and works out the difference.
 * Each policy here takes the facts and the machines planned so far and
 * returns the machines planned after it; `compose` runs them in order.
 * Each policy owns its machines' lifecycle (ADR 0364), so composing them
 * never changes what another's machines do:
 *
 *   plan: compose(
 *     // A person's machine stops when quiet and is never destroyed for
 *     // being stopped: their sign-ins, volumes and images stay on its disk.
 *     onePerPerson({
 *       prefix: "desk",
 *       role: { project, role: "engineer" },
 *       stopWhenQuietMinutes: 60,
 *     }),
 *     onDemand({ prefix: "ci", max: 4, serves: (work) => work.pool.pool === "ci" }),
 *     // A review machine stops when quiet and is destroyed after 3 stopped days.
 *     onePerChatKey({
 *       prefix: "pr",
 *       project,
 *       spares: 2,
 *       environment: "review",
 *       stopWhenQuietMinutes: 30,
 *       destroyStoppedAfterDays: 3,
 *     }),
 *     replaceNeverEnrolled({ minutes: 20 }),
 *   )
 *
 * Names come from things that last (a user id, a chat key, a slot number),
 * so the same facts always give the same machines. Work that must run on
 * one machine (`work.machine`) wants exactly that one: a stopped machine it
 * names is planned running, and no policy makes another for it.
 */

export type MachinePolicy = (args: {
  facts: MachinePlanFacts;
  /** The machines planned by the policies before this one. */
  machines: readonly DesiredMachine[];
}) => readonly DesiredMachine[] | Promise<readonly DesiredMachine[]>;

/** Run policies in order; the last one's machines are the plan. */
export function compose(
  ...policies: readonly MachinePolicy[]
): MachinesHook["plan"] {
  return async (facts) => {
    let machines: readonly DesiredMachine[] = [];
    for (const policy of policies) machines = await policy({ facts, machines });
    const seen = new Set<string>();
    for (const machine of machines) {
      if (seen.has(machine.name))
        throw new Error(
          `Two policies plan a machine named '${machine.name}': give each policy its own prefix`,
        );
      seen.add(machine.name);
    }
    return machines;
  };
}

/** What a policy may set on the machines it plans. */
export interface MachineShape {
  labels?: Readonly<Record<string, string>>;
  options?: Readonly<Record<string, unknown>>;
  trusted?: boolean;
  lostAfterMinutes?: number;
}

/**
 * A stable name part from an id or key: lowercase letters, digits and
 * dashes. One that had to change, or is long, also carries a short hash,
 * so two ids never share a name.
 */
export function nameOf(value: string, limit = 40): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug === value && slug.length <= limit && slug.length > 0) return slug;
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 8);
  const head = slug.slice(0, limit - 9).replace(/-+$/g, "");
  return head ? `${head}-${hash}` : hash;
}

/**
 * Whether a machine with this name, labels and principals would take this
 * work. Work that must run on one machine (its stopped workspace is there,
 * ADR 0361, or a member's sign-in was begun on it, ADR 0363) is taken by
 * that machine alone, when it would take it otherwise (a machine with no
 * name yet takes none of it). A spare takes only its
 * project's chats that have a key.
 */
export function takes(
  machine: {
    name?: string;
    labels?: Readonly<Record<string, string>>;
    for?: readonly MachinePrincipal[] | null;
    spare?: boolean;
  },
  work: WaitingWork,
): boolean {
  if (work.machine !== null && work.machine !== machine.name) return false;
  const labels: Record<string, string> = { ...machine.labels, plane: "worker" };
  if (!Object.entries(work.pool).every(([key, value]) => labels[key] === value))
    return false;
  if (machine.for === undefined || machine.for === null) return true;
  if (machine.spare && work.key === null) return false;
  return machine.for.some((principal) => {
    if ("user" in principal) return work.user === principal.user;
    if (work.user !== null || principal.project !== work.project) return false;
    return !("key" in principal) || principal.key === work.key;
  });
}

/**
 * Minutes a machine has been stopped before a waiting chat may take its
 * place: one stopped moments ago is the likeliest to have a chat that is
 * about to work again, and giving it up at once would churn machines.
 */
const GIVE_UP_STOPPED_AFTER_MINUTES = 10;

function minutesSince(now: string, since: string | null): number {
  return since === null ? 0 : (Date.parse(now) - Date.parse(since)) / 60_000;
}

/** Whether waiting work wants this machine: it takes it, or must run there. */
function wanted(
  facts: MachinePlanFacts,
  machine: Pick<DesiredMachine, "name" | "labels" | "for" | "spare">,
): boolean {
  return facts.work.some((work) => takes(machine, work));
}

/** Whether waiting work must run on this machine and no other. */
function named(facts: MachinePlanFacts, name: string): boolean {
  return facts.work.some((work) => work.machine === name);
}

/**
 * Whether a machine is to stay stopped, or be stopped: it is stopped or
 * stopping, or it has served with nothing in use for `minutes`. Never one
 * waiting work wants, one that is not managed, or a spare (idle by design).
 */
function stopsWhenQuiet(args: {
  facts: MachinePlanFacts;
  machine: DesiredMachine;
  minutes: number;
}): boolean {
  const { facts, machine, minutes } = args;
  if (machine.spare) return false;
  const fact = factOf(facts, machine);
  if (!fact?.managed || wanted(facts, machine)) return false;
  return (
    fact.state === "stopped" ||
    fact.state === "stopping" ||
    (fact.state === "serving" &&
      fact.quietSince !== null &&
      minutesSince(facts.now, fact.quietSince) >= minutes)
  );
}

function stopped(machine: DesiredMachine, minutes: number): DesiredMachine {
  return {
    ...machine,
    state: "stopped",
    reason: `${machine.reason ?? "Planned"}. Stopped after ${minutes} quiet minutes; it starts again when work waits for it`,
  };
}

/**
 * One machine of their own for each person: everyone `people` returns, or
 * everyone active who holds `role` in a project. Named `<prefix>-<user>`.
 *
 * With `stopWhenQuietMinutes`, a machine that has had nothing in use for
 * that long is stopped, keeping its disk, and starts again when the
 * person's work waits for it. It is never destroyed for being stopped: a
 * person's sign-ins, volumes and images live on its disk. It goes only
 * when the person no longer qualifies (they left the role, or their
 * account was disabled). With `role`, the machine names that project
 * (ADR 0364), so the project's workflows hear its events.
 */
export function onePerPerson(
  config: {
    prefix: string;
    /** The people who get one; left out, everyone `role` names. */
    people?: (facts: MachinePlanFacts) => readonly PersonFacts[];
    /** Everyone active with this role in this project. */
    role?: { project: string; role: string };
    /** The project that accounts for the machines; left out, `role`'s. */
    project?: string;
    /** Stop a machine once nothing on it has been in use this long. */
    stopWhenQuietMinutes?: number;
    reason?: (person: PersonFacts) => string;
  } & MachineShape,
): MachinePolicy {
  const project = config.project ?? config.role?.project;
  return ({ facts, machines }) => {
    const { role } = config;
    const people = config.people
      ? config.people(facts)
      : facts.people.filter(
          (person) =>
            role !== undefined &&
            (person.roles[role.project] ?? []).includes(role.role),
        );
    return [
      ...machines,
      ...people
        .filter((person) => person.active)
        .map((person): DesiredMachine => {
          const machine: DesiredMachine = {
            name: `${config.prefix}-${nameOf(person.id)}`,
            for: [{ user: person.id }],
            ...(project ? { project } : {}),
            ...shapeOf(config),
            reason:
              config.reason?.(person) ??
              `${person.name ?? person.email ?? person.id}'s machine`,
          };
          const minutes = config.stopWhenQuietMinutes;
          return minutes !== undefined &&
            stopsWhenQuiet({ facts, machine, minutes })
            ? stopped(machine, minutes)
            : machine;
        }),
    ];
  };
}

function shapeOf(shape: MachineShape): MachineShape {
  return {
    ...(shape.labels ? { labels: shape.labels } : {}),
    ...(shape.options ? { options: shape.options } : {}),
    ...(shape.trusted !== undefined ? { trusted: shape.trusted } : {}),
    ...(shape.lostAfterMinutes !== undefined
      ? { lostAfterMinutes: shape.lostAfterMinutes }
      : {}),
  };
}

/** A machine that exists or is on its way: not lost, not being destroyed. */
function standing(machine: MachineFacts): boolean {
  return machine.state !== "lost" && machine.state !== "destroying";
}

/**
 * Machines that come and go with the work waiting for them: up to `max`,
 * named `<prefix>-1`, `<prefix>-2`, ... Each is kept while it starts, holds
 * work, waiting work must run on it, or it has been quiet for less than
 * `idleMinutes`; the most recently quiet are kept up to `keep` (warm
 * spares). The rest are dropped, and Work destroys them. Waiting work no
 * kept machine has room for gets new machines, each sized by `options` for
 * the work it is made for.
 */
export function onDemand(
  config: {
    prefix: string;
    max: number;
    /** Machines kept warm with nothing to do (default 0). */
    keep?: number;
    /** Minutes a machine stays once quiet (default 10). */
    idleMinutes?: number;
    /** Whose work these machines take; left out, anyone's. */
    for?: readonly MachinePrincipal[];
    /** The waiting work these machines are for, beyond labels and `for`. */
    serves?: (work: WaitingWork) => boolean;
    /** A new machine's options, from the work it is made for (none: a warm one). */
    sizeFor?: (
      work: WaitingWork | undefined,
    ) => Readonly<Record<string, unknown>>;
    reason?: string;
  } & MachineShape,
): MachinePolicy {
  const idleMinutes = config.idleMinutes ?? 10;
  const keep = config.keep ?? 0;
  return ({ facts, machines }) => {
    const entry = (
      name: string,
      options: Readonly<Record<string, unknown>>,
    ) => ({
      name,
      ...(config.for ? { for: config.for } : {}),
      ...shapeOf(config),
      options,
      reason: config.reason ?? "Made for waiting work",
    });
    const mine = facts.machines.filter(
      (machine) =>
        machine.managed &&
        machine.name.startsWith(`${config.prefix}-`) &&
        /^\d+$/.test(machine.name.slice(config.prefix.length + 1)) &&
        standing(machine),
    );
    const waiting = facts.work.filter(
      (work) => takes(config, work) && (config.serves?.(work) ?? true),
    );
    const kept: MachineFacts[] = [];
    const idle: MachineFacts[] = [];
    for (const machine of mine) {
      const busy =
        named(facts, machine.name) ||
        machine.state === "starting" ||
        machine.state === "resuming" ||
        machine.state === "unreachable" ||
        machine.state === "disabled" ||
        machine.holding.workspaces > 0 ||
        // Short of disk and quiet, it goes: a machine with room takes its place.
        (machine.quietSince !== null &&
          !machine.disk?.low &&
          minutesSince(facts.now, machine.quietSince) < idleMinutes);
      if (busy) kept.push(machine);
      else if (machine.state === "serving" && !machine.disk?.low)
        idle.push(machine);
    }
    // The most recently quiet stay as warm spares.
    idle.sort(
      (left, right) =>
        Date.parse(right.quietSince ?? "") - Date.parse(left.quietSince ?? ""),
    );
    for (const machine of idle) {
      if (kept.length >= keep) break;
      kept.push(machine);
    }
    // Work a kept machine has room for lands there on its next try; one
    // still starting takes one piece.
    let room = 0;
    for (const machine of kept) {
      if (machine.state !== "serving")
        room +=
          machine.state === "starting" || machine.state === "resuming" ? 1 : 0;
      else if (!machine.disk?.low)
        room += Math.max(
          0,
          (machine.capacity?.workspaces ?? 1) -
            (machine.usage?.workspaces ?? machine.holding.workspaces),
        );
    }
    const unmet = waiting.slice(room);
    const add = Math.max(
      0,
      Math.min(
        config.max - kept.length,
        Math.max(unmet.length, keep - kept.length),
      ),
    );
    const taken = new Set(mine.map((machine) => machine.name));
    const planned = kept.map((machine) => entry(machine.name, machine.options));
    for (let index = 1, made = 0; made < add; index += 1) {
      const name = `${config.prefix}-${index}`;
      if (taken.has(name)) continue;
      planned.push(
        entry(name, config.sizeFor?.(unmet[made]) ?? config.options ?? {}),
      );
      made += 1;
    }
    return [...machines, ...planned];
  };
}

/**
 * One machine for each chat key of a project: a pull request reviewer's
 * machine per pull request, named `<prefix>-<key>`. A key gets its machine
 * when its chat waits for one, and keeps it while `keep` says so (by
 * default, for as long as the machine exists). `stopWhenQuietMinutes`
 * stops a machine nothing on it has used for that long, keeping its disk;
 * `destroyStoppedAfterDays` drops one stopped that many days, and Work
 * destroys it. Neither touches a spare, or a machine waiting work wants.
 * Each machine names the project (ADR 0364).
 *
 * At `max`, a waiting chat whose key has no machine takes the place of the
 * machine that has been stopped longest: that one is dropped from the plan,
 * and Work destroys it, so stopped machines never keep new chats waiting.
 * One is given up per waiting chat, and only one that has been stopped for
 * 10 minutes, holds no live workspace and no waiting work wants. A stopped workspace on it goes
 * with it, as with `destroyStoppedAfterDays`: its chat continues from the
 * save made when it stopped. A running machine is never given up, and a
 * spare never takes a stopped machine's place.
 *
 * `spares` keeps that many machines ready with no key, named
 * `<prefix>-spare-<n>`, so a new chat does not wait for a machine to be
 * made, its image built and its caches filled. Each is planned as a spare
 * of the project: Work places the next new chat with a key there by itself
 * and hands it the machine as it does, so no second key lands on it. The
 * machine keeps its name and is that key's from then on, and the next plan
 * names a new spare. Pair it with {@link prepareSpares} as the hook's
 * `onConnected`, which prepares each machine for the Environment its chats
 * run in; `environment` here only says in each spare's reason whether it
 * is prepared yet.
 */
export function onePerChatKey(
  config: {
    prefix: string;
    project: string;
    /** The waiting chats that get one, beyond the project and labels. */
    serves?: (work: WaitingWork) => boolean;
    /** Whether a key that has a machine keeps it (a pull request still open). */
    keep?: (key: string) => boolean | Promise<boolean>;
    /**
     * At most this many machines, spares included (default 50). At the cap, a
     * new key takes the place of the longest stopped machine (stopped 10
     * minutes or more); with none, it waits.
     */
    max?: number;
    /** Stop a machine once nothing on it has been in use this long. */
    stopWhenQuietMinutes?: number;
    /** Drop (destroy) a machine that has been stopped this many days. */
    destroyStoppedAfterDays?: number;
    /** Machines kept ready with no key (default 0). */
    spares?: number;
    /** The Environment the project's chats run in, for a spare's reason. */
    environment?: string;
    sizeFor?: (
      work: WaitingWork | undefined,
    ) => Readonly<Record<string, unknown>>;
  } & MachineShape,
): MachinePolicy {
  const max = config.max ?? 50;
  const spares = Math.max(0, Math.floor(config.spares ?? 0));
  const mine = (machine: MachineFacts) =>
    machine.managed && machine.name.startsWith(`${config.prefix}-`);
  /** The key a machine is for: made for it, or a spare it took. */
  const keyOf = (machine: MachineFacts): string | undefined => {
    if (!mine(machine)) return undefined;
    const [principal] = machine.for ?? [];
    return principal &&
      "key" in principal &&
      principal.project === config.project &&
      machine.for?.length === 1
      ? principal.key
      : undefined;
  };
  const isSpare = (machine: MachineFacts) => {
    const [principal] = machine.for ?? [];
    return (
      mine(machine) &&
      machine.spare &&
      machine.for?.length === 1 &&
      principal !== undefined &&
      "project" in principal &&
      principal.project === config.project
    );
  };
  const warm = (machine: MachineFacts | undefined) =>
    machine?.preparations.some(
      (entry) =>
        entry.status === "prepared" &&
        entry.project === config.project &&
        (config.environment === undefined ||
          entry.environment === config.environment),
    ) ?? false;
  return async ({ facts, machines }) => {
    const planned = new Map<string, DesiredMachine>();
    const keys = new Set<string>();
    const keyed = (
      name: string,
      key: string,
      options: Readonly<Record<string, unknown>>,
    ): DesiredMachine => ({
      name,
      for: [{ project: config.project, key }],
      project: config.project,
      ...shapeOf(config),
      options,
      reason: `For ${key}`,
    });
    /**
     * Stopped machines a waiting chat may take the place of at `max`: each
     * stopped for a while, none holding a live workspace or wanted now.
     * Longest stopped first.
     */
    const displaceable: MachineFacts[] = [];
    const spare = (
      name: string,
      options: Readonly<Record<string, unknown>>,
      fact?: MachineFacts,
    ): DesiredMachine => ({
      name,
      for: [{ project: config.project }],
      spare: true,
      project: config.project,
      ...shapeOf(config),
      options,
      reason: warm(fact)
        ? "A prepared spare: the next new chat takes it"
        : "A spare being prepared: the next new chat takes it",
    });
    const days = config.destroyStoppedAfterDays;
    const minutes = config.stopWhenQuietMinutes;
    for (const machine of facts.machines) {
      const key = keyOf(machine);
      if (key === undefined || !standing(machine)) continue;
      const entry = keyed(machine.name, key, machine.options);
      const wantedNow = wanted(facts, entry);
      if (
        !wantedNow &&
        machine.holding.workspaces === 0 &&
        config.keep &&
        !(await config.keep(key))
      )
        continue;
      if (
        !wantedNow &&
        days !== undefined &&
        machine.state === "stopped" &&
        minutesSince(facts.now, machine.since) >= days * 24 * 60
      )
        continue;
      planned.set(
        machine.name,
        minutes !== undefined &&
          stopsWhenQuiet({ facts, machine: entry, minutes })
          ? stopped(entry, minutes)
          : entry,
      );
      keys.add(key);
      if (
        !wantedNow &&
        machine.state === "stopped" &&
        minutesSince(facts.now, machine.since) >=
          GIVE_UP_STOPPED_AFTER_MINUTES &&
        machine.holding.workspaces === 0
      )
        displaceable.push(machine);
    }
    displaceable.sort(
      (left, right) =>
        Date.parse(left.since) - Date.parse(right.since) ||
        left.name.localeCompare(right.name),
    );
    // The spares there are, prepared ones first; more than `spares` go.
    const ready = facts.machines
      .filter((machine) => isSpare(machine) && standing(machine))
      .sort(
        (left, right) =>
          Number(warm(right)) - Number(warm(left)) ||
          left.name.localeCompare(right.name),
      )
      .slice(0, spares);
    for (const machine of ready)
      planned.set(machine.name, spare(machine.name, machine.options, machine));
    // A waiting chat lands on a spare by itself on its next try; one more
    // than the spares can take gets a machine of its own.
    let free = ready.length;
    const names = new Set(facts.machines.map((machine) => machine.name));
    for (const work of facts.work) {
      if (
        work.project !== config.project ||
        work.user !== null ||
        work.key === null ||
        keys.has(work.key)
      )
        continue;
      const name = `${config.prefix}-${keyName(work.key)}`;
      const candidate = keyed(
        name,
        work.key,
        config.sizeFor?.(work) ?? config.options ?? {},
      );
      if (!takes(candidate, work) || !(config.serves?.(work) ?? true)) continue;
      if (free > 0) {
        free -= 1;
        keys.add(work.key);
        continue;
      }
      if (planned.size >= max) {
        // At the cap: the longest stopped machine gives up its place.
        const given = displaceable.shift();
        if (given === undefined) continue;
        planned.delete(given.name);
      }
      planned.set(name, candidate);
      keys.add(work.key);
    }
    // Spares about to be taken are replaced now rather than a pass later,
    // in free room only: a spare never takes a stopped machine's place.
    const taken = ready.length - free;
    for (
      let slot = 1, missing = spares + taken - ready.length;
      missing > 0 && planned.size < max;
      slot += 1
    ) {
      const name = `${config.prefix}-spare-${slot}`;
      if (names.has(name) || planned.has(name)) continue;
      planned.set(
        name,
        spare(name, config.sizeFor?.(undefined) ?? config.options ?? {}),
      );
      missing -= 1;
    }
    return [...machines, ...planned.values()];
  };
}

/** A key's part of a machine name, never one a spare slot uses. */
function keyName(key: string): string {
  const name = nameOf(key);
  return /^spare-\d+$/.test(name) ? nameOf(`key ${key}`) : name;
}

/**
 * A machines hook's `onConnected` that prepares the machines one policy
 * plans for an Environment as each connects: the Environment's image is
 * built or pulled there and its caches filled, before any chat needs them.
 * With `onePerChatKey({ spares })` this is what makes a spare a warm one.
 * Work calls `onConnected` again until it resolves, and preparing again
 * joins the preparation under way.
 */
export function prepareSpares(config: {
  prefix: string;
  project: string;
  environment: string;
}): (args: MachineConnected) => Promise<void> {
  return async ({ machine, prepare }) => {
    if (!machine.managed || !machine.name.startsWith(`${config.prefix}-`))
      return;
    const serves = (machine.for ?? []).some(
      (principal) =>
        "project" in principal && principal.project === config.project,
    );
    if (!serves) return;
    await prepare({
      project: config.project,
      environment: config.environment,
    });
  };
}

/** Run several `onConnected` handlers in order, as one. */
export function eachConnected(
  ...handlers: ReadonlyArray<(args: MachineConnected) => Promise<void> | void>
): NonNullable<MachinesHook["onConnected"]> {
  return async (args) => {
    for (const handler of handlers) await handler(args);
  };
}

/** The fact for a planned machine, when Work knows it. */
function factOf(
  facts: MachinePlanFacts,
  machine: DesiredMachine,
): MachineFacts | undefined {
  return facts.machines.find((entry) => entry.name === machine.name);
}

/** Only the machines `only` picks (by default, all of them). */
type Only = { only?: (machine: DesiredMachine) => boolean };

/**
 * Replace a machine that was created and has not connected for `minutes`
 * (it could not reach the server, or its sandboxes do not start): dropped
 * from the plan, Work destroys it, and the next plan names it again, so it
 * is made anew. A machine that was lost needs nothing here: Work replaces
 * one the plan still names by itself.
 *
 * `attempts` bounds how often (default 1): a machine that replaced
 * `attempts` machines of its name which never connected either is kept,
 * since one made the same way would fail the same way. Work counts them
 * (`replacedUnconnected`), and the kept machine's notice says what to
 * check. Once the cause is fixed, revoke the machine and it is made again;
 * the count starts over when a machine of that name connects.
 */
export function replaceNeverEnrolled(
  config: { minutes: number; attempts?: number } & Only,
): MachinePolicy {
  const attempts = config.attempts ?? 1;
  return ({ facts, machines }) =>
    machines.filter((machine) => {
      const fact = factOf(facts, machine);
      if (!fact?.managed || fact.state !== "starting" || fact.ref === null)
        return true;
      if (config.only && !config.only(machine)) return true;
      if (fact.replacedUnconnected >= attempts) return true;
      return minutesSince(facts.now, fact.since) < config.minutes;
    });
}
