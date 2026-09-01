# Data structures

What backs each Redis value type in MyRedis, why that structure was chosen, and what
it costs. Every complexity claim here is also recorded on the command itself, so
`docs/commands.md` and this page cannot disagree.

---

## 1. The map

| Redis type  | MyRedis structure                                | Module                          |
| ----------- | ------------------------------------------------ | ------------------------------- |
| string      | `Buffer`                                         | —                               |
| list        | `RedisList` over a `Deque` (ring buffer)         | `deque.js`, `redis-list.js`     |
| set         | `RedisSet` over a native `Set` of latin1 members | `redis-set.js`                  |
| hash        | `RedisHash` over a native `Map` of latin1 fields | `redis-hash.js`                 |
| sorted set  | `SortedSet` = `SkipList` + score `Map`           | `skip-list.js`, `sorted-set.js` |
| scan cursor | `ScanIndex`: a tombstoned slot array             | `scan-index.js`                 |

These live in `packages/data-structures`, deliberately apart from `@myredis/core`.
They have no notion of a keyspace, a client or a command, which is what lets the skip
list be tested against a naive sorted array over tens of thousands of randomised
operations with no server involved.

## 2. Keys, members and fields are latin1 strings

A `Buffer` cannot key a `Map` or belong to a `Set` — lookup would compare by
reference, so `SADD s foo` followed by `SISMEMBER s foo` would miss. Something has to
turn bytes into a primitive, and the conversion has to be **lossless both ways**,
because Redis keys, set members and hash fields are all binary safe:
`\x00\xff\xfe\x80` is a legal member, and so is the empty string.

`latin1` is that conversion: each byte 0x00–0xff maps to the code point of the same
value and back, with no validation and no multi-byte sequences. `utf8` would be
catastrophic — every invalid sequence decodes to `U+FFFD`, so `\xff` and `\xfe` would
collapse onto the same member.

**Cost, stated plainly:** a JavaScript string holds two bytes per code point, so a key
occupies roughly twice its wire size in memory, plus one decode per lookup. Phase 15's
accounting measures the stored form, not the wire form.

_Values_ are never converted. They stay `Buffer` end to end.

## 3. Lists: a ring buffer

§12 asks for "an efficient structure instead of repeatedly shifting normal JavaScript
arrays". The reason is `LPUSH`/`LPOP`: `Array#unshift` and `Array#shift` move every
element, so a list used as a queue costs **O(n) per operation**. On a million-element
list, each `LPOP` becomes a million-element memmove.

Three candidates, and why the ring buffer wins for the commands that exist:

|                    | push/pop both ends | `LINDEX`, `LSET` | `LRANGE`                  | per-element overhead |
| ------------------ | ------------------ | ---------------- | ------------------------- | -------------------- |
| plain array        | O(n) at the head   | O(1)             | O(k)                      | none                 |
| doubly-linked list | O(1)               | **O(n)**         | O(k) with pointer chasing | one node object each |
| **ring buffer**    | **O(1)**           | **O(1)**         | **O(k)**                  | none                 |

A linked list is the other obvious answer, and it loses because `LINDEX`, `LSET` and
`LRANGE` all address by position.

Redis uses a _quicklist_ — a linked list of compressed chunks — trading indexing speed
for memory density. That is a reasonable trade to revisit in Phase 29 **with
measurements**; a ring buffer is the right starting point because every operation the
list commands need is either O(1) or unavoidably O(n).

```
  #items  [ . . . D E A D . . . ]      logical order: items[head .. head+size)
                  ▲       ▲            wrapping around the end
                head   head+size
```

| Operation                        | Cost                                       |
| -------------------------------- | ------------------------------------------ |
| `LPUSH`, `RPUSH`, `LPOP`, `RPOP` | O(1) amortised                             |
| `LINDEX`, `LSET`, `LLEN`         | O(1)                                       |
| `LRANGE`                         | O(k)                                       |
| `LTRIM`                          | O(1) plus O(dropped) to release references |
| `LREM`, `LINSERT`                | O(n) — a scan is unavoidable               |

`LTRIM` clears the vacated slots rather than just moving the head. Without that, a
trimmed list would keep every dropped value alive behind the buffer.

## 4. Sorted sets: a skip list with spans

§14 is explicit: **do not sort the collection on every query.** The alternatives:

| Approach                 | `ZADD`                   | `ZRANK`                     | `ZRANGE` by rank |
| ------------------------ | ------------------------ | --------------------------- | ---------------- |
| sort on every query      | O(1)                     | O(n log n)                  | O(n log n)       |
| keep a sorted array      | O(n) — insertion memmove | O(log n)                    | O(k)             |
| balanced tree            | O(log n)                 | O(log n) with subtree sizes | O(log n + k)     |
| **skip list with spans** | **O(log n)**             | **O(log n)**                | **O(log n + k)** |

