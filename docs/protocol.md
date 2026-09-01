# Protocol

How MyRedis speaks to clients, what is implemented, and how each byte was verified.

---

## 1. Reference implementation

MyRedis is validated against a live **Redis 6.0.16**, not against documentation or
recollection. Where a wire string appears in this document, it was captured from that server
over a raw socket.

```bash
pnpm reference:start      # disposable instance on 6390, persistence disabled
pnpm verify:reference --verbose
pnpm reference:stop
```

Current result: **62/62 protocol cases byte-identical.**

The reference instance runs on a non-default port, with `--save ''`, `--appendonly no` and
its own temp `--dir`. That is not fussiness: during Phase 2, fixture capture was pointed at
the Redis already running on the default port and a `FLUSHDB` destroyed its contents.
Verification needs a server that is safe to write to, so the tooling now provides one.

Where a later Redis release changed wording, both are noted below and MyRedis follows the
verified reference.

## 2. What is implemented

| Feature                                     | Status                  |
| ------------------------------------------- | ----------------------- |
| Inline commands (`PING\r\n`)                | implemented             |
| Inline quoting (`sdssplitargs` semantics)   | implemented             |
| RESP arrays / multibulk **requests**        | implemented             |
| Simple strings (`+OK`)                      | implemented             |
| Errors (`-ERR …`)                           | implemented             |
| Integers (`:n`)                             | implemented             |
| Bulk strings (`$n…`), including `$0`        | implemented             |
| Null bulk (`$-1`) and null array (`*-1`)    | implemented             |
| Arrays (`*n`), nested, mixed-kind           | implemented             |
| Maps and sets (flattened to RESP2 arrays)   | implemented             |
| Doubles (bulk-string form, `ZSCORE` shaped) | implemented             |
| RESP3 / `HELLO`                             | not implemented, see §9 |

**`redis-cli` works.** Ten commands are implemented — see
[`commands.md`](commands.md), which is generated from the registry. Everything else answers
`unknown command`.

```bash
$ redis-cli -p 6379 set user:1 Mubazar
OK
$ redis-cli -p 6379 get user:1
"Mubazar"
```

## 3. Request framing

**A TCP segment boundary has no relationship to a protocol message boundary.** One `data`
event may carry half a command or six commands. `RespRequestParser` is therefore a state
machine that resumes wherever it left off:

```
COMMAND_START ──*──▶ MULTIBULK_COUNT ──▶ BULK_HEADER ──▶ BULK_BODY ──┐
      │                                       ▲                       │
      └──anything else──▶ INLINE              └───more arguments───────┘
```

Only `*` opens array mode. Every other first byte — including `$`, `+` and `:` — is an
inline command, which is why the reference server answers `$4\r\nPING\r\n` with
`unknown command \`$4\``.

### Why a state machine and not "re-parse from the start"

The tempting shortcut is to buffer everything and retry the parse on each chunk. That is
**O(n²)** in the size of a value: a 512 MiB bulk string delivered in 64 KiB packets would be
re-scanned about 8000 times. The parser instead remembers how many arguments remain and how
long the current body is, so every byte is examined once.

The buffer underneath (`ByteBuffer`) has the same concern. `Buffer.concat([leftover, chunk])`
per read would copy roughly 2 TiB for that same 512 MiB value. It keeps one allocation with
read and write cursors, compacting when the consumed prefix leaves room and doubling only
when it does not — amortised O(1) per byte.

Verified in the suite: single-byte delivery of both inline and array commands, a split
between `\r` and `\n`, a split inside a body, a split between a body and its terminator, a
4 MiB value reassembled from 64 KiB chunks, and a 1000-command pipeline.

### Bounded buffering

