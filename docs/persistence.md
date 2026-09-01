# Persistence: RDB snapshots

`SAVE`, `BGSAVE`, `LASTSAVE`, and a binary format real Redis can read.

---

## 1. The goal, and why it is that one

**A real Redis 6.0 loads a MyRedis snapshot and every value comes back exactly as it
went in.**

Not "the bytes match what Redis would have written". Byte identity would additionally
require matching every encoding heuristic — when a hash becomes a ziplist, when a set
becomes an intset, when a string is worth compressing — and each of those is a place two
correct implementations can differ while both remain correct. Chasing it would make the
tests fragile and the code full of thresholds copied for no reason.

Round-tripping the _data_ is the property worth having, and unlike byte identity it can
be checked by the only witness that counts: the other implementation.

### Why a self-written reader would prove nothing

This is the first phase where the output is a **binary format** rather than a reply, and
that changes what verification means. Every earlier harness compared MyRedis against
Redis directly. A snapshot cannot be compared that way — so the temptation is to write a
reader and check the writer against it.

That proves nothing. A reader and a writer built from the same misunderstanding agree
with each other perfectly. So `pnpm verify:rdb` does this instead:

```
MyRedis  →  dump.rdb  →  real Redis 6.0  →  read every key back  →  compare
```

80 values, covering every branch of the encoder. If real Redis can read it, it is right.

## 2. The format, as MyRedis writes it

```
REDIS0009                       magic, then a four-digit version
FA redis-ver myredis-6.0        aux fields
FA redis-bits 64
FE <db>                         for each non-empty database
FB <keys> <expires>               a sizing hint for the loader
[FC <expiry ms>]                  per key, only when it has one
<type> <key> <value>
...
FF                              end of the keyspace
<crc64>                         eight bytes, little-endian
```

Version **9** is what Redis 6.0 writes, and claiming anything else would be a mistake in
both directions: a loader refuses a version it does not know, so inventing one makes the
file unreadable for no gain.

`redis-ver` says `myredis-6.0` rather than `6.0.16`. Redis only ever reads that field
back out for `INFO`, so a distinct value is safe — and it means a MyRedis snapshot is
identifiable in a directory full of them, instead of quietly claiming to be something it
is not.

### Length prefixes

Four widths, chosen by size, with the discriminator in the top two bits:

| First byte           | Meaning                                  |
| -------------------- | ---------------------------------------- |
| `00xxxxxx`           | 6-bit length, 0–63                       |
| `01xxxxxx yyyyyyyy`  | 14-bit length, **big-endian**            |
| `10000000` + 4 bytes | 32-bit length, big-endian                |
| `10000001` + 8 bytes | 64-bit length                            |
| `11xxxxxx`           | not a length — a special string encoding |

The 14- and 32-bit forms are big-endian while every other multi-byte field in the format
is little-endian. That is RDB's inconsistency, faithfully reproduced.

### The integer string encoding, and its guard

A short decimal integer is stored as `C0`/`C1`/`C2` plus one, two or four bytes — but
only when the integer **renders back to exactly the same string**:

| Value                 | Stored as  | Why                              |
| --------------------- | ---------- | -------------------------------- |
| `42`                  | `C0 2A`    | round-trips                      |
| `-30000`              | `C1 D0 8A` | round-trips                      |
| `007`                 | raw bytes  | would come back as `7`           |
| `+7`, `-0`, `" 7"`    | raw bytes  | likewise                         |
| `9223372036854775807` | raw bytes  | RDB has no int64 string encoding |

Skipping that check produces a file that loads perfectly and holds the wrong value,
which is the worst failure this format can have. Redis makes the same check for the same
reason.

### Types

| MyRedis type | RDB type              | Shape                                      |
| ------------ | --------------------- | ------------------------------------------ |
| string       | `0` `STRING`          | one string                                 |
| set          | `2` `SET`             | count, then members                        |
| hash         | `4` `HASH`            | count, then field/value pairs              |
| sorted set   | `5` `ZSET_2`          | count, then member and a **binary** double |
| list         | `14` `LIST_QUICKLIST` | count of nodes, each a ziplist             |

