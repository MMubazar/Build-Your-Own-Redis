# Transactions

`MULTI`, `EXEC`, `DISCARD`, `WATCH`, `UNWATCH` — and the several ways they are not
what the word "transaction" suggests.

---

## 1. What a Redis transaction actually guarantees

Two things, and neither is the one people expect:

| Property        | Provided?                                                   |
| --------------- | ----------------------------------------------------------- |
| **Isolation**   | yes — the queued commands run back to back, nothing between |
| **Atomicity**   | **no** — there is no rollback                               |
| **Durability**  | separate concern; see the persistence phases                |
| **Consistency** | whatever your commands do                                   |

Isolation comes free on a single-threaded server: `EXEC` runs the whole batch inside
one turn of the event loop, so no other client can interleave. That is the entire
mechanism.

Atomicity is simply absent. A command that fails halfway through `EXEC` leaves
everything before it applied and lets everything after it run:

```
SET str v
MULTI
  SET before 1        ->  QUEUED
  INCR str            ->  QUEUED
  SET after 1         ->  QUEUED
EXEC                  ->  1) OK
                          2) (error) ERR value is not an integer or out of range
                          3) OK
MGET before after     ->  1) "1"  2) "1"      both landed
```

Redis' own documentation defends this: the errors that can occur inside `EXEC` are
programming errors — wrong type, bad argument — which are found in development, and
supporting rollback would cost every transaction something to protect against a bug.
Whether or not that is convincing, it is the behaviour, and MyRedis reproduces it
exactly.

## 2. `WATCH` is the part that does the real work

`MULTI` alone cannot express "increment this counter only if nobody else has". `WATCH`
can. It is **optimistic concurrency control**: declare the keys your transaction
depends on, and `EXEC` refuses to run if any of them was written in the meantime.

```
WATCH balance
current = GET balance          ← read outside the transaction, and decide
MULTI
  SET balance (current - 10)
EXEC                           ← nil if anyone touched `balance`; retry if so
```

Nothing is locked. No writer is ever blocked, no deadlock is possible, and the cost
of contention is paid by the reader, in retries. That is the right trade for a server
that must never stall.

### The three states a connection can be in

```
             WATCH k                MULTI                 EXEC / DISCARD
  normal  ───────────>  watching  ─────────>  queueing  ──────────────────> normal
     ^                     │                     │                            │
     └─────────────────────┴─── UNWATCH ─────────┘         watches cleared ────┘
```

`WATCH` before `MULTI` is not a style preference. `WATCH` inside `MULTI` is an error,
and it has to be: a queued watch would be established _after_ the check it exists to
inform.

## 3. Two failures, two different replies

| What went wrong                           | When            | `EXEC` answers          |
| ----------------------------------------- | --------------- | ----------------------- |
| a command failed to **queue**             | queue time      | `-EXECABORT …`          |
| a **watched key** was touched             | any time before | `*-1` (nil array)       |
| a queued command failed while **running** | during `EXEC`   | an element of the array |

The distinction is deliberate. A command that could not be queued — misspelled, wrong
argument count — means the client sent something it could never execute, so the whole
transaction is refused with an **error**. A broken watch is ordinary contention, so it
is a **nil reply** the client is expected to handle by retrying. Conflating them would
make a retry loop treat a bug as contention and spin forever.

When both apply, `EXECABORT` wins. Verified.

```
MULTI
  GET                 ->  (error) ERR wrong number of arguments for 'get' command
  SET ok 1            ->  QUEUED
EXEC                  ->  (error) EXECABORT Transaction discarded because of previous errors.
GET ok                ->  (nil)          the queued SET never ran
```

Exactly which failures poison a transaction is narrower than it looks: **only lookup,
arity and policy rejections**, the ones Redis routes through `flagTransaction`. An
error raised by a command that genuinely _ran_ leaves the transaction executable:

```
MULTI
  WATCH k             ->  (error) ERR WATCH inside MULTI is not allowed
  PING                ->  QUEUED
EXEC                  ->  1) PONG        it still runs
```

### One string that is nearly the same and is not

A rejected `EXEC` — today only on arity — reports the reason inline, with a colon:

```
EXEC extra   ->  EXECABORT Transaction discarded because of: wrong number of arguments for 'exec' command
```

versus the queue-time form, without one:

