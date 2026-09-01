# Architecture

This document describes how MyRedis is put together and, more importantly, _why_ each
boundary sits where it does. It is updated at the end of every phase. Sections marked
**(planned)** describe a design commitment, not existing code.

---

## 1. Layers

MyRedis is four concentric layers. Each layer knows only about the layer beneath it.

```
┌──────────────────────────────────────────────────────────────┐
│  L4  PRESENTATION      dashboard (Next.js)  ·  redis-cli     │
├──────────────────────────────────────────────────────────────┤
│  L3  EXPOSURE          TCP listener (RESP)  ·  Mgmt API      │
├──────────────────────────────────────────────────────────────┤
│  L2  ENGINE            protocol · commands · database · TTL  │
│                        txn · pubsub · persistence · metrics  │
├──────────────────────────────────────────────────────────────┤
│  L1  PLATFORM          config · logging · errors · util      │
└──────────────────────────────────────────────────────────────┘
```

Phase 1 delivered **L1 in full** and the **socket half of L3**. Phase 2 added the protocol
layer of L2, dropped into the seam Phase 1 had already defined. Phase 3 added the storage
engine and the command layer behind it. L2 is now real; the remaining phases fill it out.

## 2. Packages and the dependency rule

| Package             | Contains                                                  | Depends on                   |
| ------------------- | --------------------------------------------------------- | ---------------------------- |
| `packages/shared`   | typed errors, structured logger, utilities                | _nothing_                    |
| `packages/config`   | schema-driven configuration                               | `shared`                     |
| `packages/protocol` | RESP parser, encoder, reply model                         | `shared`                     |
| `packages/core`     | storage engine: keyspace, databases, values, key metadata | `shared`                     |
| `packages/commands` | command registry and command implementations              | `shared`, `protocol`, `core` |
| `apps/redis-server` | TCP server, connection + process lifecycle                | `shared`, `config`           |

Dependencies flow one way:
`shared ← config`/`protocol`/`data-structures` ← `core` ← `commands` ← `apps`.
`shared` imports nothing from the workspace, so the graph cannot develop a cycle no matter
how large the engine grows.

pnpm's strict `node_modules` (`hoist=false`) enforces this mechanically: a package can only
import what it declared in its own `package.json`. Without that, an accidental import of
`@myredis/config` from inside `shared` would work locally and break only in a different
install layout.

New packages are created by the phase that needs them: `protocol` in Phase 2, `core` and
`commands` in Phase 3, `data-structures` in Phase 4.
Scaffolding empty `core/`, `commands/`, `data-structures/` packages now would add directory
noise and imply capabilities that do not exist.

## 3. Request data flow

What runs today, end to end:

```
TCP SYN
  │
  ▼
TcpListener('connection')          net.Server wrapper: bind/unbind/forward only
  │
  ▼
ConnectionManager.#onConnection    policy: maxclients, socket options, timeouts
  │
  ▼
ClientConnection                   id, addr, db index, auth, stats, the write path
  │
  ▼
socket.on('data') → handler.onData(chunk)      ◀── THE PROTOCOL SEAM
  │
  ▼
RespRequestParser.push / next()    five-state machine over a growable ByteBuffer
  │                                returns null when more bytes are needed
  ▼
RespCommand                        name + Buffer[] arguments, binary safe
  │
  ▼
CommandExecutor.execute()          QUIT → lookup → arity → policy hooks → run
  │                                → encode → statistics
  ▼
CommandRegistry.lookup()           one Map.get; the command carries its own arity,
  │                                flags, key positions, syntax and complexity
  ▼
command.execute(ctx, command)      returns a pre-encoded Buffer or a Reply tree
  │
  ▼
Database                           lazy expiry, type checks, change notification
  │
  ▼
StorageEngine                      Map<latin1 key, RedisValue> + sparse expiry Map
  │
  ▼
client.write(Buffer)               the single write path; backpressure lives here
  │  └─ write() === false → socket.pause(), await 'drain', socket.resume()
  ▼
TCP
```

