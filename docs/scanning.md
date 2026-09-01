# Incremental scanning

`SCAN`, `SSCAN`, `HSCAN`, `ZSCAN` — and why the cursor is not Redis' cursor.

---

## 1. The problem `SCAN` exists to solve

"List every key" is the request that takes a single-threaded server down. Redis has
`KEYS`, which walks the whole dictionary inside one command; on a million-key database
that is a stall long enough for every connected client to notice, and long enough for
a replica to time out. §16 asks for the alternative: **scanning must not block the
server.**

`SCAN` answers by returning one page and a cursor. The client comes back for the next
page when it is ready, and the server does a bounded amount of work per call while
holding no state between them.

MyRedis therefore implements `SCAN` and **not** `KEYS`. Adding the unbounded command
so that the bounded one has something to be compared against would be the wrong trade;
the differential harness derives its expected keyspace from the fixture instead
(`scripts/verify-scan.mjs`).

## 2. The contract, in full

> A full iteration returns every element that was present for its whole duration.

And nothing more than that:

| Clients **may** rely on                           | Clients **may not** rely on                      |
| ------------------------------------------------- | ------------------------------------------------ |
| an element present start to finish appears        | an element appearing only once                   |
| the iteration ends, with cursor `0`               | a page holding `COUNT` elements                  |
| a page never invents an element that is not there | a page holding _any_ elements                    |
|                                                   | cursor values meaning anything, or being ordered |
|                                                   | elements arriving in any particular order        |

The three "may not" rows in the middle are the ones clients get wrong. A page can be
empty while the cursor is non-zero — `MATCH` filters after `COUNT` has chosen what to
look at — and stopping at the first empty page truncates the iteration.

Everything below is in service of the single "may" that matters: **nothing that stayed
put is missed.**

## 3. Why Redis' algorithm does not port

Redis iterates hash-table **buckets** in reverse-binary order: it increments the
cursor's _most_ significant bit first, so 0, 4, 2, 6, 1, 5, 3, 7 for an eight-bucket
table. That specific order is what keeps the guarantee across a resize. When the table
doubles, a key in old bucket `b` lands in either `b` or `b + oldSize`, and reverse
binary order visits both of those after `b` — so a rehash mid-iteration cannot hide a
key behind the cursor.

It is a genuinely elegant trick, and it needs two things JavaScript does not offer:

1. **Bucket indices.** A `Map` exposes no internal structure at all.
2. **Control over resizing.** V8 rehashes when it likes.

Implementing a hash table by hand, purely to be able to iterate its buckets, would
mean giving up the `Map` that every other operation depends on being fast.

## 4. What does port: a position nothing else can move

The bit reversal is the _mechanism_. The **property** it exists to provide is simpler:

> An element's position in the iteration order depends only on the element itself.

That is why deleting a neighbour cannot shift it, and it is the whole reason the
guarantee holds. Reproduce that property and the guarantee follows, whatever the
ordering happens to be.

So MyRedis gives every element a **slot** and lets it keep that slot for life
(`packages/data-structures/src/scan-index.js`):

```
#slots     [ "user:1",  null,  "cart:9", "user:4",  null  ]
                 0        1        2         3        4
#position  { "user:1" -> 0, "cart:9" -> 2, "user:4" -> 3 }
#free      [ 4, 1 ]
```

The cursor is the next slot index to visit. Deleting `cart:9` writes `null` into slot 2
and pushes 2 onto the free list; `user:4` does not move, so a cursor sitting at 3 still
finds it.

| Operation              | Cost                            |
| ---------------------- | ------------------------------- |
| `add`, `remove`, `has` | O(1)                            |
| `read(cursor, limit)`  | O(limit), hard-bounded (see §6) |
| building the index     | O(n), once, on the first scan   |

A **new** element may take a freed slot behind the cursor and be missed — which is
allowed, because it was not present throughout. An element removed and re-added is a
new element by the same reasoning, and owed nothing.

### Why the cursor has to be a number

Worth stating, because it rules out the design that looks best for sorted sets. A
Redis cursor is parsed with `strtoul`, so it is an unsigned 64-bit integer and nothing
else. `ZSCAN` could otherwise use the skip list directly and carry `(score, member)` as
its position — ordered, no extra memory, exact. There is nowhere on the wire to put it.
Rank would fit in an integer, but a rank shifts when a neighbour is inserted, which is
precisely the property the slot array exists to avoid. So all four commands share one
mechanism.

## 5. Two deliberate choices

### Tombstones, not swap-with-last