```
EXEC         ->  EXECABORT Transaction discarded because of previous errors.
```

Redis keys this on the command being `EXEC`, not on the client being inside `MULTI`,
so `EXEC extra` answers `EXECABORT` even on a connection that never sent `MULTI`.
Verified; it is the kind of thing no amount of reasoning would produce.

## 4. Exactly what breaks a watch

The rule is **not** "the value changed". It is "the command's own change counter
moved" — and three commands do not have one, so they signal unconditionally. Every row
below was read off a live 6.0.16 server, two connections at a time.

### Breaks the watch

| Write                                                       | Note                                           |
| ----------------------------------------------------------- | ---------------------------------------------- |
| `SET k v` over an identical `v`                             | the signal is on the write, not on the value   |
| the **watcher's own** write                                 | `WATCH` asks "did this change", not "did they" |
| creating a watched key that did not exist                   |                                                |
| deleting it                                                 |                                                |
| it expiring — actively, lazily, or not yet collected        | see §5                                         |
| `FLUSHDB`/`FLUSHALL` **with the key present**               |                                                |
| `EXPIRE` that sets a TTL, `PERSIST` that clears one         | a TTL change is a write                        |
| `SADD` of a new member, `SREM` of a present one             |                                                |
| `HSET` — **always**, even with an identical field and value |                                                |
| `HDEL` of a present field                                   |                                                |
| `ZADD` that adds or moves a score                           | even though it answers `0` without `CH`        |
| `ZREM` of a present member                                  |                                                |
| `LREM` with a match, `LINSERT` with the pivot found         |                                                |
| `LTRIM` — **always**, even trimming nothing                 |                                                |
| `LSET` — **always**, even to the same value                 |                                                |
| `APPEND ""`, `INCRBY 0`, `GETSET` to the same value         | string writes always signal                    |

### Leaves it intact

| Write                                             | Why                                    |
| ------------------------------------------------- | -------------------------------------- |
| any read                                          | reads never signal                     |
| a write to a **different** key                    |                                        |
| the same key name in a **different database**     | watches are per database               |
| `SETNX` on an existing key                        | it did nothing                         |
| `SET … XX` on a missing key                       | likewise                               |
| `DEL` of a missing key                            |                                        |
| `SADD` of a member already present                |                                        |
| `SREM`/`ZREM` of an absent member                 |                                        |
| `SPOP key 0`                                      |                                        |
| `HDEL` of an absent field                         |                                        |
| `ZADD` with an unchanged score                    |                                        |
| `LREM` with no match                              |                                        |
| `LINSERT` with a missing pivot                    |                                        |
| `PERSIST` on a key that had no TTL                | answers `0`                            |
| `FLUSHDB` when the watched key **does not exist** | the flush removed nothing it waited on |
| `LPOP`/`SPOP` on a missing key                    |                                        |

`HSET`, `LTRIM` and `LSET` being unconditional is not an inconsistency to tidy up: it
is where the C signals without consulting a counter, and a client that matched on the
tidier rule would be wrong.

### What this cost to get right

Phase 7 is where these divergences became visible, and there were several. MyRedis'
`commitCollection` used to announce a change on **every** collection write, so `SADD k a`
on a member already present broke a watch that the reference left alone; and
`EXPIRE`/`PERSIST` announced nothing at all, so a TTL change broke a watch the
reference did break. Neither was detectable before `WATCH` existed — no reply changes
— which is why `commitCollection` now takes an explicit `changed` argument and each
command says what it actually did.

## 5. Expiry, including the case that surprises

Three ways a watched key's expiry aborts `EXEC`, and the third is the interesting one:

1. **Active expiry** collects it — the cycle signals, like any deletion.
2. **Lazy expiry** collects it — any read anywhere signals.
3. **Nothing collects it at all.** `EXEC` itself tests whether any watched key is past
   its TTL, and aborts if so.

The third was proved rather than assumed, on the reference with `DEBUG
SET-ACTIVE-EXPIRE 0`: `DBSIZE` reads `1` before the aborted `EXEC` and `1` after, so
nothing touched the key, and `EXEC` still answered nil. Without that check MyRedis
would happily run a transaction guarded on a key the client would see as gone.

All three are needed, and none subsumes the others: a key that expires, is collected,
and is then _recreated_ is not expired at `EXEC` time — only the signal from step 1 or
2 catches that.