Shutdown flow (§30 steps 1/2/6/7/9 are live; 3/4/5/8 register hooks in later phases):

```
SIGTERM ──▶ ShutdownManager ──▶ lifecycle: ready→draining
   ├─ 10. listener.stopAccepting()      no new connections
   ├─ 20. broadcast shutdown notice
   ├─ 60. connectionManager.closeAll()  FIN, then destroy on deadline
   ├─ 70. close the listening handle
   └─ 90. flush logs, exit(0)
```

## 4. The protocol seam

The most important structural decision in Phase 1, and Phase 2 is the proof it was worth
making.

`ConnectionManager` receives a `handlerFactory` and calls it once per connection:

```js
handlerFactory({ client, logger }) -> { onData(chunk), onClose?() }
```

Phase 1 injected a tiny inline-only handler. Phase 2 replaced it with `RespConnectionHandler`
and the full RESP pipeline. **No file under `src/net/` changed.** Tests inject fakes to
exercise framing, error containment and cleanup without involving any command logic at all.

The networking layer never learns what a command is. Its contract is narrow and checkable:
bytes arrive in order, a thrown error is either answered or closes the socket, and resources
are released exactly once.

### Error contract at the seam

The handler may throw. `ConnectionManager` classifies:

| Thrown value                                             | Response                                      | Connection |
| -------------------------------------------------------- | --------------------------------------------- | ---------- |
| operational `MyRedisError` (`WRONGTYPE`, bad arity…)     | error reply                                   | **kept**   |
| `fatalToConnection` (protocol desync, oversized request) | error reply                                   | closed     |
| non-operational `MyRedisError` (invariant violation)     | generic error reply                           | closed     |
| any other `Error`                                        | `-ERR unhandled error while processing input` | closed     |

A protocol desync must close: once framing is lost the parser cannot know where the next
command begins, so continuing would answer garbage. An operational error must _not_ close,
and must not discard the rest of the read buffer — a client may have pipelined
`WRONGCMD\r\nPING\r\n` in one packet and is waiting for both replies. Phase 1 shipped that
bug and the integration suite now guards against its return.

## 5. Buffers, not strings

RESP length prefixes count **bytes**. `$5\r\nhéllo\r\n` is wrong: `héllo` is 6 bytes.

MyRedis therefore keeps inbound data as `Buffer` from socket to argument list and decodes
only at the last possible moment (command _names_ are decoded as `latin1`, which is a pure
byte-to-code-point mapping and cannot throw). Decoding values to UTF-16 early would
silently replace invalid sequences with `U+FFFD` and corrupt binary-safe values — the
classic failure in hand-rolled Redis protocol layers.

## 6. Lifecycle as a state machine

```
created ──▶ starting ──▶ recovering ──▶ ready ──▶ draining ──▶ stopping ──▶ stopped
              │              │            │           │            │
              └──────────────┴────────────┴───────────┴────────────┴──▶ failed
```

Illegal transitions throw an `InternalError` rather than being ignored.

The reason this is a machine and not an `isReady` boolean: §23 requires that the server not
serve commands until RDB/AOF recovery completes. As a state, `recovering` simply has no
transition that serves traffic, so the requirement is a checked invariant. As a boolean, it
is a line of code someone forgets to flip in Phase 20.

Uptime is measured from the transition into `ready`, using **monotonic** time. Wall-clock
time can move backwards when NTP corrects the clock, which would make uptime and latency
metrics lie.

## 7. Shutdown ordering

Shutdown order is the difference between a clean restart and data loss. `ShutdownManager`
runs hooks in ascending `order`, awaiting each:

