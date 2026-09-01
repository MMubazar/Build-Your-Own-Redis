# Blocking commands

`BLPOP` and `BRPOP` — the first commands that cannot answer when they run.

---

## 1. What "blocking" has to mean here

On a single-threaded server it cannot mean blocking. Stopping to wait would stop
_everything_: no other client served, no timer fired, no socket accepted. A blocking
command that actually blocked would be a denial of service that any client could
trigger.

So the command does the only thing available to it — **it declines to answer**:

```
BLPOP q 0
  │
  ├─ a named key holds a list?  → pop and reply, exactly like LPOP
  │
  └─ otherwise → return the BLOCKED sentinel, register the connection,
                 arm a timeout, and let the event loop carry on
```

The reply arrives later, written to a socket that is asking for nothing. That is the
same shape as a pub/sub `message`, and it reuses the same path — `client.write` —
which is why Phase 9 had to come first.

### The sentinel

`BLOCKED` is a symbol, not `null` or `undefined`, so that a command which simply forgot
to return something is still caught by the executor as a bug rather than silently
leaving its client hanging. The executor turns it into `null`, and the connection
handler reads `null` as "write nothing".

That is the whole of the change to the request path. Everything else — parsing, arity,
the subscriber gate, transaction queueing — is untouched.

## 2. When a waiter is woken, and why not sooner

A key becoming ready is noticed through the **same `onKeyChange` hook `WATCH` uses**.
The hook does not serve anybody: it records the key, and the waiters are served after
the whole top-level command finishes. Redis defers in exactly the same way, to
`handleClientsBlockedOnKeys()` after `call()` returns.

The deferral is observable, which is what makes it worth getting right:

```
                      (a client is blocked on `tx`)
MULTI
  RPUSH tx first
  RPUSH tx second
  LRANGE tx 0 -1     →  1) "first"  2) "second"     ← BOTH, mid-transaction
EXEC
                      →  the waiter now gets "first", leaving "second"
```

Serving eagerly from the hook would make that `LRANGE` see one element and quietly
change what the transaction means. Verified against the reference.

The same deferral explains a case that looks like a bug and is not:

```
MULTI ; RPUSH gone x ; DEL gone ; EXEC   →  the waiter stays blocked
```

The key was announced ready and was empty again by the time anyone looked.

### Woken by a change, not by a push

Because the trigger is the keyspace hook rather than `LPUSH` specifically, **any**
command that puts a list at the key serves the waiter. On the reference this is visible
with `RENAME src renamed`; MyRedis has no `RENAME` yet, so the property is covered by a
unit test that builds the list through the database directly.

A key that appears holding the **wrong type** wakes nobody. `SET wt string` leaves the
waiter parked, and a later `RPUSH wt proper` still serves it. Verified.

## 3. Order

Waiters on a key are served **first come, first served**, and a push of several
elements feeds several waiters in that order:

```
F1 BLPOP fifo 0 ;  F2 BLPOP fifo 0 ;  F3 BLPOP fifo 0
RPUSH fifo one           → F1 gets "one"
RPUSH fifo two three     → F2 gets "two", F3 gets "three"
```

Arrival order wins over the order the keys were named: a client that blocked first on
`x y` beats one that blocked second on `y x`, even for a push to `y`.

The queue is a `Set`. JavaScript iterates one in insertion order, which is the FIFO
property for free, and unlike an array it deletes in O(1) — which matters because a
waiter blocked on five keys must leave all five the instant one of them serves it. Miss
that and the connection receives a second reply later and never recovers.

## 4. Timeouts: one timer per waiter

[`expiration.md`](expiration.md) argues at length against a timer per key, because a
million keys with TTLs would mean a million timers. **The reasoning does not carry over
here**, and the difference is worth being explicit about: a waiter is a _connection_, so
the count is bounded by `maxclients`, not by the size of the data. There cannot be a
million of them.

So each waiter with a finite timeout gets its own `setTimeout`, unref'd. It costs
nothing at that scale, costs nothing at all when nobody is blocked, and is **more
precise than the reference**, which checks blocked clients on its `hz` cron and so
overshoots by up to 100ms. The active-expiry cycle remains the only `setInterval` in the
server.

Two details that are one-line bugs if missed:

- **The timer is disarmed when the waiter is served.** Two replies to one command is
  worse than none, because the connection is desynchronised for the rest of its life.
- **The timer is unref'd, and cleared on shutdown.** A pending timer would keep the
  process alive after a graceful shutdown closed every socket, which looks exactly like
  a hung server.

Blocked clients are **dropped, not answered**, when the server stops. There is nothing
honest to send them: the reply they are owed depends on a push that will now never come.

## 5. The timeout argument, which is stranger than it looks

Three lines of C produce behaviour nobody would guess:

```c
getLongDoubleFromObjectOrReply(c, object, &ftval, "timeout is not a float or out of range");
tval = (long long) (ftval * 1000.0);
if (tval < 0) { addReplyError(c, "timeout is negative"); }
```