The usual way to keep a slot array dense is to move the last element into the freed
slot. That would move a live element _backwards_, possibly past an active cursor —
silently losing the one element the guarantee is about. `RedisSet` rejects the same
dense-array trick for `SRANDMEMBER` on performance grounds; here it is not slower, it
is wrong.

### The array never compacts

`#slots.length` settles at the **peak** number of elements. A collection that grew to
ten million and shrank to ten keeps ten million mostly-empty slots, and scanning it
costs round trips that return nothing.

Compaction would fix that by moving survivors, and moving a survivor is the one thing
that breaks the guarantee. A stateless cursor offers no way to tell a client "your
cursor is stale", so the choice is between a rare silent wrong answer and bounded
memory an operator can see. MyRedis takes the second:

- `scanIndexCapacity` and `scanIndexTombstones` are reported through `INFO`.
- `DEL`, `FLUSHDB` and `FLUSHALL` reset the array outright — a collection with nothing
  left has no in-flight iteration to protect, which makes that the one safe moment.

This is a real, if narrow, cost, and it is recorded rather than hidden.

### The index is built lazily

`null` until something scans. A server that never issues `SCAN` carries no per-key
index at all; one that does pays O(n) once and O(1) per write thereafter. Given the
index roughly doubles the per-key bookkeeping, that laziness is what makes it
affordable to have at all.

## 6. Bounded work per call

Two bounds, and the second is the one §16 actually needs:

- **`COUNT`** (default 10) caps the elements returned.
- **A slot budget** of `COUNT × 10` caps how many slots one call may _walk_. A long run
  of tombstones stops the call and hands back a cursor rather than walking to the end
  of the array.

Redis bounds the identical hazard the identical way — `maxiterations = count*10` in
`scanGenericCommand`, for empty buckets rather than tombstones. Hitting the budget
costs extra round trips and never an incomplete iteration, because returning fewer
elements than `COUNT` is already part of the contract.

### One case that does not terminate

If a collection grows faster than the scan advances through it, the iteration never
finishes. That is true of real Redis too, for the same reason: the cursor moves at
`COUNT` elements per call and the table is growing faster than that. It is a property
of incremental iteration, not a defect — but it is why the randomised property test in
`tests/unit/data-structures/scan-index.test.js` applies churn as a bounded burst, and
why the note is here.

## 7. `MATCH`, and six surprises

`MATCH` is `stringmatchlen`, ported byte for byte into
`packages/shared/src/util/glob.js`. Every one of these was read off a live 6.0.16
server, and every one would be a silent bug if written from intuition:

| #   | Behaviour                       | Detail                                                       |
| --- | ------------------------------- | ------------------------------------------------------------ |
| 1   | `*` does **not** match `""`     | the main loop never runs on an empty subject — see below     |
| 2   | `[c-a]` works                   | reversed range endpoints are swapped                         |
| 3   | `[a-]` is the range `a`..`]`    | matches `]`, `^`, `_`, `` ` ``, `a` — not "an `a` or a dash" |
| 4   | `[!ab]` does not negate         | only `^` negates; `[!ab]` is a class of three bytes          |
| 5   | `[a` still matches              | an unterminated class behaves as `[a]`                       |
| 6   | a trailing `\` is a literal `\` | an escape needs two bytes                                    |

Row 1 has a consequence worth spelling out, because it is two layers deep. Redis'
`scanGenericCommand` computes `use_pattern = !(pat[0] == '*' && patlen == 1)` and skips
matching entirely for a lone star. That bypass is the **only** reason a zero-length key
survives `SCAN … MATCH *`, and it is why `MATCH **` — which has no bypass — omits it:

```
SET "" v
SCAN 0 MATCH *    ->  1) "0"  2) 1) ""     the bypass
SCAN 0 MATCH **   ->  1) "0"  2) (empty)   stringmatchlen, which says no
```

Reproduced exactly, via `isMatchAllPattern` at the call site.

`MATCH` tests the **member or field name only**, never the value: `HSCAN H 0 MATCH f1`
returns the `f1`/`v1` pair; matching on `v1` returns nothing.

The pathological pattern (`a*a*a*a*b` against a long run of `a`s) is exponential
without care. Redis 6.0's `skipLongerMatches` flag, threaded through the whole call
tree, is what bounds it, and the port keeps it — necessary rather than optional when
the client chooses the pattern.

## 8. The validation order, which is observable

Five steps, all five visible from outside, all five established by probing the
reference rather than by reading the source:

| #   | Step       | Evidence                                                       |
| --- | ---------- | -------------------------------------------------------------- |
| 1   | arity      | `SSCAN S` → `wrong number of arguments for 'sscan' command`    |
| 2   | cursor     | `HSCAN str notanumber` → `invalid cursor`, **not** `WRONGTYPE` |
| 3   | key lookup | `HSCAN missing 0 BOGUS` → empty scan; options never examined   |
| 4   | type       | `SSCAN str 0` → `WRONGTYPE`                                    |
| 5   | options    | `SSCAN S 0 BOGUS` → `syntax error`                             |

Steps 3 and 4 make the pair that would never be guessed:

```
HSCAN missing 0 COUNT abc   ->  1) "0"  2) (empty)                 succeeds
HSCAN str     0 COUNT abc   ->  WRONGTYPE …                        never mentions COUNT
```

Neither ever reports the bad `COUNT`.

## 9. The cursor is parsed with `strtoul`, not the usual integer parser

Which produces a set of acceptances that look like bugs and are not:

| Input                  | Result               | Why                                                  |
| ---------------------- | -------------------- | ---------------------------------------------------- |
| `0`, `00`, `000`       | accepted             | `strtoul` has no leading-zero rule; `string2ll` does |
| `-1`                   | accepted as `2^64-1` | `strtoul` wraps a negative rather than failing       |
| `+1`                   | accepted             | a leading plus is fine                               |
| `""`                   | accepted as `0`      | nothing converted, and nothing left over either      |
| `" 0"`                 | `invalid cursor`     | leading whitespace is rejected explicitly            |
| `"0 "`, `0x10`, `1.0`  | `invalid cursor`     | trailing bytes left unconsumed                       |
| `18446744073709551615` | accepted             | `ULONG_MAX`                                          |
| `18446744073709551616` | `invalid cursor`     | `ERANGE`                                             |

`SCAN 00` succeeding while `EXPIRE k 00` fails is not an inconsistency to tidy away; it
is two different C functions, and both are reproduced.

`invalid cursor` is its own error message, distinct from
`value is not an integer or out of range`.

### One documented divergence

A numeric cursor the server never issued:

```
SCAN 999999      reference:  returns whatever bucket 999999 masks onto
                 myredis  :  1) "0"  2) (empty)   — reports completion
```

Both are arbitrary, because a cursor the server did not hand out has no defined
meaning. Reporting completion is the safer reading, and it is the only place MyRedis
knowingly answers a `SCAN` differently from the reference.

## 10. `COUNT`'s two error messages

One argument, two failure modes, verified separately:

```
SCAN 0 COUNT abc  ->  ERR value is not an integer or out of range   (the long parser)
SCAN 0 COUNT 010  ->  ERR value is not an integer or out of range   (leading zeros)
SCAN 0 COUNT 0    ->  ERR syntax error                             (the range check)
SCAN 0 COUNT -1   ->  ERR syntax error
```

A repeated option is not an error: **the last one wins**, because Redis simply
overwrites as it walks the argument list. `SCAN 0 MATCH a MATCH zzz` filters on `zzz`.

## 11. `TYPE`, on `SCAN` alone

Redis 6.0 added `SCAN … TYPE`. It is case-insensitive, and an unknown type name is not
an error — it matches nothing:

```
SCAN 0 TYPE STRING      ->  every string key
SCAN 0 TYPE nosuchtype  ->  1) "0"  2) (empty)
```

On a collection scan it is a `syntax error`, and not as a special case: Redis gates the
option on there being no key argument, so for `SSCAN` it fails to match any known
option and falls through. MyRedis reproduces that by passing `allowType: false` rather
than by rejecting `TYPE` by name.

## 12. Expired keys

`SCAN` filters a logically-expired key **and collects it on the way past**. Both halves,
verified on the reference with its active cycle switched off:

```
DEBUG SET-ACTIVE-EXPIRE 0
SET live v ; SET dying v PX 1 ; DEBUG SLEEP 0.05
DBSIZE            ->  2       both still in the dictionary
SCAN 0            ->  "live"  only
DBSIZE            ->  1       the scan collected the other one
```

MyRedis gets both halves from `Database#lookup`, which already applies lazy expiry —
the Phase 3 seam paying off again. The collection scans do no such thing, because
elements inside a collection have no individual TTL.

## 13. How this is tested