| Order | Hook                                               | Phase |
| ----- | -------------------------------------------------- | ----- |
| 10    | stop accepting new connections                     | 1     |
| 20    | notify connected clients                           | 1     |
| 30    | finish in-flight commands, unblock `BLPOP` waiters | 10    |
| 40    | flush and fsync the AOF                            | 13    |
| 50    | write a final RDB snapshot                         | 12    |
| 60    | close client sockets                               | 1     |
| 70    | close the listening handle and open files          | 1     |
| 80    | close management API / WebSocket servers           | 18–19 |
| 90    | flush logs                                         | 1     |

Three properties matter:

- **Awaited in order.** A snapshot must not race the socket close.
- **Bounded by a timer.** A process that hangs in shutdown turns a rolling restart into an
  outage; the deadline forces an exit.
- **One failing hook does not strand the rest.** The AOF still needs flushing even if
  notifying clients threw. Failures are counted and reflected in the exit code.

A second `SIGINT`/`SIGTERM` exits immediately with code 130 — an operator jabbing Ctrl-C
twice wants the process gone, not a longer grace period.

Verified end to end: `SIGTERM` on a real process ran hooks 10 → 20 → 60 → 70 → 90, the
connected client received `-ERR server is shutting down`, and the process exited 0 in 14ms.

## 8. Backpressure

All writes go through `ClientConnection#write`, so the "socket buffer is full" case has one
implementation.

When `socket.write()` returns `false`, `ConnectionManager` pauses **reading** and resumes on
`drain`. Pausing reads propagates the slowdown to the peer's TCP window rather than letting
an unbounded reply queue accumulate in server memory. A client that keeps its buffer above
`REDIS_CLIENT_OUTPUT_BUFFER` is disconnected: one slow consumer must not be able to exhaust
the server.

Handling this from the start is a deliberate cost. Retrofitting backpressure across twenty
phases of write sites is not a refactor, it is a rewrite.

## 9. Configuration

One declarative table, [`packages/config/src/schema.js`](../packages/config/src/schema.js),
is the single source of truth. Each entry carries an env var name, a type, a default, range
or enum constraints, a `secret` flag and a description.

That buys four things at once:

1. `.env.example` and the docs derive from it, so they cannot drift.
2. Validation is uniform — no setting is missing a range check because someone forgot.
3. `secret: true` fields are masked by construction in `describe()`, the boot banner and
   the logger.
4. The Settings page and `CONFIG GET` enumerate the table instead of hard-coding a list.

Loading is **fail-fast and aggregating**: every problem is reported at once, and the process
refuses to start. A database that boots with `maxmemory` silently coerced to `NaN` will
misbehave hours later, far from the cause. Cross-field rules that cannot live in a
per-field schema (production requires a password off loopback; the API port must differ
from the Redis port) run after coercion.

The result is deep-frozen. No component can mutate shared configuration.

`loadConfig` is called **once**, in `bootstrap.js`, and the frozen object is threaded
through constructors. No module reads `process.env` directly, which is what lets the test
suite build many differently-configured servers in one process.

## 10. Errors

`MyRedisError` is the root. Every error knows its own RESP wire format, so command code
throws `new WrongTypeError()` and never hand-builds `-WRONGTYPE …`. Redis-compatible
wording lives in one place instead of scattered across a hundred command modules.

Two axes classify an error:

- **`code`** — the RESP code word (`ERR`, `WRONGTYPE`, `NOAUTH`, `WRONGPASS`, `OOM`,
  `EXECABORT`, `LOADING`). Part of the protocol contract; clients branch on it.
- **`operational`** — expected failure vs. defect. Operational errors are answered to the
  client and logged at `debug` without a stack. Non-operational errors are logged at `error`
  with a full stack, because they mean MyRedis has a bug.

Exact wire strings are catalogued in [`protocol.md`](protocol.md), each verified against a
live reference server.

## 11. Logging

Zero-dependency structured logger. Records carry `time`, `level`, `component`, `msg` plus
metadata. `json` for machines, `pretty` for humans, selected automatically by `NODE_ENV`.

