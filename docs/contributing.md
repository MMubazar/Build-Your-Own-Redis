# Contributing

## Setup

```bash
node -v          # must be 22+
pnpm install
pnpm test        # should be green before you change anything
```

If Node is older than 22:

```bash
nvm install 22 && nvm use 22
npm i -g pnpm
```

## Everyday commands

```bash
pnpm redis                 # start the server on 127.0.0.1:6379
pnpm dev                   # same, with --watch
pnpm test                  # full suite
pnpm test:watch            # watch mode while working
pnpm exec vitest run tests/unit/server     # one directory
pnpm check                 # lint + format check + tests (what CI runs)
```

## Before opening a change

```bash
pnpm check
```

Plus, for anything touching the wire protocol:

```bash
pnpm reference:start      # disposable Redis on 6390, persistence disabled
pnpm verify:reference
pnpm reference:stop
```

> **Never write to a Redis you did not start.** Capture fixtures only against the disposable
> instance `pnpm reference:start` creates. During Phase 2 a fixture-capture script was
> pointed at the Redis already running on the default port and a `FLUSHDB` destroyed its
> contents. `reference:start` exists so that choice is not left to whoever is at the keyboard.

## Conventions

**Module size.** One responsibility per file. If a file needs a section comment to explain
its second half, it wants to be two files.

**No `process.env` outside `bootstrap.js`.** Configuration is loaded once and threaded
through constructors. This is what lets the test suite build many differently-configured
servers in a single process.

**No global mutable state.** Clock, logger and config are injected. A module that reaches
for `Date.now()` cannot be tested deterministically, and TTL correctness depends on
exactly that.

**Buffers on the protocol path.** RESP length prefixes count bytes. Decode as late as
possible, and never with UTF-8 for values.

**Errors are typed.** Throw a class from `@myredis/shared/errors`; never hand-build a
`-ERR …` string. If a new error is needed, add the class _and_ verify its wire text against
a real Redis before asserting it.

**Document complexity.** Every command and data-structure operation states its time
complexity in its doc comment. This is a database.

**Comment the _why_.** The code already says what it does. Comments earn their place by
explaining a non-obvious constraint — a protocol quirk, an ordering requirement, a failure
mode.

## Testing rules

- **Assert on wire bytes, not through a client library.** A tolerant parser hides framing
  bugs; that is precisely what these tests exist to catch.
- **Bind port 0 in tests.** Ephemeral ports keep the suite parallel-safe and stop it
  colliding with a Redis on 6379.
- **Never inherit the ambient environment.** `buildTestConfig` passes `env: {}` and
  `dotEnvPath: false` so a developer's exported `REDIS_PORT` cannot change test behaviour.
- **Use `ManualClock` for anything time-dependent.** Not `setTimeout` races.
- **Fake the socket to test backpressure.** Loopback will not reliably make `write()`
  return `false`.
- **A new error string needs a differential check.** Add it to
  `scripts/verify-against-reference.mjs` if a reference command can produce it. Every wire
  string in the codebase was captured from a real server, not written from memory — five
  defects have come from that discipline so far.
- **Protocol changes need a fragmentation test.** Drive the parser one byte at a time. A
  parser that only works when a whole command arrives in one chunk is not a parser.

## Adding a command

1. Add the definition to the right module in `packages/commands/src/commands/`. It must
   declare `name`, `syntax`, `arity`, `flags` (including exactly one of `write`/`readonly`),
   `summary` and `complexity` — `defineCommand` rejects it at boot otherwise.
2. Declare `firstKey`/`lastKey`/`keyStep` if it takes keys. `WATCH` (Phase 8) reads these.
3. Return either a pre-encoded `Buffer` from `SHARED` (for a constant reply) or a `Reply`
   value tree. Never touch a socket or a `Map`.
4. **Check the arity, flags and error strings against a real server** before writing the
   test:
   ```bash
   pnpm reference:start
   redis-cli -p 6390 command info yourcommand
   ```
5. Add cases to `tests/unit/commands/commands.test.js`, asserting the exact wire bytes.
6. Add cases to `scripts/verify-against-reference.mjs` — but only for behaviour MyRedis
   actually claims. A case for an unimplemented option is not a failing test, it is a wrong
   test.
7. Run `pnpm docs:commands` to regenerate the reference. `pnpm check` fails if you forget.

## Adding a background cycle

Follow the shape Phase 5 established, for the reasons in
[`architecture.md`](architecture.md) §15:

1. Put the **logic** in `@myredis/core` with an injected clock and a
   `runCycle({ budgetMs, batchSize })` method that does one pass and returns what it
   did. No timers.
2. Put the **timer** in `apps/redis-server`, in its own small scheduler class.
   `unref()` it, guard against re-entrancy, and never let it throw.
3. Bound the work twice: per-collection batch _and_ a wall-clock budget.
4. Derive the budget from `REDIS_HZ` rather than adding a second knob.
5. Start it after the lifecycle reaches ready; stop it in the
   `STOP_ACCEPTING` shutdown hook, before sockets close.
6. Test the logic with `ManualClock` and the timer behaviour with an integration test
   that raises `server.hz` so it finishes in milliseconds.

## Adding a configuration setting

1. Add one entry to `CONFIG_SCHEMA` in `packages/config/src/schema.js`, with a real
   description, a type, constraints and `secret: true` if it holds a credential.
2. Add it to `.env.example` under the right section.
3. If it interacts with another setting, add a rule to `crossValidate`.
4. Add a test in `tests/unit/config/config.test.js` — at minimum the coercion and one
   rejection case.
5. Add the row to the README table if it is consumed in the current phase.

## Phase discipline

Work proceeds one phase at a time (see [`roadmap.md`](roadmap.md)). A phase is finished
when:

1. its architecture is explained,
2. code is written,
3. tests pass,
4. functionality is verified by actually running it,
5. documentation is updated.

Do not implement a later phase's features early, and do not claim compatibility for
anything not implemented. If something is a temporary stand-in, say so in its doc comment
and name the phase that replaces it — as `InlineCommandHandler` does.