| Input                      | Result                                   | Why                                          |
| -------------------------- | ---------------------------------------- | -------------------------------------------- |
| `0`                        | **wait indefinitely**                    | zero is the sentinel, not "give up at once"  |
| `1.5`, `1e3`, `0x10`       | accepted                                 | `strtold` takes exponents and hex floats     |
| `-1`, `-0.5`               | `timeout is negative`                    | the obvious case                             |
| `inf`, `1e300`             | **`timeout is negative`**                | the cast overflows and lands negative        |
| `9223372036854775`         | accepted                                 | x1000 still fits in `long long`              |
| `9223372036854776`         | `timeout is negative`                    | x1000 does not                               |
| `0.0009`                   | **wait indefinitely**                    | truncates to 0 ms, and 0 means no timeout    |
| `-0.0009`                  | **wait indefinitely**                    | truncates to 0 _before_ the sign is examined |
| `nan`, `abc`, `""`, `" 1"` | `timeout is not a float or out of range` | rejected by the parse                        |

Every row was read off a live server. The two error messages are different strings for
what looks like one kind of mistake, and `inf` landing in the _negative_ bucket is pure
undefined behaviour showing through — the C cast is out of range, and on x86-64 it
produces `INT64_MIN`.

The timeout is parsed **before any key is examined**, so `BLPOP L -1` is an error even
when `L` would have satisfied the request.

### Doing the arithmetic without a `long double`

A JavaScript double cannot tell `9223372036854775` from `9223372036854776` — both round
to the same value — yet the reference accepts one and rejects the other. So
`parseTimeoutMs` shifts the decimal point three places on the _string_ using `BigInt`
rather than multiplying, which sidesteps the precision question entirely and makes the
truncation toward zero explicit instead of implied. Exponent and hex forms fall back to
the double, where it is precise enough.

### The one documented divergence

`BLPOP k 0.001` blocks **forever** on the reference and for **one millisecond** here.

In 80-bit long double, `0.001L * 1000.0` lands a hair below `1.0` and truncates to
zero; in a 64-bit double it is exactly `1.0`. Anything from `0.002` upward agrees, and
anything below `0.001` truncates to zero on both. It is the same root cause as the
`INCRBYFLOAT` difference recorded in [`protocol.md`](protocol.md) §10, and reproducing
it would mean special-casing one literal value — which would be a lie about why the
code does what it does.

## 6. Three ways it does not block at all

| Situation                          | Reply                           |
| ---------------------------------- | ------------------------------- |
| a named key holds a non-empty list | `*2` key, element — immediately |
| a named key holds the wrong type   | `WRONGTYPE`                     |
| the connection may not block       | `*-1`, immediately              |

The type check is stricter than it looks: `BLPOP missing str 0` answers `WRONGTYPE`
even though the _first_ key was absent. The scan does not stop at the first miss.

"May not block" today means **inside `EXEC`**. There is nobody who could wake it — the
transaction holds the server for its whole duration — so blocking would be a deadlock,
and the reference answers nil instead.

That is tracked by `client.denyBlocking` rather than by testing for an open
transaction, and the distinction is real: by the time `EXEC` runs its queued commands
the transaction is already being torn down. Redis keeps a separate flag
(`CLIENT_DENY_BLOCKING`) for the same reason, and scripting will need it for a case that
has no transaction at all.

## 7. Where the pieces live

```
BLPOP / BRPOP                          packages/commands/src/commands/blocking.js
   │  returns BLOCKED, or a reply
BlockingRegistry                       apps/redis-server/src/blocking/
   │  the waiter queue, the timers, the serve loop
   ▲
   │ ready keys                        ┌─ CommandExecutor: serveReadyKeys() after
Keyspace onKeyChange                   │  every *top-level* command
   (the Phase 3 hook, third consumer) ─┘
```

`onKeyChange` now has three consumers — `WATCH`, blocking, and the dashboard event
stream — which is the payoff for having put it in during Phase 3 rather than reaching
into the keyspace from each feature.

## 8. How this is tested

| Layer                                              | What it covers                                                                                                                          |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/unit/server/blocking-registry.test.js` (18) | the queue alone: multi-key removal, timer disarming, the ready list, database separation                                                |
| `tests/unit/commands/blocking.test.js` (48)        | exact wire bytes, the whole timeout table, FIFO, the transaction rules                                                                  |
| `tests/integration/blocking.test.js` (10)          | real sockets and real timers: a silent parked connection, a timeout that actually fires, disconnect, shutdown, and `redis-cli` blocking |
| `pnpm verify:blocking` (115)                       | every observation above compared against real Redis                                                                                     |

The unit tests use fake timers, so a 300ms timeout costs nothing and is exact. The
integration tests use real ones, because "the timer was actually armed and the process
can still exit" is not a thing a fake clock can tell you.

`verify-blocking.mjs` borrows pub/sub's step model — connections keep raw byte buffers,
a step either sends or **drains** — because a blocked client is in the same position as
a subscriber: owed a reply that has not arrived, so the only honest question is what the
socket has received so far. Many of the assertions are that a connection has received
**nothing** yet, which no reply-pairing harness can express.

Two things it deliberately does not compare: _when_ a timeout fires, since the two
servers legitimately differ there, and sub-millisecond timeouts, which are the
documented divergence in §5.