Three constraints shaped it:

- **Level check before allocation.** `logger.debug()` on a server running at `info` costs
  one integer comparison. This matters because call sites will end up inside per-command
  execution.
- **Injectable sink and clock.** Tests capture output and freeze time without touching
  stdout or `Date.now`.
- **Never throws.** A formatting failure degrades to a diagnostic line, and a broken sink
  (EPIPE on a piped stdout) is swallowed. Logging must not be the thing that takes down a
  database.

Keys matching `pass|secret|token|credential|api[-_]?key|cookie|authorization` are replaced
with `[REDACTED]` at any depth, cycle-safe and depth-capped.

## 12. Time

Time is injected, never read from the global clock at call sites. `SystemClock` in
production, `ManualClock` in tests.

This is not test cosmetics. TTL correctness and latency metrics both depend on time, and
both are impossible to test deterministically against `Date.now()`. `ManualClock` also
models the case that actually bites in production: `jumpWallClock()` moves wall time
without advancing monotonic time, proving that uptime does not lurch when NTP steps the
clock.

## 13. The storage layering

Three objects, and the split between the middle two is the one worth defending.

```
Keyspace        the N logical databases; SELECT range, FLUSHALL, INFO keyspace
Database        Redis semantics: lazy expiry, type enforcement, change events
StorageEngine   the raw dictionary and the sparse expiry dictionary
```

`StorageEngine` stores an expiry timestamp but **never acts on it**. `get('k')` happily
returns a logically expired value. That is not an oversight: "does this key exist?" has two
legitimate answers, and both are needed.

- `DBSIZE` wants the _storage_ answer. Redis' `dbsizeCommand` is a plain
  `dictSize(db->dict)`, so a key that has expired but has not been collected is still
  counted. `DBSIZE` reporting 1 while `GET` answers nil is correct behaviour.
- `GET` wants the _semantic_ answer, which means consulting the expiry map and deleting
  the key on the way past.

Conflating them produces an engine that disagrees with itself. Keeping the mechanical layer
free of time also makes it testable without a clock.

**Expiry lives in a separate sparse map**, mirroring Redis' `db->expires`, not as a field on
every value. Most keys never get a TTL, so a per-key field charges the majority for the
minority — and Phase 5's active cycle needs to sample _only_ keys that can expire, which a
separate map gives for free.

**Keys are `latin1` strings.** A `Buffer` cannot be a `Map` key (lookup compares by
reference), so bytes have to become a primitive, and the conversion must be lossless both
ways because Redis keys are binary safe — `\x00\xff\xfe` is a legal key, and so is the
empty string. `latin1` is a bijection between bytes and U+0000–U+00FF. `utf8` would collapse
every invalid sequence onto `U+FFFD`, making `\xff` and `\xfe` the same key. The cost,
stated plainly: a JavaScript string holds two bytes per code point, so a key occupies about
twice its wire size, plus one decode per lookup.

**`KeyMetadata` is computed, not stored.** The obvious reading of the spec is a second object
per key. That would cost an allocation and roughly a hundred bytes per key to serve `TYPE`,
`OBJECT`, `MEMORY USAGE` and the dashboard's key inspector — all occasional, human-driven
reads. Every field is already derivable from the value and the expiry map, so `describeKey()`
assembles it on demand.

## 14. The command layer

§27 asks for a registry rather than an `if/else` chain. The reasons it matters compound:
lookup becomes one `Map.get` instead of O(n); the table can be _enumerated_, which is what
makes `COMMAND`, the generated reference and the command explorer possible; and there is
somewhere to hang arity, flags and key positions.

Each command declares:

| Field                             | Purpose                                                                          |
| --------------------------------- | -------------------------------------------------------------------------------- |
| `arity`                           | positive = exact, negative = minimum, as Redis does                              |
| `flags`                           | `write`/`readonly`, `denyoom`, `fast`, `loading`, `stale`, `no-auth`, `no-multi` |
| `firstKey`/`lastKey`/`keyStep`    | which arguments are keys — `WATCH` and the key browser read these                |
| `syntax`, `summary`, `complexity` | **required** by `defineCommand`                                                  |
| `categories`                      | ACL groups, for the explorer page                                                |

