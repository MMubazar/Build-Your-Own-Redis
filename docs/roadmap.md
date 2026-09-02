# Roadmap

32 phases. Each phase ends with: architecture explained, code written, tests passing,
functionality verified, documentation updated. Nothing is marked done until its tests run
green.

**Current position: Phase 12 complete. Phase 13 started, not finished.**

---

## Legend

| Mark | Meaning                |
| ---- | ---------------------- |
| ✅   | implemented and tested |
| ▶    | next                   |
| ◐    | started, not finished  |
| ·    | not started            |

---

## Foundation

| #   | Phase                                                             | Status | Delivered                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | ----------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Project foundation: monorepo, config, logging, errors, TCP server | ✅     | pnpm workspaces; schema-driven fail-fast config; zero-dependency structured logger with secret redaction; Redis-compatible typed error hierarchy; TCP listener, client registry, connection manager with backpressure and idle timeouts; lifecycle state machine; ordered graceful shutdown; inline `PING`/`ECHO`/`QUIT`; 295 tests; differential verification against real Redis                                                                      |
| 2   | RESP2 parser and encoder                                          | ✅     | `packages/protocol`: growable `ByteBuffer` (amortised O(1) append, no O(n²) concat); incremental `RespRequestParser` — a five-state machine that resumes across any packet boundary; inline + multibulk framing; every reference protocol error; `RespEncoder` with pre-encoded shared replies and an integer cache; `Reply` value tree; `RespCommand`. **`redis-cli` now works.** 62/62 differential cases match; 467 tests                           |
| 3   | Core database: `SET`, `GET`, `DEL`, `EXISTS`                      | ✅     | `packages/core`: three-layer storage (`Keyspace` → `Database` → `StorageEngine`), `RedisValue`, latin1 key codec, computed `describeKey`, lazy expiry seam, keyspace-change hook. `packages/commands`: `CommandRegistry`, `defineCommand` (requires syntax, summary and complexity), 10 commands, reference-verified arity/flags/key specs. `CommandExecutor` with per-command stats. Generated command reference. 97/97 differential cases; 651 tests |

## Data structures

| #   | Phase                                                   | Status |
| --- | ------------------------------------------------------- | ------ |
| 4   | Strings, lists, sets, hashes, sorted sets               | ✅     | `packages/data-structures`: ring-buffer `Deque` (O(1) both ends _and_ O(1) indexing), `SkipList` with rank spans (O(log n) rank/range), `SortedSet` = skip list + score map, `RedisList`/`RedisSet`/`RedisHash`. 64 commands. BigInt counters (int64), two separate float renderings verified byte-for-byte. **350/350 command replies identical to reference**; 807 tests                                                                                                                                                                                                         |
| 5   | TTL and expiration (lazy + active, expiration manager)  | ✅     | `MinHeap` expiry index (O(1) idle cycle vs. Redis' 20 dict probes), `ExpirationManager` with round-robin cursor and a time budget derived from `REDIS_HZ`, `ExpirationScheduler` (the only timer, unref'd). 7 commands. Int64 overflow and nearest-second rounding reproduced. **440/440 command replies identical**; 848 tests                                                                                                                                                                                                                                                    |
| 6   | Incremental scanning: `SCAN`, `SSCAN`, `HSCAN`, `ZSCAN` | ✅     | `ScanIndex`: a tombstoned slot array giving O(1) cursor resumption with a position no neighbour can move — Redis' reverse-binary bucket iteration does not port to a JS `Map`. Built lazily, so a server that never scans pays nothing. `stringmatchlen` ported byte for byte for `MATCH`, with six counter-intuitive behaviours verified. `SCAN … TYPE`, `strtoul` cursor parsing, the five-step validation order. 75 commands. **4712/4712 glob decisions, 530/530 replies and 126/126 complete iterations identical to reference**; 942 tests. See [`scanning.md`](scanning.md) |

## Semantics