`REDIS_MAX_INLINE_REQUEST` (64 KiB, matching Redis' `PROTO_INLINE_MAX_SIZE`) caps how much
**unterminated** input may accumulate. A client that never sends a line ending cannot make
the server buffer without limit.

Note precisely what that does _not_ mean: a complete line longer than the limit is accepted.
The reference server checks the size only on the "no line ending yet" path, and MyRedis
matches — it echoes a 70 KB inline argument happily. Phase 1 was stricter here and therefore
wrong; the differential harness caught it.

One constant, three error messages, one per parser state:

| Parser state     | Message                      |
| ---------------- | ---------------------------- |
| inline line      | `too big inline request`     |
| `*<count>` line  | `too big mbulk count string` |
| `$<length>` line | `too big bulk count string`  |

## 4. Inline argument quoting

Ported from Redis' `sdssplitargs`. The subtle parts were **found by differential testing**,
not derived.

A quote is a **state switch, not a delimiter**. It may open part-way through a token:

| Input                | Result                    | Why                                                           |
| -------------------- | ------------------------- | ------------------------------------------------------------- |
| `ECHO "hello world"` | `["ECHO", "hello world"]` | quoted argument keeps its space                               |
| `ECHO a"b c" d`      | `["ECHO", "ab c", "d"]`   | the quote opens mid-token; both parts are one argument        |
| `ECHO a"b`           | **error**                 | quote opens mid-token, line ends while still inside it        |
| `ECHO "a"b`          | **error**                 | a closing quote must be followed by whitespace or end of line |
| `ECHO ""`            | `["ECHO", ""]`            | empty argument, not a missing one                             |

Escapes inside **double** quotes: `\n \r \t \b \a \\ \"` and `\xHH`. An unrecognised escape
yields the escaped character literally, so `"a\qb"` is `aqb`, and a malformed hex escape
degrades the same way: `"\xzz"` is `xzz`.

Inside **single** quotes only `\'` is an escape; everything else is literal, so `'a\nb'` is
the six characters `a\nb`.

Both `\r\n` and a bare `\n` terminate an inline command — `nc` sends LF, most clients send
CRLF. Blank lines are ignored.

## 5. Length prefixes count bytes

```
PING héllo   →   $6\r\nhéllo\r\n
```

`héllo` is five characters and six bytes. A `String#length` prefix would emit `$5` and
desynchronise every subsequent reply on that connection. Asserted on raw bytes in both the
unit and integration suites, and again through `redis-cli`, whose own parser fails hard on a
bad prefix rather than tolerating it.

Everything on the request path is a `Buffer` from socket to argument list. Command _names_
are decoded as `latin1` — a straight byte-to-code-point mapping that cannot throw or lose
information — and values are never decoded at all. A `SET` of `0xff 0xfe 0x80` round-trips
those exact bytes.

## 6. Request error catalogue

Each row is byte-verified against the reference server. `\r\n` is omitted for readability.
All of these are **fatal to the connection**: once framing is lost, there is no way to find
where the next command begins.

### Array framing

| Wire                                              | Trigger                                                               |
| ------------------------------------------------- | --------------------------------------------------------------------- |
| `-ERR Protocol error: invalid multibulk length`   | `*abc`, `*`, `*1048577`, or a count beyond exact integer range        |
| `-ERR Protocol error: invalid bulk length`        | `$abc`, `$`, `$-1`, or `$536870913`                                   |
| `-ERR Protocol error: expected '$', got 'X'`      | any marker other than `$` where an argument header belongs            |
| `-ERR Protocol error: too big mbulk count string` | unterminated `*<count>` line                                          |
| `-ERR Protocol error: too big bulk count string`  | unterminated `$<length>` line, **or** unterminated junk in that state |

Two boundaries, both confirmed rather than assumed:

- array count: `1048576` accepted, `1048577` rejected
- bulk length: `536870912` (512 MiB) accepted, `536870913` rejected

And one ordering detail that matters: in the argument-header state the parser looks for the
line ending **before** it checks the `$` marker. That is why unterminated junk there reports
`too big bulk count string` rather than `expected '$'`.

### Inline framing

| Wire                                                | Trigger                  |
| --------------------------------------------------- | ------------------------ |
| `-ERR Protocol error: unbalanced quotes in request` | bad inline quoting       |
| `-ERR Protocol error: too big inline request`       | unterminated inline line |

### Deliberate leniencies

Two places where the reference server is laxer than the specification, and MyRedis matches
it rather than being stricter — a visible behavioural difference would be worse than the
leniency, and the input is already bounded by the length limits:

| Input                          | Reference behaviour                                                                                                        |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `*0\r\n`, `*-1\r\n`, `*-5\r\n` | ignored; the stream continues, so `*-1\r\nPING\r\n` answers `+PONG`                                                        |
| `*1\r\n$4\r\nPINGXX\r\n`       | the two bytes after a body are **skipped, not validated**; `PING` runs and the stray `\r\n` is read as a blank inline line |
| `*1\r\n$4\r\nPING\r\r\n`       | same: doubled CR is skipped                                                                                                |
| `QUIT extra`                   | extra arguments ignored, `+OK` returned                                                                                    |

## 7. Reply catalogue

Captured from the reference server so the encoder is checked against real bytes rather than
against its own assumptions.

| Command (on the reference) | Reply bytes                       | Encoder call                         |
| -------------------------- | --------------------------------- | ------------------------------------ |
| `SET k v`                  | `+OK`                             | `SHARED.ok`                          |
| `TYPE k`                   | `+string`                         | `status('string')`                   |
| `GET k`                    | `$1\r\nv`                         | `bulk('v')`                          |
| `GET missing`              | `$-1`                             | `nil()`                              |
| `GET k` where `k` is `""`  | `$0\r\n`                          | `bulk('')` → `SHARED.emptyBulk`      |
| `EXISTS missing`           | `:0`                              | `integer(0)`                         |
| `TTL k` (no expiry)        | `:-1`                             | `integer(-1)`                        |
| `INCRBY counter 1000`      | `:1001`                           | `integer(1001)`                      |
| `LRANGE nolist 0 -1`       | `*0`                              | `arrayOf([])`                        |
| `LRANGE l 0 -1`            | `*2\r\n$1\r\na\r\n$1\r\nb`        | `array([bulk('a'), bulk('b')])`      |
| `HGETALL h`                | `*4\r\n$2\r\nf1\r\n$2\r\nv1\r\n…` | `map([[bulk('f1'), bulk('v1')], …])` |
| `ZSCORE z one` (score 1.5) | `$3\r\n1.5`                       | `double(1.5)`                        |
| `ZSCORE z two` (score 1)   | `$1\r\n1`                         | `double(1)`                          |

Three things a careless implementation conflates, and which the tests keep apart:

- **`$-1`** — a missing value (`GET` on an absent key)
- **`$0\r\n\r\n`** — a present but empty value
- **`*-1`** — a null array (`EXEC` after a broken `WATCH`), distinct from `*0`

Note also that a `ZSCORE` of `1` renders as `"1"`, not `"1.0"`.

Simple strings and errors carry no length prefix, so MyRedis refuses to encode one
containing CR or LF. That can only be a server bug, and silently escaping it would hide the
defect while corrupting the stream.

## 8. Error handling and pipelining

Redis answers a failed command and **keeps going**. Given `WRONGCMD\r\nPING\r\n` in one
packet, both replies arrive:

```
-ERR unknown command `WRONGCMD`, with args beginning with: \r\n+PONG\r\n
```

MyRedis matches this. It did not at first — the Phase 1 implementation let a command error
propagate out of the read loop, discarding everything pipelined behind it and leaving the
client waiting for replies that had been thrown away. There is now a named regression test.

The rule: **command errors reply and continue; framing errors reply and close.**

`QUIT` is the one command that must stop the drain loop mid-pipeline, which is why the
parser exposes `next()` rather than returning an array of everything it could decode.

A related detail, measured rather than assumed: a rejected command is **not counted** as
processed. On the reference server, sending an unknown command and an arity error between two
`INFO` calls moved `total_commands_processed` by 1 — the `INFO` itself — because Redis
increments the counter inside `call()`, which unknown and mis-arity commands never reach.
MyRedis matches, and `INFO stats` in Phase 17 inherits the same semantics.

## 9. RESP3

Not implemented. `RespEncoder` takes a `protocolVersion` and refuses anything but 2, rather
than accepting 3 and silently emitting RESP2.

The preparation is structural, not decorative: every rendering that would differ under RESP3
already goes through one named method, so the change is contained.

| Value   | RESP2 (today)    | RESP3       |
| ------- | ---------------- | ----------- |
| null    | `$-1` / `*-1`    | `_`         |
| boolean | `:0` / `:1`      | `#f` / `#t` |
| double  | bulk string      | `,1.5`      |
| map     | flat `*2n` array | `%n`        |
| set     | `*n` array       | `~n`        |

Requests need no work at all: a RESP3 client still _sends_ multibulk arrays. Only replies
differ, plus the `HELLO` handshake that negotiates the version.

## 10. Differences from real Redis

Tracked honestly, per project rule §79.

| Difference                                                                                            | Status                                                                                |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 92 commands implemented; see [`commands.md`](commands.md)                                             | Phase 13+                                                                             |
| `ZADD` takes no options (`NX`/`XX`/`CH`/`INCR`)                                                       | later                                                                                 |
| `LPOP key count` is refused, matching the 6.0 arity; it is a 6.2 addition                             | later                                                                                 |
| `GETDEL` and `GETEX` are absent — 6.2 commands the reference cannot validate                          | later                                                                                 |
| `INCRBYFLOAT` differs in the final digits: Redis uses 80-bit long double, JS has a 64-bit double      | inherent, documented                                                                  |
| `SPOP`/`SRANDMEMBER` are O(n) where Redis is O(1)                                                     | Phase 29 measures before changing it                                                  |
| `EXPIRE` takes no `NX`/`XX`/`GT`/`LT` options                                                         | Redis 7 additions                                                                     |
| `EXPIRE` with an overflowing timeout deletes the key instead of rejecting it                          | the reference 6.0 behaviour, reproduced; see [`expiration.md`](expiration.md) §5      |
| `FLUSHDB`/`FLUSHALL` accept `ASYNC` but perform it synchronously                                      | no lazy-free thread; latency only                                                     |
| No `COMMAND`, so interactive `redis-cli` cannot build its completion table                            | Phase 18                                                                              |
| `WRONGPASS` follows 6.0.16 wording, not the 6.2+ "or user is disabled"                                | deliberate; see §11                                                                   |
| A NUL byte inside an inline command is data; Redis' C string handling truncates at it                 | deliberate, documented                                                                |
| `KEYS` is absent — the unbounded keyspace walk `SCAN` exists to replace                               | deliberate; see [`scanning.md`](scanning.md) §1                                       |
| `SCAN` with a cursor the server never issued reports completion; Redis masks it into its bucket space | deliberate; see [`scanning.md`](scanning.md) §9                                       |
| `SCAN` cursor values and page boundaries differ from Redis' — both are implementation details         | inherent; `verify:scan` compares complete iterations instead                          |
| `SELECT` inside `MULTI` leaves the connection on the new database after `EXEC`                        | the reference behaviour, reproduced; see [`transactions.md`](transactions.md) §8      |
| `BRPOPLPUSH` is absent; `BLPOP` and `BRPOP` are implemented                                           | later                                                                                 |
| `BLPOP k 0.001` waits 1ms; the reference waits forever                                                | 80-bit long double rounding; see [`blocking.md`](blocking.md) §5                      |
| a blocking timeout fires on its own timer, not on the `hz` cron                                       | tighter than the reference, deliberately                                              |
| No ACL: `AUTH` knows one user, `default`                                                              | the two-argument form is still exact; see [`authentication.md`](authentication.md) §3 |
| No `CONFIG SET requirepass` — the password is a startup option                                        | `CONFIG` arrives in Phase 18                                                          |
| No automatic save points (`save 900 1`) — snapshots are on demand                                     | Phase 13, with the AOF cron                                                           |
| RDB is written but never read; a snapshot does not survive a restart yet                              | Phase 14                                                                              |
| Snapshots are never LZF-compressed                                                                    | optional per string; larger files, never invalid                                      |
| `BGSAVE` blocks for serialisation instead of forking                                                  | Node has no `fork`; measured in [`persistence.md`](persistence.md) §4                 |
| `RESET` is absent — a 6.2 command the reference cannot validate                                       | later                                                                                 |
| No `HELLO`, no RESP3                                                                                  | later phase                                                                           |
| Shutdown sends `-ERR server is shutting down`; Redis sends nothing                                    | MyRedis addition                                                                      |

### On the remaining option gaps

`SET`'s options landed in Phase 4: `NX`, `XX`, `EX`, `PX` and `KEEPTTL` all work and
are differentially verified. What is still missing is listed in the table above, and
the rule behind each omission is the same: **refuse rather than pretend.** `ZADD NX`
would be easy to accept and ignore, and a client relying on it would then silently
overwrite scores it meant to protect.

Verified reference behaviours that MyRedis _does_ match, and that are easy to get wrong:

| Behaviour                                          | Reference                                                               |
| -------------------------------------------------- | ----------------------------------------------------------------------- |
| `SET` on a key holding a list                      | `+OK` — it overwrites, it does **not** raise `WRONGTYPE`                |
| `SET` on a key with a TTL                          | clears the TTL; `TTL` then answers `-1`                                 |
| `EXISTS x x x` on one existing key                 | `3` — duplicates count separately                                       |
| `SELECT abc`                                       | `ERR invalid DB index`, _not_ `value is not an integer or out of range` |
| `SELECT 16` / `SELECT -1`                          | `ERR DB index is out of range`                                          |
| `FLUSHDB SYNC`                                     | `ERR syntax error` — `SYNC` was not accepted until Redis 6.2            |
| `TTL` on a missing key                             | `-2`; on a key with no expiry, `-1`                                     |
| `GET` on a key holding `""`                        | `$0\r\n\r\n`, distinct from `$-1`                                       |
| `DBSIZE` with a logically expired key              | still counts it, until something collects it                            |
| `SCAN 00`, `SCAN -1`, `SCAN ""`                    | all accepted — the cursor uses `strtoul`, not the usual integer parser  |
| `SCAN " 0"`, `SCAN 0x10`                           | `ERR invalid cursor` — its own message                                  |
| `SCAN 0 COUNT 0`                                   | `ERR syntax error`, while `COUNT abc` is the integer error              |
| `HSCAN missing 0 BOGUS`                            | succeeds — a missing key short-circuits before options are validated    |
| `HSCAN str 0 COUNT abc`                            | `WRONGTYPE` — the type check precedes option parsing                    |
| `SSCAN key 0 TYPE set`                             | `ERR syntax error` — `TYPE` belongs to `SCAN` alone                     |
| `SCAN 0 MATCH *` with a key named `""`             | returns it; `MATCH **` does not — see [`scanning.md`](scanning.md) §7   |
| `SCAN` past a logically expired key                | filters **and** collects it, so `DBSIZE` drops across the scan          |
| `EXEC extra`                                       | `EXECABORT …because of: <reason>` — even with no transaction open       |
| `MULTI extra`                                      | an ordinary arity error, unlike `EXEC`                                  |
| a runtime error inside `EXEC`                      | one element of the reply array; the rest of the transaction still runs  |
| `SADD k a` where `a` is already present            | does **not** break a `WATCH` — nothing changed                          |
| `HSET k f v` with an identical value               | **does** break one — `HSET` signals unconditionally                     |
| `LTRIM k 0 -1`, `LSET k 0 <same value>`            | likewise unconditional                                                  |
| `PERSIST` on a key with no TTL                     | answers `0` and breaks no watch                                         |
| `FLUSHDB` while watching a key that does not exist | leaves the watch intact                                                 |
| `PING` on a subscriber connection                  | a two-element array with a lower-case `pong`, not `+PONG`               |
| `PUBLISH`/`PUBSUB` on a subscriber connection      | refused, despite both carrying the `pubsub` flag                        |
| dropping the last channel while holding a pattern  | still in subscriber mode                                                |
| `UNSUBSCRIBE` with nothing subscribed              | one frame carrying a **nil** channel name                               |
| `PUBSUB NUMPAT`                                    | counts pattern _subscriptions_: two clients on one pattern give 2       |
| `PUBSUB NUMPAT extra`                              | `Unknown subcommand …`, not an arity error                              |
| `SELECT` and pub/sub                               | unrelated: a subscriber on db 0 hears a publish from db 7               |
| `BLPOP k 0`                                        | waits **indefinitely**; zero is the sentinel, not "give up now"         |
| `BLPOP k inf`, `BLPOP k 1e300`                     | `timeout is negative` — the cast to `long long` overflows               |
| `BLPOP k 0.0009`, `BLPOP k -0.0009`                | wait indefinitely: truncated to 0 before the sign is read               |
| `BLPOP missing str 0`                              | `WRONGTYPE` — the key scan does not stop at the first miss              |
| `BLPOP` inside `EXEC`                              | `*-1` immediately; blocking there would deadlock                        |
| a waiter and a pushing transaction                 | served after `EXEC`, so an `LRANGE` inside sees both elements           |
| `AUTH default anything` with **no** password set   | `+OK` — the default user carries `nopass`                               |
| `AUTH anything` with no password set               | the long "no password configured" error, not `+OK`                      |
| a wrong password, a wrong user, a missing user     | one identical `WRONGPASS`, so users cannot be enumerated                |
| a failed `AUTH` after a successful one             | still authenticated                                                     |
| `GET` with no argument, unauthenticated            | the arity error — lookup and arity precede the auth check               |
| `QUIT` unauthenticated                             | `+OK`; it never reaches the command table                               |
| `PING` unauthenticated                             | `NOAUTH` — `PING` is **not** exempt                                     |
| a watched key past its TTL that nothing collected  | `EXEC` still aborts — it tests expiry itself                            |

## 11. Version notes

- **`WRONGPASS`** — 6.0.16 says `invalid username-password pair`; 6.2 extended it to
  `…pair or user is disabled.`. MyRedis follows the verified reference. Changing it is one
  line in `packages/shared/src/errors/auth.js` plus its test.
- **`invalid expire time`** — the reference (6.0.16) says `invalid expire time in set`:
  no quotes, no trailing "command". Redis 7 uses `invalid expire time in 'set' command`.
  Phase 1 shipped the Redis 7 form _and listed it as verified_, which it never had been;
  Phase 4 corrected it once `SET`'s options finally exercised the string against a live
  server. Recorded here rather than quietly fixed, because the mistake was in the
  process, not just the string.
- **Unknown command** — the identifiers are wrapped in **backticks**. Single quotes were used
  before Redis 6.0; an implementation written from memory gets this wrong, and this one did
  until the differential harness said otherwise.

## 12. Reproducing the verification

```bash
pnpm reference:start
pnpm verify:reference --verbose
pnpm reference:stop

# poke either server by hand; escapes are shown so a bad prefix is visible
node scripts/tcp-probe.mjs --port 6379 'ECHO "a"b'
```