A skip list matches a balanced tree's bounds with a fraction of the code and no
rebalancing — the randomised level assignment does the balancing statistically. It is
what Redis uses, for the same reasons. Levels cap at 32 with p=0.25, also matching.

### Spans are the part that matters

A plain skip list can _find_ an element but cannot say **where** it is. Each forward
pointer therefore carries a **span**: how many nodes it jumps over. Summing spans
along the search path gives the rank, so `ZRANK` costs O(log n) instead of a walk.

Span bookkeeping through insert and delete is the one part of a skip list that fails
_silently_ — the list still returns the right members while reporting the wrong rank.
Hence `checkIntegrity()` and the randomised oracle test described in §7.

### The pairing with a score map

`SortedSet` is a skip list **plus** a `Map` from member to score, because neither is
enough alone:

- the skip list gives order, rank and range, but finding a member's score without
  already knowing it would mean scanning;
- the map gives O(1) `ZSCORE` and O(1) membership, but no order.

Together, `ZADD` on an existing member is O(log n): look the old score up in the map,
remove that exact node, insert the new one. There is no cheaper reposition.

### Ordering

By score ascending, ties broken by **member bytes**. Because members are latin1
strings, JavaScript's `<` on them _is_ byte order — verified against the reference,
where `a10` sorts before `a2` before `aaa` (because `'1'` < `'2'` < `'a'`).

| Operation             | Cost                                                 |
| --------------------- | ---------------------------------------------------- |
| `ZADD`, `ZREM`        | O(log n) per member                                  |
| `ZSCORE`, `ZCARD`     | O(1) — the map answers directly                      |
| `ZRANK`, `ZREVRANK`   | O(log n)                                             |
| `ZRANGE`, `ZREVRANGE` | O(log n + k)                                         |
| `ZCOUNT`              | O(log n) to the lower bound, then O(k) along level 0 |

`ZCOUNT` could be O(log n) overall by ranking both ends. The walk is kept for now
because it is obviously correct; Phase 29 optimises against measurements, not guesses.

## 5. Sets and hashes: the native structures

A JavaScript `Set` and `Map` are hash tables with O(1) access, which is exactly what
`SADD`/`SISMEMBER` and `HSET`/`HGET` need. Both preserve insertion order, which has a
pleasant side effect: `SMEMBERS`, `HGETALL`, `HKEYS` and `HVALS` return a stable order
that the differential harness can compare against the reference.

Set algebra iterates the **smallest** set for `SINTER` — intersecting a ten-member set
with a million-member one should cost ten lookups, not a million.

| Operation                                 | Cost                         |
| ----------------------------------------- | ---------------------------- |
| `SADD`, `SREM`, `SISMEMBER`, `SCARD`      | O(1)                         |
| `SMEMBERS`                                | O(n)                         |
| `SUNION`                                  | O(total members)             |
| `SINTER`                                  | O(smallest × number of sets) |
| `SDIFF`                                   | O(first × number of sets)    |
| `HSET`, `HGET`, `HDEL`, `HEXISTS`, `HLEN` | O(1)                         |
| `HGETALL`, `HKEYS`, `HVALS`               | O(n)                         |
| `SPOP`, `SRANDMEMBER`                     | **O(n)** — see below         |

### The one honest weakness

`SPOP` and `SRANDMEMBER` are **O(1) on Redis**, which reaches into a random hash
bucket. A JavaScript `Set` has no indexed access, so picking a random member means
iterating to a random offset: **O(n)**.

Closing it means carrying a parallel array plus an index map and doing swap-with-last
on removal — three structures instead of one, and a slower `SREM`, to speed up two
commands far less hot than `SADD` and `SISMEMBER`. That is the premature optimisation
§79 warns against. It is recorded here as a known cost, and Phase 29 will decide with
a benchmark rather than an intuition.

Phase 6 added a structure that looks like the fix and deliberately is not used as one.
`ScanIndex` (§6a) _is_ a parallel array plus an index map, so once a set has been
scanned, `SRANDMEMBER` could index into it in O(1). Two reasons not to:

- The index exists only **after** something scans the set. Routing `SPOP` through it
  would make its cost depend on whether an unrelated client ever ran `SSCAN` — O(1)
  sometimes, O(n) otherwise, with nothing in the workload to explain which. Predictably
  O(n) is the better property to ship.
- `ScanIndex` uses **tombstones**, not swap-with-last, so it is not dense. Random
  selection would need to retry past holes, and a set that shrank a great deal would
  make those retries frequent.

## 6a. The scan cursor: a slot array