| #   | Phase                                    | Status |
| --- | ---------------------------------------- | ------ |
| 7   | Transactions: `MULTI`, `EXEC`, `DISCARD` | ✅     | `TransactionManager` on the client, with the two abort paths kept distinct — `EXECABORT` for a command that failed to _queue_, a nil array for a broken watch — and no rollback, reproduced deliberately. Queueing sits exactly where Redis puts it in `processCommand`, which is observable. `EXEC` rejected on its own arity reports `EXECABORT … because of:` rather than a plain error                                                                                                                                                                                                                                                                                                                                                                                                           |
| 8   | `WATCH` — optimistic concurrency control | ✅     | Done with Phase 7, because the transaction semantics are not testable without it. `WatchRegistry`: key → watchers, nested by database, so a write with nobody watching costs one `Map.size` check. Exposed and fixed several signalling bugs — no-op collection writes over-signalled, `EXPIRE`/`PERSIST` under-signalled. `EXEC` also checks whether a watched key is past its TTL even when nothing collected it. 80 commands. **281/281 transaction replies identical to reference**; 1031 tests. See [`transactions.md`](transactions.md)                                                                                                                                                                                                                                                        |
| 9   | Pub/sub                                  | ✅     | `PubSubRegistry`: channel → subscribers and pattern → subscribers, **not** nested by database, because `SELECT` has no bearing on pub/sub. The first frames the server sends unasked, which is why backpressure stops being theoretical and why a fourth differential harness was needed — one that pairs nothing and compares drained bytes, so the _absence_ of a message is testable too. Subscriber mode as an executor gate placed exactly where Redis puts it. Patterns reuse Phase 6's `globMatch`. 86 commands. **119/119 pub/sub observations identical to reference**; 1083 tests. See [`pubsub.md`](pubsub.md)                                                                                                                                                                            |
| 10  | Blocking commands: `BLPOP`, `BRPOP`      | ✅     | The first commands that cannot answer when they run. A `BLOCKED` sentinel parks the connection and the reply arrives later down the same push path pub/sub built. Waiters are woken from the Phase 3 keyspace hook but served **after** the whole top-level command, which an `LRANGE` inside a pushing transaction can see. One `setTimeout` per waiter rather than a poll — waiters are bounded by connections, not by data — so timeouts are tighter than the reference's `hz` cron. `parseTimeoutMs` does the x1000 on the decimal string, because a double cannot tell `9223372036854775` from `9223372036854776`. 88 commands. **115/115 blocking observations identical to reference**; 1159 tests. See [`blocking.md`](blocking.md)                                                          |
| 11  | Authentication: `AUTH`                   | ✅     | The hook Phase 1 wrote and deliberately left switched off — with a note explaining that turning it on before `AUTH` existed would lock the operator out rather than protect them — finally does something. One user, `default`, because there is no ACL and pretending otherwise would be false compatibility; that is still enough to reproduce both `AUTH` forms exactly, including `AUTH default anything` succeeding on a server with **no** password (`nopass`). Passwords compare in constant time via SHA-256 digests. Found and removed a wrong `no-auth` on `PING` that had sat there since Phase 1, and completed the `EXECABORT` reason rule from Phase 7. 89 commands. **70/70 authentication replies identical to reference**; 1207 tests. See [`authentication.md`](authentication.md) |

## Durability

| #   | Phase                       | Status |
| --- | --------------------------- | ------ |
| 12  | RDB snapshots               | ✅     | A new `@myredis/persistence` package writing **real RDB v9** — verified the only way a binary format can be, by having Redis 6.0 read it back: 80/80 values survive the round trip. Lists forced the work: `RDB_TYPE_LIST` was removed from 6.0's loader, so a ziplist builder was needed, and it comes out byte-identical to the reference's. CRC-64/Jones checked against a real snapshot's own trailer before anything else was written. `SAVE` blocks (as it must), `BGSAVE` serialises synchronously then writes async — no `fork` in Node, and the pause is measured rather than glossed over: 432ms for 500k keys. Crash-safe temp+fsync+rename. 92 commands; 1260 tests. See [`persistence.md`](persistence.md) |
| 13  | AOF append-only log         | ◐      | **In progress.** The research is done and written down in the table below; the config and the pure encoder are in the tree and tested. The file writer, the fsync cron, `BGREWRITEAOF` and the propagation plumbing are not.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 14  | Startup recovery and replay | ·      |

## Resource management

| #   | Phase                                              | Status |
| --- | -------------------------------------------------- | ------ |
| 15  | Memory accounting, `MEMORY USAGE`, `INFO MEMORY`   | ·      |
| 16  | Eviction: policy interface, LRU                    | ·      |
| 17  | Metrics and monitoring: `INFO`, latency, hit ratio | ·      |