## 6. The index behind `WATCH`

The naive implementation keeps watched keys on each client and, on every write, asks
every connected client whether it cares. That is O(clients) **on the write path**, the
hottest path in the server, paid even when nobody is watching anything.

So the map runs the other way, exactly as Redis' `db->watched_keys` does — key to
watchers, nested by database:

```
#byDb   0 -> { "cart:9" -> {clientA, clientB},  "stock:1" -> {clientA} }
        3 -> { "job:7"  -> {clientC} }
```

| Operation                    | Cost                             |
| ---------------------------- | -------------------------------- |
| a write with nobody watching | one `Map.size` check             |
| a write with watchers        | O(watchers of that key)          |
| `WATCH`, `UNWATCH` per key   | O(1)                             |
| `FLUSHDB`                    | O(keys watched in that database) |

Nesting by database rather than joining `db:key` into a string avoids building one on
every write, and keeps the databases genuinely separate — which they are.

Two details that are easy to get wrong and are covered by tests:

- **Empty containers are pruned.** A `Set` left behind for a key nobody watches would
  keep `isEmpty` false forever, and with it the per-write early return.
- **Disconnection releases everything.** A client that watches and vanishes is a leak
  rather than a wrong answer, so no reply-based test can see it; the connection layer
  emits `client.released` carrying the client object for exactly this.

## 7. Where the pieces live

```
MULTI / EXEC / DISCARD / WATCH / UNWATCH      packages/commands/src/commands/transaction.js
   │  thin: they only call through to…
TransactionManager                            apps/redis-server/src/transactions/
   │  queueing, the two abort paths, the expiry check
WatchRegistry                                 apps/redis-server/src/transactions/
   ▲  key -> watchers
   │
Keyspace onKeyChange                          packages/core/  (the Phase 3 hook)
```

The commands are almost empty on purpose. `EXEC` has to _run commands_, which needs
the executor, and `WATCH` has to know about clients, which `packages/commands` must
not — so `ctx.transactions` is the seam, the same dependency inversion Phase 1 used
for `handlerFactory`. They stay in the registry rather than being intercepted like
`QUIT` because they are real commands on the reference, with flags, key specs and a
place in the generated reference.

`no-multi` marks the four that run immediately even inside `MULTI`, mirroring the
exclusion list in Redis' `processCommand`. `UNWATCH` deliberately lacks it, so it
queues — and is then useless, because `EXEC` checks the watches before running a single
queued command. Reproduced rather than improved.

### One ordering change this forced

`Database#clear()` now announces the flush **before** removing the keys. `FLUSHDB`
breaks a watch only on keys that actually existed, and after the clear there is nothing
left to ask.

## 8. Surprises worth knowing

| Behaviour                                  | Detail                                                |
| ------------------------------------------ | ----------------------------------------------------- |
| `SELECT` inside `MULTI` **leaks**          | the connection stays on the new database after `EXEC` |
| `EXEC extra` answers `EXECABORT`           | even with no transaction open — see §3                |
| a queued `UNWATCH` is too late             | `EXEC` checks watches before running anything         |
| an aborted `EXEC` still clears the watches | both failure paths call `discardTransaction`          |
| after `EXECABORT` the connection is usable | a fresh `MULTI` works immediately                     |
| `WATCH k k k` counts once                  | idempotent                                            |
| `MULTI` nested                             | an error, and the _outer_ transaction survives it     |
| an empty transaction                       | `*0`, not an error                                    |

## 9. How this is tested

| Layer                                           | What it covers                                                                                                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `tests/unit/server/watch-registry.test.js` (13) | the index alone: pruning, database separation, `touchDatabase`, keys holding bytes that would break a composite key |
| `tests/unit/commands/transaction.test.js` (68)  | exact wire bytes, both abort paths, and the full break/no-break table row by row                                    |
| `tests/integration/transactions.test.js` (7)    | real sockets: a pipelined transaction in one packet, **disconnect releasing watches**, and `redis-cli`              |
| `pnpm verify:transactions` (281)                | every reply above compared byte for byte against real Redis, across two interleaved connections                     |

The differential harness is a third one (after `verify-commands` and `verify-scan`)
because `WATCH` cannot be tested on a single connection: its entire purpose is what
_another_ client's write does to your transaction, and the single-connection harness
had no way to express the interleaving.
