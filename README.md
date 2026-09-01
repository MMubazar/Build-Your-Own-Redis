<div align="center">

# 🧠 MyRedis

**A Redis-compatible in-memory database, built from scratch in JavaScript.**

[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-%E2%89%A511-F69220?logo=pnpm&logoColor=white)](https://pnpm.io)
[![Tests](https://img.shields.io/badge/tests-1031%20passing-brightgreen)](#-testing)
[![Commands](https://img.shields.io/badge/commands-80-DC382D?logo=redis&logoColor=white)](docs/commands.md)
[![Phase](https://img.shields.io/badge/roadmap-8%20%2F%2032-blue)](docs/roadmap.md)
[![License](https://img.shields.io/badge/license-MIT-lightgrey)](#-license)

</div>

---

MyRedis implements the Redis server — RESP protocol, data structures, TTL, scanning,
transactions, pub/sub, persistence, eviction — from first principles on Node.js, with
**no Redis dependency and no Redis client library in the engine**. 🚫📦

Alongside it ships **MyRedis Studio** 🎛️, a dashboard for inspecting and driving a live
server.

The project is built in 32 phases. **Phase 8 of 32 is complete.** This README documents
what exists _today_ and is updated at the end of every phase — nothing below describes a
feature that is not implemented and tested. ✅

## 📑 Contents

- [Status](#-status) · [Requirements](#-requirements) · [Install](#-install) · [Run the server](#%EF%B8%8F-run-the-server)
- [Scripts](#-scripts) · [Configuration](#%EF%B8%8F-configuration) · [Repository layout](#%EF%B8%8F-repository-layout) · [Architecture](#%EF%B8%8F-architecture-at-a-glance)
- [Testing](#-testing) · [Verifying against real Redis](#-verifying-against-real-redis) · [Known limitations](#-known-limitations-today)
- [Roadmap](#%EF%B8%8F-roadmap) · [Documentation](#-documentation) · [License](#-license)

---

## 📊 Status

| Area                                                    | State          |
| ------------------------------------------------------- | -------------- |
| Monorepo, tooling, scripts                              | ✅ done        |
| Configuration (schema-driven, fail-fast)                | ✅ done        |
| Structured logging with secret redaction                | ✅ done        |
| Typed, Redis-compatible error hierarchy                 | ✅ done        |
| TCP server: connections, limits, backpressure, timeouts | ✅ done        |
| Graceful shutdown (ordered, timeout-bounded)            | ✅ done        |
| RESP2 parser and encoder, `redis-cli` compatibility     | ✅ done        |
| Storage engine: keyspace, 16 databases, key metadata    | ✅ done        |
| Command registry, executor, per-command statistics      | ✅ done        |
| Strings, lists, sets, hashes, sorted sets               | ✅ done        |
| TTL: lazy + active expiration                           | ✅ done        |
| `SCAN`, `SSCAN`, `HSCAN`, `ZSCAN`, glob `MATCH`         | ✅ done        |
| Transactions: `MULTI`/`EXEC`/`DISCARD`/`WATCH`          | ✅ done        |
| 92 commands: see [`docs/commands.md`](docs/commands.md) | ✅ done        |
| Pub/sub, blocking commands, `AUTH`                      | 🚧 Phase 9–11  |
| RDB, AOF, recovery, memory, eviction, metrics           | 📅 Phase 12–17 |
| Management API, WebSocket events                        | 📅 Phase 18–19 |
| Dashboard, 3D visualisation, CLI, benchmarks            | 📅 Phase 20–27 |
| RESP3 / `HELLO`                                         | 🕓 later       |

All five Redis data types work, backed by real structures — a ring-buffer deque for
lists, a skip list with rank spans for sorted sets, a min-heap expiry index, a tombstoned
slot array for cursors. Keys with a TTL disappear on their own, without anyone reading
them. A `WATCH` on a key that someone else touches breaks the transaction, exactly as in
Redis. Nothing survives a restart yet. 💾❌

---

## 🧰 Requirements

- **Node.js 22+** 🟢 (uses `node:` builtins and modern ESM)
- **pnpm 11+** 📦 (workspaces)
- Optional: a real `redis-server` for differential protocol verification and, later,
  benchmark comparison. It is never used as the storage engine.

```bash
node -v     # v22.x or newer
pnpm -v     # 11.x or newer
```

## 📥 Install

```bash
pnpm install
```

## ▶️ Run the server

```bash
pnpm redis                      # 127.0.0.1:6379
REDIS_PORT=6380 pnpm redis      # a different port
pnpm dev                        # with --watch
```

Then use the real `redis-cli`: 🧪

```bash
$ redis-cli -p 6379 rpush queue a b c
(integer) 3
$ redis-cli -p 6379 lrange queue 0 -1
1) "a"
2) "b"
3) "c"
$ redis-cli -p 6379 zadd board 100 alice 250 bob
(integer) 2
$ redis-cli -p 6379 zrevrange board 0 -1 WITHSCORES
1) "bob"
2) "250"
3) "alice"
4) "100"
$ redis-cli -p 6379 hset session:1 ip 10.0.0.1 agent curl
(integer) 2
$ redis-cli -p 6379 set counter 9223372036854775806
OK
$ redis-cli -p 6379 incr counter
(integer) 9223372036854775807
$ redis-cli -p 6379 expire counter 60
(integer) 1
$ redis-cli -p 6379 ttl counter
(integer) 60
```

Cursors and transactions work too: 🔁

```bash
$ redis-cli -p 6379 mset user:1 a user:2 b user:3 c
OK
$ redis-cli -p 6379 scan 0 MATCH 'user:*' COUNT 10
1) "0"
2) 1) "user:1"
   2) "user:2"
   3) "user:3"
$ redis-cli -p 6379 hscan session:1 0
1) "0"
2) 1) "ip"
   2) "10.0.0.1"
   3) "agent"
   4) "curl"
```

`WATCH` really does abort the transaction — two connections, and the second one wins: ⚔️

```
A: WATCH balance          →  +OK
A: MULTI                  →  +OK
A: INCR balance           →  +QUEUED
B: SET balance 100        →  +OK        ← B touches the watched key
A: EXEC                   →  *-1        ← nil array, not an empty one
```

Inline commands work too, so a bare socket is enough: 🔌

```bash
$ printf 'PING\r\nECHO "hello world"\r\nQUIT\r\n' | nc -q1 127.0.0.1 6379
+PONG
$11
hello world
+OK
```

A small probe script is included for interactive poking: 🔦

```bash
node scripts/tcp-probe.mjs --port 6379 'PING' 'ECHO hi'
```

## 📜 Scripts

| Command                             | What it does                                           |
| ----------------------------------- | ------------------------------------------------------ |
| `pnpm redis`                        | 🚀 start the Redis TCP server                          |
| `pnpm dev`                          | 👀 start it with `--watch`                             |
| `pnpm test`                         | 🧪 full Vitest suite (unit + integration)              |
| `pnpm test:watch`                   | 🔁 watch mode                                          |
| `pnpm test:coverage`                | 📈 coverage report                                     |
| `pnpm lint` / `pnpm lint:fix`       | 🧹 ESLint                                              |
| `pnpm format` / `pnpm format:check` | 💅 Prettier                                            |
| `pnpm reference:start`              | 🐳 start a disposable reference Redis on port 6390     |
| `pnpm reference:stop`               | 🛑 stop and delete it                                  |
| `pnpm verify:reference`             | 🔬 differential framing check — 97 protocol cases      |
| `pnpm verify:commands`              | 🔬 differential command check — 530 replies            |
| `pnpm verify:glob`                  | 🔬 `MATCH` patterns vs real Redis — 4712 decisions     |
| `pnpm verify:scan`                  | 🔬 complete `SCAN` iterations vs real Redis            |
| `pnpm verify:transactions`          | 🔬 `MULTI`/`WATCH` vs real Redis, on two connections   |
| `pnpm verify:pubsub`                | 🔬 channels and patterns vs real Redis, drain-compared |
| `pnpm verify:blocking`              | 🔬 `BLPOP`/`BRPOP` vs real Redis, with waits           |
| `pnpm verify:auth`                  | 🔬 `AUTH` vs real Redis, with and without a password   |
| `pnpm verify:rdb`                   | 🔬 real Redis 6.0 reads a MyRedis snapshot back        |
| `pnpm verify`                       | 🔬 all five differential harnesses                     |
| `pnpm docs:commands`                | 📝 regenerate `docs/commands.md` from the registry     |
| `pnpm docs:check`                   | 🚨 fail if the generated command reference drifted     |
| `pnpm check`                        | ✅ lint + format + docs + tests, i.e. what CI runs     |

## ⚙️ Configuration

Every setting is an environment variable, declared once in
[`packages/config/src/schema.js`](packages/config/src/schema.js). Copy `.env.example` to
`.env` to get started; real environment variables always win over the file.

Invalid configuration **refuses to boot** 🛑 and reports _every_ problem at once:

```
$ REDIS_PORT=99999 REDIS_AOF_FSYNC=sometimes pnpm redis

MyRedis cannot start.

ERR invalid configuration:
  - REDIS_PORT: must be <= 65535, received 99999
  - REDIS_AOF_FSYNC: expected one of always | everysec | no, received "sometimes"
```

Settings in use today:

| Variable                      | Default       | Meaning                                            |
| ----------------------------- | ------------- | -------------------------------------------------- |
| `REDIS_HOST`                  | `127.0.0.1`   | bind interface (loopback by default)               |
| `REDIS_PORT`                  | `6379`        | TCP port; `0` = ephemeral                          |
| `REDIS_DATABASES`             | `16`          | logical databases for `SELECT`                     |
| `REDIS_MAX_CLIENTS`           | `10000`       | connection cap                                     |
| `REDIS_CONNECTION_TIMEOUT`    | `0`           | idle ms before disconnect; `0` disables            |
| `REDIS_SHUTDOWN_GRACE_MS`     | `5000`        | socket drain window on shutdown                    |
| `REDIS_TCP_NODELAY`           | `true`        | disable write coalescing                           |
| `REDIS_TCP_KEEPALIVE`         | `300000`      | keep-alive probe delay in ms                       |
| `REDIS_TCP_BACKLOG`           | `511`         | listen backlog                                     |
| `REDIS_HZ`                    | `10`          | background cycle frequency, as in Redis            |
| `REDIS_ACTIVE_EXPIRE`         | `true`        | collect expired keys in the background             |
| `REDIS_ACTIVE_EXPIRE_PERCENT` | `25`          | share of each cycle the expiry pass may use        |
| `REDIS_ACTIVE_EXPIRE_BATCH`   | `20`          | keys per database per pass                         |
| `REDIS_PASSWORD`              | _(empty)_     | require `AUTH`; empty disables (enforced Phase 11) |
| `REDIS_MAX_INLINE_REQUEST`    | `64kb`        | max inline command length                          |
| `REDIS_CLIENT_OUTPUT_BUFFER`  | `256mb`       | per-client output cap before disconnect            |
| `LOG_LEVEL`                   | `info`        | `trace…fatal`, `silent`                            |
| `LOG_FORMAT`                  | _(auto)_      | `json` \| `pretty`; pretty in development          |
| `NODE_ENV`                    | `development` | `development` \| `test` \| `production`            |

The remaining variables in `.env.example` are declared and validated now but only consumed
by the phase noted in the schema (`REDIS_APPENDONLY` → Phase 13, `REDIS_MAX_MEMORY` →
Phase 15, `API_PORT` → Phase 18, and so on).

### 🔐 Two safety rules worth knowing

- MyRedis binds **loopback** by default. An unauthenticated database on `0.0.0.0` is the
  single most common Redis compromise.
- With `NODE_ENV=production`, binding a non-loopback interface **without** `REDIS_PASSWORD`
  is refused outright rather than warned about.

## 🗂️ Repository layout

```
apps/
  redis-server/        TCP server, connection lifecycle, process lifecycle
packages/
  shared/              errors, structured logging, glob, utilities (zero dependencies)
  config/              schema-driven configuration
  protocol/            RESP parser, encoder, reply model (the only package that knows bytes)
  core/                storage engine: keyspace, databases, values, key metadata, cursors
  data-structures/     deque, skip list, sorted set, min-heap, and the collection wrappers
  commands/            command registry and command implementations
tests/
  unit/                per-module tests
  integration/         real sockets, real server
  helpers/             raw TCP client and server harness
docs/                  architecture, protocol notes, roadmap
scripts/               differential verification, TCP probe
```

Packages appear when their phase does; empty placeholder packages would be dead code.
Dependencies flow one way only: ➡️

```
shared ← config / protocol / data-structures ← core ← commands ← apps
```

`shared` imports nothing from the workspace, and pnpm's strict `node_modules` enforces it
mechanically.

## 🏗️ Architecture at a glance

```
TCP socket
   │
TcpListener            bind/unbind only; knows nothing about clients
   │
ConnectionManager      admission control, socket options, timeouts, backpressure
   │
ClientConnection       per-connection identity + the single write path
   │
RespConnectionHandler  ◀── the seam; drains the parser, contains no command logic
   │
RespRequestParser      incremental: resumes across any packet boundary
   │
RespCommand            name + Buffer arguments, binary safe
   │
CommandExecutor        arity, policy hooks, MULTI queueing, statistics, reply encoding
   │
CommandRegistry        one Map lookup; commands declare arity, flags, key positions
   │
Database               Redis semantics: lazy expiry, type checks, change events
   │
StorageEngine          the raw dictionary and the sparse expiry dictionary
   │
Deque / SkipList / …   the structure behind each value type
```

Full detail, including data flow and the reasoning behind each boundary, is in
[`docs/architecture.md`](docs/architecture.md). 📐

## 🧪 Testing

```bash
pnpm test
```

**1260 tests today: 1099 unit and 161 integration** (one skips when `redis-cli` is absent).
The integration suite binds **real sockets on port 0**, so it runs in parallel and never
collides with a Redis on 6379, and it asserts on **raw wire bytes** rather than through a
client library — a tolerant parser would hide exactly the framing bugs these tests exist
to catch.

The exception is `tests/integration/redis-cli.test.js`, which drives the server with the
**real `redis-cli`**. Everything else proves self-consistency; only a genuine client proves
interoperability. 🤝

Covered: RESP error formatting, log redaction, config validation, the lifecycle state
machine, shutdown ordering and timeouts, client accounting, backpressure, the growable byte
buffer (including a 32 MiB linear-time append check), incremental RESP parsing driven one
byte at a time, inline and array framing, every protocol-error message, boundary values for
each limit, binary round-trips through the server, pipelining, `maxclients`, idle timeouts,
active expiry, cursor stability under churn, both transaction abort paths, and graceful
shutdown.

## 🔬 Verifying against real Redis

Assertions written from memory can be confidently wrong. MyRedis is therefore compared
against a real Redis **byte for byte**:

```bash
pnpm reference:start      # disposable instance on port 6390, persistence disabled
pnpm verify               # all five harnesses; add --verbose to list every case
pnpm reference:stop
```

```
97/97   protocol cases match reference Redis on port 6390
530/530 command replies identical
4712/4712 glob decisions identical
126/126 complete SCAN iterations identical
281/281 transaction replies identical
```

This has found real defects that no self-consistent test suite could reach: 🐛

| Defect                                                                             | Phase |
| ---------------------------------------------------------------------------------- | ----- |
| the unknown-command error uses **backticks**, not single quotes                    | 1     |
| a quote is a state switch _mid-token_, so `ECHO a"b` is a protocol error           | 1     |
| there are **three** different "too big" messages, one per parser state             | 2     |
| the 64 KiB limit applies only to _unterminated_ input, not to a complete line      | 2     |
| the terminator after a bulk body is **not validated** — Redis just skips two bytes | 2     |

None of these are reachable by testing an implementation against its own assumptions.

⚠️ The reference server is started on a **non-default port with persistence disabled**, and
`reference:start` creates it in a temp directory. That is deliberate: during Phase 2, fixture
capture was pointed at the Redis already running on 6379 and a `FLUSHDB` destroyed its
contents. Verification needs a server it is safe to write to, so the tooling now supplies
one rather than leaving the choice to whoever is at the keyboard.

The reference used is **Redis 6.0.16**; where later Redis versions changed wording, that is
recorded in [`docs/protocol.md`](docs/protocol.md).

## 🚧 Known limitations (today)

- Pub/sub and blocking commands are Phase 9–10. `SUBSCRIBE`, `BLPOP` and friends answer
  `unknown command`.
- `ZADD` takes no options (`NX`, `XX`, `CH`, `INCR`); `EXPIRE` takes none either
  (`NX`/`GT`/`LT` are Redis 7); `LPOP key count` is refused, matching the reference
  server's 6.0 arity. `GETDEL`/`GETEX` are absent — Redis 6.2 commands the reference
  cannot validate.
- `SPOP` and `SRANDMEMBER` are O(n) where Redis is O(1); see
  [`docs/data-structures.md`](docs/data-structures.md) §5.
- The `SCAN` cursor is a tombstoned slot array, **not** Redis' reverse-binary bucket
  iteration — that algorithm does not port to a JS `Map`. Guarantees match; cursor values
  do not, and are not portable between the two servers. See
  [`docs/scanning.md`](docs/scanning.md).
- `INCRBYFLOAT` differs from Redis in the final digits, because Redis accumulates in
  80-bit long double and JavaScript has only the 64-bit double. Documented, not hidden.
- `EXPIRE` with an absurd timeout deletes the key rather than rejecting it — the
  reference server's int64 overflow, reproduced deliberately. See
  [`docs/expiration.md`](docs/expiration.md) §5.
- Transactions have **no rollback**, exactly as in Redis: a command that fails at runtime
  does not undo the ones before it. See [`docs/transactions.md`](docs/transactions.md).
- `REDIS_PASSWORD` is validated and reported but not enforced; the executor's auth hook
  is present and deliberately inactive until `AUTH` exists in Phase 11.
- No persistence, so nothing survives a restart (Phase 12–14). 💾
- No management API and no dashboard (Phase 18+).
- RESP3 and `HELLO` are not implemented; the encoder refuses any version other than 2.
- `COMMAND` is not implemented, so interactive `redis-cli` cannot build its completion
  table.

## 🗺️ Roadmap

32 phases, phase-by-phase status: [`docs/roadmap.md`](docs/roadmap.md).

| Stage                    | Phases | Status         |
| ------------------------ | ------ | -------------- |
| 🧱 Foundation            | 1–3    | ✅ complete    |
| 🧮 Data structures       | 4–6    | ✅ complete    |
| 🧷 Semantics             | 7–11   | 🚧 in progress |
| 💾 Durability            | 12–14  | 📅 planned     |
| 📏 Resource management   | 15–17  | 📅 planned     |
| 📡 Observability surface | 18–19  | 📅 planned     |
| 🎛️ MyRedis Studio        | 20–27  | 📅 planned     |
| 🛡️ Hardening             | 28–32  | 📅 planned     |

Each phase ends the same way: architecture explained, code written, tests passing,
behaviour verified against real Redis, documentation updated. Nothing is marked done
until its tests run green. 🟢

## 📚 Documentation

- [`docs/architecture.md`](docs/architecture.md) — 🏗️ layers, data flow, design decisions
- [`docs/commands.md`](docs/commands.md) — 📖 command reference, generated from the registry
- [`docs/data-structures.md`](docs/data-structures.md) — 🧮 what backs each type, and what it costs
- [`docs/expiration.md`](docs/expiration.md) — ⏳ lazy and active expiry, and the heap index
- [`docs/scanning.md`](docs/scanning.md) — 🔁 the `SCAN` cursor design, and why it is not Redis'
- [`docs/authentication.md`](docs/authentication.md) — `AUTH`, and the gate every command passes
- [`docs/persistence.md`](docs/persistence.md) — RDB snapshots, and why real Redis can read them
- [`docs/blocking.md`](docs/blocking.md) — how `BLPOP` waits without blocking anything
- [`docs/pubsub.md`](docs/pubsub.md) — channels, patterns, and subscriber mode
- [`docs/transactions.md`](docs/transactions.md) — 🧷 `MULTI`/`EXEC`, and exactly what breaks a `WATCH`
- [`docs/protocol.md`](docs/protocol.md) — 🔌 RESP notes, error catalogue, reference verification
- [`docs/roadmap.md`](docs/roadmap.md) — 🗺️ the 32 phases and what each delivers
- [`docs/contributing.md`](docs/contributing.md) — 🤝 local setup and conventions

Documents for persistence, pub/sub and performance arrive with the phases that implement
them.

## 📄 License

MIT