## Observability surface

| #   | Phase                      | Status |
| --- | -------------------------- | ------ |
| 18  | Management API (Fastify)   | ·      |
| 19  | WebSocket real-time events | ·      |

## MyRedis Studio

| #   | Phase                                         | Status |
| --- | --------------------------------------------- | ------ |
| 20  | Dashboard foundation (Next.js, design system) | ·      |
| 21  | Three.js interactive engine visualisation     | ·      |
| 22  | Built-in CLI console                          | ·      |
| 23  | Key browser and inspector                     | ·      |
| 24  | Memory analytics                              | ·      |
| 25  | Persistence dashboard                         | ·      |
| 26  | Pub/sub dashboard                             | ·      |
| 27  | Benchmark dashboard                           | ·      |

## Hardening

| #   | Phase                                           | Status |
| --- | ----------------------------------------------- | ------ |
| 28  | Testing: unit, integration, E2E (Playwright)    | ·      |
| 29  | Performance optimisation, driven by measurement | ·      |
| 30  | Docker and compose                              | ·      |
| 31  | Documentation                                   | ·      |
| 32  | Final production hardening                      | ·      |

---

## Groundwork already laid for later phases

Phase 1 deliberately shaped a few things so later phases slot in rather than rewrite:

| Prepared in Phase 1                                                                  | Used by                                                                    |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `handlerFactory` seam in `ConnectionManager`                                         | used in Phase 2: the RESP pipeline dropped in with zero networking changes |
| `RECOVERING` lifecycle state and `LoadingError`                                      | Phase 14 gates readiness on replay                                         |
| `ClientConnection.transaction`                                                       | Phase 7                                                                    |
| `ClientConnection.watchedKeys`                                                       | Phase 8                                                                    |
| `ClientConnection.subscriptions` / `patternSubscriptions`                            | Phase 9                                                                    |
| `ClientConnection.blocked` and `createDeferred()`                                    | Phase 10                                                                   |
| `authenticated` flag, `NOAUTH`/`WRONGPASS`/`AuthNotEnabled` errors, `REDIS_PASSWORD` | Phase 11                                                                   |
| `persistence.*` config, `PersistenceError`, shutdown orders 40/50                    | Phase 12–14                                                                |
| `parseByteSize`, `formatBytes`, `memory.*` config, `OutOfMemoryError`                | Phase 15–16                                                                |
| `server.info()` / `health()` shapes, registry lifetime counters                      | Phase 17–18                                                                |
| `client.connected` / `client.disconnected` / `server.state` events (§76 names)       | Phase 19                                                                   |
| `tokenizeInlineCommand`                                                              | moved to `packages/protocol` in Phase 2, as planned                        |
| Differential verification harness                                                    | every protocol phase                                                       |

Nothing above is a stub that returns fake data. Each is either a real value in use or an
empty container with a documented owner.

## Groundwork laid in Phase 2

| Prepared in Phase 2                                                | Used by                                          |
| ------------------------------------------------------------------ | ------------------------------------------------ |
| `RespCommand` with `argc` matching Redis' arity convention         | Phase 3's command registry                       |
| `Reply` value tree (`status`/`bulk`/`integer`/`array`/`map`/`nil`) | every command from Phase 3 on                    |
| `SHARED` pre-encoded replies and the integer cache                 | hot-path replies in Phase 3+                     |
| `Reply.nilArray()` distinct from an empty array                    | `EXEC` after a broken `WATCH` (Phase 8)          |
| `SHARED.queued`                                                    | `MULTI` queueing (Phase 7)                       |
| `Reply.map()` flattening                                           | `HGETALL`, `CONFIG GET`, `XRANGE` (Phase 13, 17) |
| `Reply.double()` matching `ZSCORE` formatting                      | sorted sets (Phase 4)                            |
| `RespEncoder` threading `protocolVersion`                          | `HELLO 3` / RESP3                                |
| `parser.stats` (commands, inline split, bytes)                     | `INFO stats` (Phase 17)                          |
| `ByteBuffer.shrinkIfOversized`                                     | per-client memory accounting (Phase 15)          |
| `scripts/reference-redis.mjs` disposable instance                  | every phase that captures fixtures               |

## Groundwork laid in Phase 3

