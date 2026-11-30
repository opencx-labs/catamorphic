# 0358 — Chats that share a workspace start together, a setup's wait is recorded in parts, and a secret can be its setup's alone

- **Status:** Proposed
- **Date:** 2026-11-29
- **Amends:** 0206, 0229, 0257, 0322, 0324, 0354, 0355

## Context

A pull request reviewer starts 18 to 24 subsessions at once in its own
workspace (ADR 0322). Each waited up to three minutes in `workspace.wait`:
every turn start took the workspace's one claim and, under it, asked the
sandbox call by call whether anything was left to do (about nineteen calls
through the worker), one chat at a time. On a kept sandbox (ADR 0355) with
nothing to install a setup still took 129 seconds, and the attempt's one
phase, `setup.workflow`, could not say where. And an install's registry
token had to be one of the Environment's own secrets, so the agent that then
reads untrusted code held it too.

## Decision

**A workspace records what it was prepared with.**
`execution_allocations.workspace_prepared` holds the sandbox, the base, the
Environment's setup command and the owner's own (by fingerprint), and what
was delivered: each secret and personal file by name and fingerprint, or that
they are withheld. A turn works out the same from what the control plane
knows, never from the sandbox. Equal: it joins the workspace as it stands,
with no claim, and delivers only what is its own, its attempt's model grant
(the workspace's grants are renewed beside it). Different, or nothing
recorded: it takes the claim, clears the record, prepares as before and
records again, only once its setup settled and never from a claim that could
be lost: clearing leaves the turn's own mark in the record's place, and it
records only where that mark still stands, so a holder whose claim lapsed
after its last check writes nothing over another turn's change. A failed or
deferred setup leaves no record, so the next start asks
again under the claim, as before. Two orders keep this sound: a turn is active
before it reads the record, and a turn that changes the workspace clears the
record before it reads who works there. So a turn its owner did not write
either finds the owner's secrets recorded and takes them out under the claim,
or is seen by the turn that would deliver them. A join marks its attempt
(`agent_turn_attempts.workspace_joined_at`) in one transaction with the
comparison, under a share lock on the Allocation: a joined turn counts as
working there while it still prepares, so no setup that takes the sandbox's
grants out starts beside it. `workspace.wait` is recorded only behind a real
change.

**The wait for a setup's runs is two phases.** `setup.dispatch`: from the
event being recorded until every listener's run had started. `setup.workflow`:
the time those runs then took. `exec` answers `waitedMs` (the call to the
command's start: the workspace or a new sandbox, the program's copy, the
network) beside `durationMs`, in the run's step records and the chat's log.

**Work somebody is blocked on is moved at once.** Two hint topics join ADR
0229's: `waited` ends even a quick wait of the dispatcher and the workers
(a waited event recorded, its run queued, a parked command free to go on), one
poll per hint; `runs` wakes the emitter's own wait when a job of a run was
processed or a run asked it for something. Every poll stays, for what another
replica did. A command waiting for its setup's new sandbox is made claimable
when that sandbox is ready.

**A secret named in `setup.secrets` and not in the Environment's `secrets`
is the setup's alone.** It reaches the setup command and the commands of the
event's runs `in: "setup"`, never a turn's sandbox, the agent, a subsession or
a command `in: "session"`. No new key: the list that existed says it, once it
may name any declared project secret. The rule that decides what a name
resolves to, the masking and the audit are the Environment's own (ADR 0206).
`setup.secrets` still needs `setup.network`: only that setup runs in a sandbox
holding its base alone, where nothing an agent left running could read the
setup's process. In a member's chat it is given only to the setup of a turn
the owner wrote, on a placement that isolates them, as before; the agent is
now told when a setup ran without it.

**What a setup leaves behind does not stay.** A setup's commands write to a
raw file; when they end, however they end, Work appends it to `setup.log`
through the mask of every secret the chat could hold and removes it, so the
log an agent reads holds no secret as the setup printed it. Every process a
setup's command starts carries a mark in its environment (`WORK_SETUP_RUN`):
when the command ends its process group is ended, on every backend, and what
still carries the mark elsewhere is ended too, before the chat's credentials
arrive. After a setup that ran with secrets, failing to do either fails the
preparation. **The limit:** code the setup runs from the checkout, such as a
package's install scripts, runs with the secret and can write it anywhere
the setup can, or keep it in a process that dropped its environment. The
manifest and the command are the project's; the checkout is the chat's base.
On a base the project does not control, a pull request's head, a setup with
secrets must not run the base's scripts (`--ignore-scripts`). Work cannot
make that guarantee for it.

Considered: the claim taken shared by readers (`replica_claims` is one holder
per name; counted readers with leases would be a second lock, and each reader
would still make its calls into the sandbox); a setup-only secret without a
setup network (a used sandbox may hold the agent's processes); the shared
value for a turn the owner did not write (a second rule for one case);
readmitting a parked run when its capacity is released instead of at the
worker's five second pass (ADR 0289's machinery, left as it is and measured).

## Consequences

Twelve subsessions started at once, on a machine whose sandbox calls take 150
ms: 19.0 s with eleven waiting before, 2.3 s with none after; a start makes 7
calls instead of about 19. The kept-sandbox wait in the reviewer's end to end
test: 2.0 s before (0.9 s for the dispatcher's quick wait, 0.5 s for the
worker's, up to 0.25 s for the emitter's poll), 0.6 s after. A turn that finds
its workspace prepared no longer narrows its sandbox's network (ADR 0257 did,
every turn, closing its sharers' connections). What is changed inside a
sandbox by hand (its `setup.done`, its secrets file) is not seen until
something Work knows changes. While a setup is failed or deferred, starts
take the claim one at a time, as before. Work does not look at what a setup
writes: a file it leaves with a secret in it stays for the agent to read
unless the setup removes it. `setup.log` keeps the last 256 KiB of each
run's output. A background process on a local-process machine no longer
outlives the process that started it, as on the other backends. Breaking: `setup.workflow` no longer includes
the wait for the runs to start; `setup.secrets` names are checked as secret
names, and a name outside the Environment's `secrets` is valid.