| Layer                                                | What it covers                                                                                                                         |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/unit/shared/glob.test.js` (18)                | all six surprises by name, binary safety, the pathological pattern under a clock                                                       |
| `tests/unit/data-structures/scan-index.test.js` (17) | slots, tombstones, free-list reuse, the budget, and a **randomised property test** of the guarantee under churn across 5 seeds         |
| `tests/unit/commands/scan.test.js` (53)              | exact wire bytes, the five-step validation order, the `strtoul` table, `MATCH`/`COUNT`/`TYPE`, expiry, lazy index construction         |
| `tests/integration/scanning.test.js` (6)             | over a real socket: a full iteration, another client served between every page, a writer mutating mid-scan, and **`redis-cli --scan`** |
| `pnpm verify:commands --only scan` (90)              | every error and every empty or single-element reply, byte for byte against real Redis                                                  |
| `pnpm verify:glob` (4712)                            | the full 76 × 62 pattern/subject cross product against real Redis                                                                      |
| `pnpm verify:scan` (126)                             | **complete iterations** compared as multisets, plus the guarantee under churn on both servers                                          |

The split between the last three matters. Cursor values and page boundaries differ
between two correct servers — Redis' cursors are hash-bucket indices, MyRedis' are slot
numbers — so `verify:commands` covers only what must match byte for byte, and
`verify:scan` compares the thing both servers actually promise: what a full iteration
yields. Asserting the bytes of a multi-page reply would be testing an implementation
detail, and would fail for two servers that are both right.

`verify:scan` also checks each server against ground truth taken without a cursor
(`SMEMBERS`, `HGETALL`, `ZRANGE WITHSCORES`, or the fixture's own list). Two servers
that both dropped the same element would agree with each other and fail that check.

A real client also drives it end to end: `redis-cli --scan` works against MyRedis, and
returns all 200,000 keys of the fixture below in about a second.

## 14. Measured, not asserted

§16's requirement is that scanning must not block the server, so it is worth measuring
rather than claiming. 200,000 string keys, MyRedis on Node 22.23.2, one connection
scanning while a **second connection pings continuously** — if a `SCAN` call held the
event loop, the pings would stall for exactly that long.

| `COUNT` | calls  | total  | per-call p50 | p99     | max      |
| ------- | ------ | ------ | ------------ | ------- | -------- |
| 10      | 20,000 | 1571ms | 0.057ms      | 0.240ms | 67.9ms\* |
| 100     | 2,000  | 414ms  | 0.178ms      | 0.468ms | 0.898ms  |
| 1000    | 200    | 293ms  | 1.454ms      | 2.284ms | 2.781ms  |

Concurrent `PING` over those three runs, 22,217 samples: **p50 0.059ms, p99 0.657ms**.
Idle `PING` on the same server is p50 0.066ms — so a scan in progress is, at the
median, invisible to other clients. That is the claim §16 asks for, and it holds.

\* The 67.9ms outlier appears in both the `SCAN` and `PING` series at the same moment,
which is what a garbage-collection pause looks like: 20,000 round trips allocating
small replies. It is not the scan holding the loop, and it is left in rather than
trimmed because a maximum with the outlier removed is not a maximum.

### The honest other half

`COUNT` is a bound the **client** chooses, and a client that chooses badly gets `KEYS`
behaviour back:

```
SCAN 0 COUNT 1000000   ->  200,000 keys in one reply, 2442ms
                           concurrent PING max: 2442ms — fully blocked
```

MyRedis does not prevent this, and neither does Redis; `COUNT` is documented as a hint
with no upper bound. Real Redis serves the same request in about 170ms, so it is
roughly 14× faster here — C against JavaScript, on a path dominated by building a
200,000-element reply. Both facts belong in the record: the bounded case meets the
requirement, and the unbounded case is a foot-gun the protocol leaves loaded.

### One optimisation the measurement asked for

The first version of `SCAN` read a key out of the index as a latin1 string, called
`decodeKey` to get a `Buffer`, and passed it to `Database#lookup` — which called
`encodeKey` to turn it straight back into the same string. Two allocations and two
conversions per key, for nothing.

`Database#lookupToken` takes the stored form directly, and the decode now happens at
most once per key and only when `MATCH` or the reply needs the bytes. A full iteration
at `COUNT 100` went from 557ms to 414ms.

Worth noting how this differs from the `SPOP` case in
[`data-structures.md`](data-structures.md) §5, which is still O(n) and deliberately
left alone: there the fix costs a new structure and slows a hotter command, and no
measurement has said it is needed. Here the fix removed pure waste that a measurement
pointed straight at. §79's rule is "measure, then optimise what the measurements point
at" — not "never optimise".