| Prepared in Phase 3                                                     | Used by                                          |
| ----------------------------------------------------------------------- | ------------------------------------------------ |
| `StorageEngine` expiry map + `Database` lazy-expiry check on every read | Phase 5's `EXPIRE`/`TTL` family and active cycle |
| `Database#collectExpired(limit)`                                        | Phase 5's active expiry cycle                    |
| `onKeyChange` hook at every mutation site, emitting the §76 event names | Phase 8 `WATCH`, Phase 19 dashboard events       |
| `Command#keyPositions()` from declared `firstKey`/`lastKey`/`keyStep`   | Phase 8 `WATCH`, keyspace notification           |
| `CommandFlag.DENYOOM` on write commands                                 | Phase 15 memory ceiling                          |
| `CommandFlag.NO_AUTH` and the executor's `#assertAllowed` hook          | Phase 11 `AUTH`                                  |
| `CommandFlag.LOADING` and the same hook                                 | Phase 14 recovery gating                         |
| `CommandFlag.NO_MULTI`                                                  | Phase 7 transactions                             |
| `client.closeAfterReply`                                                | Phase 11 auth failures, Phase 18 `CLIENT KILL`   |
| `RedisValue.lastAccessAt` / `accessCount`, updated on every read        | Phase 16 LRU and LFU                             |
| `describeKey()` and `PER_KEY_OVERHEAD_BYTES`                            | Phase 15 `MEMORY USAGE`, Phase 23 key inspector  |
| `registry.describe()` and per-command `syntax`/`complexity`             | Phase 18 `COMMAND`, Phase 42 command explorer    |
| `registry.writeCommands()`                                              | Phase 13 AOF                                     |
| `executor.stats` with per-command calls, errors and mean latency        | Phase 17 `INFO commandstats`                     |
| `keyspace.stats()` in `INFO keyspace` shape                             | Phase 17                                         |
| `scripts/generate-command-docs.mjs` + `pnpm docs:check`                 | every phase that adds commands                   |

## Groundwork laid in Phase 4

| Prepared in Phase 4                                                                                           | Used by                                          |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `Database#getOrCreateTyped` / `commitCollection` — one call handles empty-key deletion and the keyspace event | every collection command from here on            |
| `Database#replaceStringKeepingTtl` — the TTL-preserving write path                                            | Phase 5's `GETEX`/`PERSIST` semantics            |
| `SET EX`/`PX`/`KEEPTTL`, `SETEX`, `PSETEX` writing real expiries                                              | Phase 5's `TTL`/`EXPIRE` family reads them       |
| `parseRedisInteger64`, `addInt64`, int64-aware `encodeInteger`                                                | every future counter command                     |
| `formatRedisDouble` (%.17g) and `formatRedisFloat` (fixed)                                                    | `ZINCRBY`, `ZRANGEBYSCORE`, `GEO*`               |
| `parseScoreBound` with `(` exclusive bounds                                                                   | `ZRANGEBYSCORE`, `ZREMRANGEBYSCORE` (later)      |
| `SkipList.firstInScoreRange`                                                                                  | `ZRANGEBYSCORE` (later)                          |
| `SortedSet.add` returning `{ added, changed }`                                                                | `ZADD`'s `CH` option (later)                     |
| `normalizeRangeIndices` / `normalizeIndex`                                                                    | every future range command                       |
| `RedisList` two-ended API                                                                                     | Phase 10's `BLPOP`/`BRPOP`                       |
| `scripts/verify-commands.mjs` with named scenario groups                                                      | every phase that adds commands                   |
| `RedisValue.elementCount` / `payloadBytes` per type                                                           | Phase 15 memory accounting, Phase 23 key browser |

## Where Phase 13 stopped

The hard part of an AOF is not writing bytes, it is knowing _which_ bytes. That research
is finished and recorded here so it does not have to be redone.

An AOF records **the effects commands had, expressed so that replaying them rebuilds the
same state** — not the commands a client sent. Everything below was read off a live
6.0.16 server.