`ZSET_2` storing the score as eight raw bytes rather than as text sidesteps the `%.17g`
question entirely, and with it every rounding difference between a JavaScript double and
Redis' long double. `inf`, `-inf` and `1e-300` all survive exactly.

### The list problem

Four of the five types have a plain encoding a 6.0 loader reads directly. Lists do not.

`RDB_TYPE_LIST` — a count and then the elements, which is what MyRedis' lists actually
are — was **removed from `rdbLoadObject`** when quicklists replaced linked lists. A file
using it is not "old format", it is corrupt as far as 6.0 is concerned.

So a list goes out as a quicklist, and `ziplist.js` exists solely to build the nodes:

```
<zlbytes uint32 LE>   total size, this field included
<zltail  uint32 LE>   offset of the last entry
<zllen   uint16 LE>   entry count
<entry>...            each: <prevlen> <encoding> <data>
<0xFF>
```

`prevlen` is the field most easily got wrong — one byte below 254, otherwise `0xFE` plus
a 32-bit length — and it is what makes a ziplist walkable backwards. The builder emits
only string entries, never the integer forms; both are valid, so the difference is a few
bytes per numeric element and one fewer set of heuristics to keep in step.

Nodes are capped at 128 entries, Redis' `list-max-ziplist-size` default. One enormous
node would be a valid file that hands the loader a quicklist it immediately wants to
split.

### The checksum

CRC-64/Jones, reflected, initial value zero. Redis refuses a file whose trailer does not
match, so this is load-bearing rather than decorative.

JavaScript has no 64-bit integer arithmetic outside `BigInt`, and a `BigInt` operation
per byte would make checksumming the slowest part of saving. The table is built once
with `BigInt` — 2048 operations at module load — and stored as two `Uint32Array`s, after
which the loop touches nothing but 32-bit integers.

It was verified before anything else was written, by recomputing the trailer of a real
Redis snapshot and comparing: `fa1c71ea2cb40531`, matching byte for byte.

## 3. Reaching disk without ever being half-written

The obvious implementation — open the real file, write, close — has a window in which
`dump.rdb` is a truncated snapshot, and the good one is already gone. So:

```
1. write   temp-<pid>-<n>.rdb
2. fsync   the file
3. rename  onto dump.rdb          atomic within a filesystem
4. fsync   the directory
```

Step 3 buys the property: POSIX `rename` over an existing path either happens or does
not, so a reader sees the old snapshot or the new one and never a mixture. Steps 2 and 4
are what make that survive a power cut rather than only a process crash — without the
directory fsync, the rename itself can still be in a cache and the file can come back
under its temporary name.

The directory fsync is best-effort: some platforms refuse to open a directory for it, and
failing the whole save over that would trade a real snapshot for a theoretical one.

A test makes the data directory read-only mid-save and asserts the previous snapshot is
untouched, because a successful save looks the same however carelessly it was written.

## 4. `BGSAVE` without `fork`

Redis' `BGSAVE` forks. The child inherits a copy-on-write view of memory and writes the
file at its leisure while the parent keeps serving; the snapshot is consistent because
the child's pages stop changing the moment it exists.

Node has no usable equivalent. `child_process.fork` starts a **new V8 isolate with no
shared heap** — the name is borrowed, the mechanism is not — and a worker thread would
need the dataset structure-cloned across, which costs as much as serialising it.

So MyRedis splits the work where the split is actually useful:

| Step                    |              |                                     |
| ----------------------- | ------------ | ----------------------------------- |
| serialise to a `Buffer` | synchronous  | blocks, and is therefore consistent |
| write, fsync, rename    | asynchronous | the slow part, off the event loop   |

The snapshot is still a true point-in-time image: serialisation runs to completion in one
turn of the event loop, so nothing can interleave. An integration test proves it — a
`SET` issued the moment `BGSAVE` replies does not appear in that file.

### What that costs, measured

The difference from `fork` is _where the pause is_. Redis pauses for the fork itself,
then pays scattered copy-on-write faults while the child runs. MyRedis pauses for the
serialisation, and nothing else:

| Dataset                    | Snapshot | Pause  |
| -------------------------- | -------- | ------ |
| 10,000 string keys         | 0.2 MB   | 16 ms  |
| 100,000 string keys        | 2.2 MB   | 92 ms  |
| 500,000 string keys        | 11.7 MB  | 432 ms |
| 20,000 three-element lists | 0.6 MB   | 29 ms  |

About 0.9µs per key once warm. Half a million keys is therefore a **432ms stall**, which
is a great deal worse than a fork on the same data and is the honest cost of the
approach. It is bounded and predictable, which a copy-on-write storm is not — but it is
not a fork, and pretending otherwise would be the kind of claim §79 rules out.

`SAVE` blocks for both halves, which is what `SAVE` means on the reference too, and is
why nobody should call it on a large dataset in production. It is deliberately
synchronous here: making it async would serve other clients during a `SAVE` — nicer, and
a divergence from the one property the command is defined by.

## 5. Command behaviour

| Command           | Reply                        | Notes                                                                |
| ----------------- | ---------------------------- | -------------------------------------------------------------------- |
| `SAVE`            | `+OK`                        | blocks; arity 1, so `SAVE extra` is an arity error                   |
| `BGSAVE`          | `+Background saving started` | arity -1                                                             |
| `BGSAVE SCHEDULE` | the same                     | `SCHEDULE` exists to defer around a running fork; there is none here |
| `BGSAVE BOGUS`    | `ERR syntax error`           | validated anyway, so a typo is not silently accepted                 |
| `LASTSAVE`        | unix time in **seconds**     | the one timestamp in the protocol that is not milliseconds           |

All three carry `admin`, Redis' marker for "an operator ran this". Nothing enforces it
yet; ACL categories are Phase 30.

A key that has already expired is **left out of the file**. Redis writes it and lets the
loader drop it, which reaches the same place; not writing it keeps a snapshot from ever
containing something a client could not have read a moment before it was taken.

### `rdb_changes_since_last_save`, approximately

Redis increments `server.dirty` by the number of _elements_ a command touched, so
`SADD k a b c` adds three. MyRedis counts one per changed **key**, because that is what
the keyspace hook reports. The number exists to answer "is a save worth taking", which
both do equally well — but they are not the same number, so it is written down rather
than presented as identical.

## 6. What is not here

- **No automatic save points.** `save 900 1` needs a periodic check, and Phase 13 brings
  a persistence cron for AOF fsync anyway. Building one now for a single user and
  extending it next phase is worse than building it once, in the phase where it has two.
- **No loading.** Phase 14 is startup recovery, and it is a bigger job than writing: a
  loader has to read every encoding Redis _writes_, which means ziplist, intset, zipmap,
  quicklist and LZF decompression.
- **No LZF compression on write.** Compression is optional per string — a loader looks
  at the encoding byte — so omitting it makes files larger and never invalid.
- **No `DEBUG RELOAD`**, no `SHUTDOWN [NOSAVE]`, no replication use of RDB.

## 7. How this is tested

| Layer                                            | What it covers                                                                                                                                      |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/unit/persistence/rdb-format.test.js` (25) | each encoding alone: the CRC check value, all four length widths, the integer round-trip guard, ziplist bytes taken from a real dump                |
| `tests/unit/persistence/snapshot.test.js` (15)   | file structure, per-type dispatch, expiry placement, and the crash-safe write — including a read-only directory leaving the old snapshot intact     |
| `tests/integration/persistence.test.js` (13)     | over a socket: `SAVE` producing a file, `BGSAVE` not blocking the next command, a write after `BGSAVE` not appearing in it, no temporary files left |
| `pnpm verify:rdb` (80)                           | **real Redis 6.0 reads the file** and every value is compared                                                                                       |

The unit tests exist because `verify:rdb` fails as "the data came back wrong", with no
clue whether the length prefix, the checksum or the ziplist was at fault.

`verify:rdb` runs last in `pnpm verify`, because it restarts the reference server from
MyRedis' snapshot and then puts a clean one back.
