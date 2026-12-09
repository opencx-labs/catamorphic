## Breaking changes

### A host's `AttemptHost` wrapper forwards `replaceThread`

What changes: `AttemptHost` (from `@catamorphic/agent-protocol/runner`) has a
new required member, `replaceThread()`. A harness that finds the session it
resumes gone calls it to go on in a new session in the same attempt
(ADR 0379). A host that wraps `AttemptHost` for its harnesses no longer
typechecks without it.

What to do: forward it in the wrapper, as
`replaceThread: () => host.replaceThread()`.

### The runner protocol is version 5

What changes: agent runners speak protocol 5. A runner from an earlier
release refuses an attempt from this server, saying to update the agent
runner.

What to do: nothing for sandboxes and workers, which get their runner from the
server. A host that ships its own runner build updates it with the server.