| Sent                                                                    | Logged as                            | Why                                   |
| ----------------------------------------------------------------------- | ------------------------------------ | ------------------------------------- |
| `SET k v EX 100`                                                        | `SET k v` + `PEXPIREAT k <abs>`      | relative time cannot survive a replay |
| `SETEX k 100 v`                                                         | the same pair                        |                                       |
| `EXPIRE k 200`, `PEXPIRE`, `EXPIREAT`                                   | `PEXPIREAT k <abs>`                  |                                       |
| `INCRBYFLOAT f 1.5`                                                     | `SET f 3.5 KEEPTTL`                  | the result, not the operation         |
| `HINCRBYFLOAT h f 2.5`                                                  | `HSET h f 3.5`                       |                                       |
| `SPOP s`                                                                | `SREM s <the member popped>`         | non-deterministic becomes concrete    |
| `SPOP s 2`                                                              | `MULTI ; SREM s d ; SREM s c ; EXEC` |                                       |
| `SPOP s 5` on a 2-member set                                            | `DEL s`                              | the whole key goes                    |
| a key expiring                                                          | `DEL k`                              |                                       |
| `SETNX` answering 0, `SADD` of a present member, `DEL` of a missing key | **nothing**                          | no change, no bytes                   |
| everything else that changed something                                  | verbatim                             |                                       |

Two structural rules, and they are **not** the same rule:

- a client's own `MULTI`…`EXEC` is wrapped **always**, even around a single changing
  command;
- one command with several effects is wrapped only when there is **more than one**, so
  `SPOP k 1` is a bare `SREM`.

`SET k v EX` produces two commands and is **not** wrapped, because that pair is a
translation applied by the AOF layer rather than an `alsoPropagate`.

`SELECT n` is inserted whenever the database changes, outside any wrapper. With
`aof-use-rdb-preamble yes` — the 6.0 default — the file **begins with an RDB snapshot**
and appends RESP after it, which means `BGREWRITEAOF` can reuse Phase 12's serialiser
with the `aof-preamble` aux field set to 1.

### Already in the tree

|                                                     |                                                                                                                                                                  |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/persistence/src/aof/aof-buffer.js`        | the pure encoder: `SELECT` injection, both wrapping rules, lazy wrap. Matches the reference on every case above that it covers                                   |
| `persistence.aofFilename`, `persistence.savePoints` | config, with `REDIS_SAVE=` disabling automatic snapshots — which needed `allowEmpty` in the loader, because an empty string had been falling back to the default |

### Still to do

1. The app-level writer: file handle, and the `always` / `everysec` / `no` fsync policies.
2. A persistence cron — the `everysec` fsync **and** the automatic save points Phase 12
   deferred to here, so one timer serves both.
3. `BGREWRITEAOF`.
4. Propagation plumbing in the executor, plus the four command rewrites in the table.
5. `INFO`'s `aof_*` fields, tests, a differential harness, and `docs/persistence.md`.

## Groundwork laid in Phase 12

| Prepared in Phase 12                           | Used by                                            |
| ---------------------------------------------- | -------------------------------------------------- |
| `@myredis/persistence`, depending only on core | Phase 13's AOF and Phase 14's loader live here too |
| `RdbByteWriter`, `buildZiplist`, `crc64`       | the Phase 14 loader reads what these write         |
| `writeSnapshotAtomically` (both forms)         | the AOF rewrite needs the same temp-then-rename    |
| `reference-redis.mjs --load-rdb`               | Phase 14 will hand files the other way             |
| `ctx.persistence` as a command-facing seam     | `BGREWRITEAOF`, `DEBUG RELOAD`                     |
| The change counter on the keyspace hook        | automatic save points, once Phase 13's cron exists |

## Groundwork laid in Phase 11

| Prepared in Phase 11                                        | Used by                                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| The auth gate, active, beside the subscriber gate           | Phase 14's loading state and Phase 15's memory ceiling slot in beside it |
| `secretsMatch` (constant-time comparison)                   | Phase 30's ACL, and anything else comparing a credential                 |
| `verify-auth.mjs`: reconfiguring the reference mid-run      | Phase 18's `CONFIG SET`, which needs the same trick                      |
| The "keep the code unless it is `ERR`" rule for `EXECABORT` | Phase 15's OOM rejection of `EXEC`                                       |
| A test pinning the exempt list to exactly `['AUTH']`        | stops the next speculative flag from going unnoticed                     |

## Groundwork laid in Phase 10

| Prepared in Phase 10                                           | Used by                                                            |
| -------------------------------------------------------------- | ------------------------------------------------------------------ |
| The `BLOCKED` sentinel and a `null` reply through the executor | `BRPOPLPUSH`, `BLMOVE`, `WAIT`, and Phase 12's scripting           |
| `client.denyBlocking`                                          | scripting, which must refuse to block with no transaction in sight |
| `BlockingRegistry`'s ready-key deferral                        | any future command woken by a keyspace change                      |
| `parseTimeoutMs`                                               | every other blocking command's timeout argument                    |
| `Database#commitCollectionToken` / `lookupToken`               | anything holding stored-form keys — the scan index already does    |
| `verify-blocking.mjs`: drain steps plus waits                  | Phase 16's eviction, which is also observed rather than replied to |