Requiring `complexity` is deliberate. §55 asks that every command document its cost; making
it a structural requirement means it cannot be skipped, and `defineCommand` validates at
module load, so a malformed definition fails at boot rather than the first time someone calls
that command.

**Cross-cutting policy lives in the executor, driven by flags.** Authentication (Phase 11),
loading state (Phase 14) and the memory ceiling (Phase 15) are checks that must run for
_every_ command. They sit in one place with named insertion points, so no command
implementation contains a check that every other command would also need. The auth hook is
present and deliberately inactive: enabling it before `AUTH` exists would make a
password-protected server unusable rather than protected.

**Commands return bytes or a value tree.** A constant reply returns a pre-encoded `SHARED`
buffer and costs nothing; anything structured returns a `Reply` tree and the executor
encodes it. No command touches a socket, a `Map`, or a CRLF.

**`QUIT` is not in the registry**, matching `COMMAND INFO` on the reference server — it is
intercepted before lookup, which is why `QUIT extra` is accepted rather than raising an arity
error. It also cannot close the connection itself: `close()` blocks further writes, so doing
so would discard its own `+OK`. It raises `client.closeAfterReply` and the connection layer
closes after the write, exactly as Redis' `CLIENT_CLOSE_AFTER_REPLY` flag does.

### Transactions, and the seam they needed

`MULTI`/`EXEC` sit awkwardly across the layering, and the resolution is worth recording.
`EXEC` has to **run commands**, which needs the executor; `WATCH` has to know about
**clients**, which `packages/commands` must not. So the five commands are almost empty
shells in the registry — where they belong, because they are real commands with flags and
key specs — and all the state lives in `TransactionManager` in the server app, reached
through `ctx.transactions`. That is the same dependency inversion Phase 1 used for
`handlerFactory`.

Two consequences shaped code elsewhere:

- **`execute` split into two.** `CommandExecutor#run` is the part after lookup, arity and
  policy; `EXEC` needs exactly that and not the steps above it, since re-entering
  `execute` would simply queue its commands a second time. The queueing decision sits
  where Redis puts it in `processCommand`, and the position is observable: a command with
  a bad name or argument count is rejected the moment it is sent, and poisons the
  transaction on the way out.
- **`commitCollection` gained a `changed` argument.** `WATCH` is the first feature that
  can tell whether a write _announced itself_, and it found MyRedis announcing changes
  that had not happened — `SADD` of an existing member, `SREM` of an absent one — while
  staying silent on `EXPIRE` and `PERSIST`, which the reference does announce. Neither
  was visible in any reply. See [`transactions.md`](transactions.md) §4.

## 15. Background cycles

Phase 5 introduced the first thing in MyRedis that runs without a client asking, and
the shape it took is the shape every later cycle will take — AOF fsync (Phase 13),
eviction sampling (Phase 16), metrics rollup (Phase 17).

```
ExpirationManager        pure logic, injected clock, `runCycle(budget, batch)`
       ▲
ExpirationScheduler      the only `setInterval`, in the app not in core
```

Three properties, each learned from a specific failure mode:

**The logic holds no timer.** A manager that owned its own interval could only be
tested with fake timers or sleeps, both of which produce flaky tests around a
time-dependent algorithm. Splitting them means 31 unit tests run against a
`ManualClock` in milliseconds and never race.

**The timer is unref'd.** A ref'd interval keeps Node's event loop alive, so a
gracefully shut-down server would refuse to exit — a failure that presents as a hung
process and is genuinely hard to attribute.

**Work is bounded twice.** A batch size per database, so one busy database cannot
starve the others, and a wall-clock budget for the whole pass. Unbounded background
work in a single-threaded server is indistinguishable from an outage.