`SCAN` needs to resume mid-iteration without holding server-side state, and to
guarantee that an element present throughout is never missed. Redis achieves that by
walking hash buckets in reverse-binary order — an order that survives rehashing, and
one that needs bucket indices a JavaScript `Map` does not expose.

What ports is not the bit reversal but the property underneath it: **an element's
position depends only on the element itself**, so a neighbour's insertion or deletion
cannot shift it. `ScanIndex` gets that by giving each element a slot it keeps for life,
tombstoning the slot on removal and reusing it only for a new element.

| Operation              | Cost                                   |
| ---------------------- | -------------------------------------- |
| `add`, `remove`, `has` | O(1)                                   |
| `read(cursor, limit)`  | O(limit), hard-bounded at `limit × 10` |
| building it            | O(n), once, lazily on the first scan   |

All four scan commands share it, including `ZSCAN` — the skip list is ordered and could
serve the cursor directly, but a Redis cursor must be an unsigned integer on the wire
and there is nowhere to put a `(score, member)` position.

The full design, the two deliberate trade-offs (no compaction, tombstones over
swap-with-last) and the reasoning behind each are in
[`scanning.md`](scanning.md) §3–§6.

## 6. Numbers

Two things here are easy to get quietly wrong, and both were pinned against the
reference server.

### Counters are 64-bit, so the arithmetic is `BigInt`

```
SET big 9223372036854775806
INCR big  ->  9223372036854775807
INCR big  ->  ERR increment or decrement would overflow
```

Redis stores counters as `long long`. A JavaScript `number` loses precision above
2^53, so an `INCR` implemented with `number` returns a _wrong value_ — silently — for
perfectly legal input about a thousand times below the real limit. MyRedis parses,
adds and replies in `BigInt`, and the RESP encoder accepts one.

### There are **two** float renderings, not one

| Command                       | Redis C                                    | Shape              |
| ----------------------------- | ------------------------------------------ | ------------------ |
| `ZSCORE`, `ZRANGE WITHSCORES` | `%.17g` on a `double`                      | may go exponential |
| `INCRBYFLOAT`, `HINCRBYFLOAT` | `%.17Lf` on a `long double`, zeros trimmed | always fixed       |

So a score stored as `0.1` reads back as `0.10000000000000001`, while
`INCRBYFLOAT k 0.1` answers `0.1`. Both are implemented separately
(`formatRedisDouble`, `formatRedisFloat`) and the first is verified byte-identical
across 23 awkward values, including negative zero, `1e-05`, `1e+18` and
`1.2345678901234568e+18`.

### The one difference MyRedis cannot close

Redis accumulates `INCRBYFLOAT` in **80-bit long double**; JavaScript has only the
64-bit `double`:

```
INCRBYFLOAT k 0.1 ; INCRBYFLOAT k 0.2
reference -> "0.3"                   (long double: 0.1 + 0.2 == 0.3)
myredis   -> "0.30000000000000004"   (double: it does not)
```

This is a property of the number type, not of the formatting, and no digit-count
tuning fixes it without breaking values that genuinely need 17 digits. MyRedis prints
the shortest representation that round-trips _its own_ double — the honest analogue of
what Redis prints for its long double — and this case is deliberately excluded from
the differential harness, because asserting it would be asserting something MyRedis
does not claim.

## 7. How these are tested

Three levels, each catching what the others cannot.

**Unit tests with injected randomness.** The skip list takes a `random` function, so
tests can force every node to level 1 (a degenerate linked list) or to the maximum
level, and still assert correctness.

**A randomised oracle.** `NaiveSortedSet` keeps an array and sorts it — exactly the
approach §14 forbids in production, which makes it the ideal oracle: obviously
correct, and sharing no code with the structure under test. Four seeds × 4000
operations, with scores drawn from a small pool so ties are frequent, comparing size,
full ordering, every member's rank, and five score-range counts. `checkIntegrity()`
runs every 200 steps.

This is what caught the real bug in `rank()`: it matched on member without also
matching on score, so `rank('a', 99)` reported 0 for a member holding score 1.

**Scale checks.** 50k-member sorted set with 20k rank queries, and 200k front
push/pop on the deque — bounded loosely, because the point is to catch an accidental
O(n) where O(1) or O(log n) is claimed, not to benchmark.

**Differential verification.** `pnpm verify:commands` runs 530 command replies against
a real Redis. Order-insensitive commands (`SMEMBERS`, `SUNION`, `HKEYS`, …) are
compared as multisets, because Redis marks them `sort_for_script` precisely to say
their order is not part of the contract. `pnpm verify:scan` goes further for the scan
family, comparing complete iterations rather than replies — cursor values and page
boundaries are implementation details on both servers, so the bytes legitimately
differ while the outcome must not.