## Groundwork laid in Phase 9

| Prepared in Phase 9                                           | Used by                                                         |
| ------------------------------------------------------------- | --------------------------------------------------------------- |
| `PubSubRegistry` and the push path through `client.write`     | Phase 24's WebSocket event stream, Phase 26's pub/sub dashboard |
| The subscriber-mode gate, as an allow-list in the executor    | Phase 11's auth gate sits beside it                             |
| `verify-pubsub.mjs`: drain-based comparison, no reply pairing | anything else that pushes — keyspace notifications, `MONITOR`   |
| `UnknownSubcommandError`                                      | `CLIENT`, `CONFIG`, `OBJECT`, `MEMORY` in Phases 15–18          |
| `globMatch` proven on a second caller                         | Phase 30's ACL key patterns, the third                          |

## Groundwork laid in Phase 7

| Prepared in Phase 7                                                | Used by                                                                  |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `WatchRegistry` (key → watchers, nested by database)               | Phase 9's keyspace notifications want the same shape                     |
| `client.released`, carrying the client object on disconnect        | Phase 9's subscriptions and Phase 10's blocking waiters must release too |
| `commitCollection(key, created, changed)`                          | every future collection command, and Phase 13's AOF change feed          |
| `ctx.transactions` as a command-facing seam                        | Phase 12's scripting, which also has to run commands from a command      |
| `CommandExecutor#run` split from `execute`                         | anything that has to run an already-validated command                    |
| `Command#hasFlag`                                                  | Phase 11's `no-auth`, Phase 15's `denyoom`                               |
| `Database#isExpiredKey`                                            | Phase 16's eviction, which asks the same question                        |
| `verify-transactions.mjs`: multi-connection differential scenarios | Phase 9's pub/sub, which is equally untestable on one connection         |

## Groundwork laid in Phase 6

| Prepared in Phase 6                                                     | Used by                                                                       |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `globMatch` (byte-exact `stringmatchlen`)                               | `KEYS`, Phase 9's `PSUBSCRIBE` pattern channels, Phase 30's ACL key patterns  |
| `ScanIndex` (O(1) stable-position iteration)                            | Phase 12's RDB key walk, Phase 16's eviction sampling, Phase 23's key browser |
| `isMatchAllPattern` as a call-site requirement, not a shortcut          | every future command taking a pattern                                         |
| Cursor plumbing on `Database`/`StorageEngine` and all three collections | Phase 23's paginated dashboard views                                          |
| `verify:scan`: multiset comparison of complete iterations               | any future command whose reply order is unspecified                           |
| `SHARED.emptyScan`                                                      | the same pre-encoded-reply pattern for later cursor commands                  |

## Groundwork laid in Phase 5

| Prepared in Phase 5                                                          | Used by                                                               |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `MinHeap` (generic, comparator-driven)                                       | any future priority queue — Phase 10's blocking timeouts              |
| `ExpirationScheduler` pattern: pure logic in core, the only timer in the app | Phase 13's AOF fsync cycle, Phase 16's eviction sampling              |
| `REDIS_HZ` and `server.cronIntervalMs`                                       | every future background cycle                                         |
| `ExpirationManager#drain()`                                                  | Phase 12's pre-snapshot drain, so a dead key is never persisted       |
| `ExpirationManager#nextExpiryAt()`                                           | a future sleep-until-due scheduler, if polling ever proves too coarse |
| `Database#collectDueKeys(limit)` returning `{ expired, examined }`           | Phase 17's `INFO stats`                                               |
| `replaceStringKeepingTtl` vs `setString` as the TTL-clearing distinction     | every future string command                                           |