The budget is _derived_ from `REDIS_HZ` as a percentage rather than configured
separately, so two knobs cannot be set to contradict each other. `docs/expiration.md`
has the reasoning and the numbers.

## 16. Verification strategy

Three levels, each catching what the others cannot:

1. **Unit tests** — module behaviour with injected clocks, sinks and fake sockets. Fake
   sockets are the only way to force `write()` to return `false` and test backpressure;
   loopback will not cooperate.
2. **Integration tests** — a real `MyRedisServer` on port 0, asserting on **raw wire
   bytes**. Port 0 keeps the suite parallel-safe and collision-free with a local Redis. No
   client library, because a tolerant parser would hide the framing bugs under test.
3. **Differential verification** — eight harnesses, each shaped by what it can honestly
   compare:

   | Harness                                                                   | Compares                                                             | Cases |
   | ------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----- |
   | [`verify-against-reference.mjs`](../scripts/verify-against-reference.mjs) | protocol _framing_, raw payloads                                     | 97    |
   | [`verify-commands.mjs`](../scripts/verify-commands.mjs)                   | _semantics_, byte for byte                                           | 530   |
   | [`verify-glob.mjs`](../scripts/verify-glob.mjs)                           | `MATCH` decisions, as a cross product                                | 4712  |
   | [`verify-scan.mjs`](../scripts/verify-scan.mjs)                           | **complete iterations**, as multisets                                | 126   |
   | [`verify-transactions.mjs`](../scripts/verify-transactions.mjs)           | replies across **two interleaved connections**                       | 281   |
   | [`verify-pubsub.mjs`](../scripts/verify-pubsub.mjs)                       | **drained bytes**, pairing nothing to anything                       | 119   |
   | [`verify-blocking.mjs`](../scripts/verify-blocking.mjs)                   | drained bytes **over time**, including silence                       | 115   |
   | [`verify-auth.mjs`](../scripts/verify-auth.mjs)                           | replies with and without a password, **reconfiguring the reference** | 70    |

   The last three exist because the harnesses above them cannot express what they test.
   `SCAN` cursors and page boundaries differ between two correct servers, so only the
   outcome of a full iteration is comparable. `WATCH` is meaningless on one connection,
   since its whole subject is what somebody _else's_ write does to your transaction.
   And pub/sub breaks the one-command-one-reply assumption the first three rest on, so
   its harness compares **drained buffers** — which is also the only way to assert that
   a message did _not_ arrive. Commands whose reply order Redis does not guarantee are
   compared as multisets, and non-deterministic ones by reply type.

Level 3 exists because levels 1 and 2 share a blind spot: an assertion written from memory
can be confidently wrong. It found two real Phase 1 defects (backticks in the
unknown-command error; mid-token quote handling) that no amount of self-consistent testing
would have surfaced.

## 17. Decisions and their reasons

| Decision                                | Reason                                                                                                                                                |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Zero runtime dependencies in the engine | A database's hot path must be auditable. Structured logging and config validation are ~200 lines each — cheaper than a dependency you cannot inspect. |
| Native `net`, not a framework           | Redis is a raw TCP protocol. `net.Socket` is the only correct primitive.                                                                              |
| `Buffer` end to end                     | Length prefixes count bytes; early decoding corrupts binary-safe values.                                                                              |
| Monotonic clock for durations           | Wall-clock time moves backwards under NTP.                                                                                                            |
| Separate process for the management API | Dashboard traffic must never be able to stall the database event loop.                                                                                |
| pnpm workspaces                         | Strict `node_modules` turns the dependency rule into a mechanical guarantee.                                                                          |
| Vitest                                  | Native ESM, no transpile step.                                                                                                                        |
| ESLint rules limited to correctness     | Prettier owns formatting; lint should catch bugs, not style opinions.                                                                                 |
