# Pub/sub

`SUBSCRIBE`, `UNSUBSCRIBE`, `PSUBSCRIBE`, `PUNSUBSCRIBE`, `PUBLISH`, `PUBSUB` — and the
first place the server talks without being asked.

---

## 1. The thing that is actually new

Every command before this answered the connection that sent it. A `message` frame does
not: it arrives on a socket that issued nothing and is waiting for nothing.

That single change ripples further than it looks:

- **A client can receive a reply it did not ask for.** Any client library, harness or
  test that pairs one reply to one command desynchronises the instant a publish lands.
  It is why this phase needed a fourth differential harness.
- **The server can write to a slow consumer that is not reading.** Backpressure and the
  output-buffer limit stop being theoretical; a subscriber that stops reading is the
  case they exist for. `ClientConnection#write` already owned both, so the registry
  simply calls it.
- **A connection acquires a mode.** Once subscribed, almost everything else is refused
  on that connection.

## 2. Two maps, and why one of them cannot be a lookup

```
#channels   "news"   -> {clientA, clientB}
            "sport"  -> {clientA}
#patterns   "news.*" -> {clientC}
            "n*"     -> {clientC, clientD}
```

Publishing to a **channel** is one `Map.get`. Publishing to a **pattern** cannot be: a
pattern is not a key, so there is nothing to look it up by. Every pattern has to be
tested against the channel, which makes `PUBLISH` O(patterns).

Redis pays exactly the same cost for exactly the same reason — it walks
`server.pubsub_patterns` on every publish — so this is faithful rather than lazy. It is
also worth knowing operationally: a server with ten thousand distinct patterns
publishes slowly no matter how few subscribers each has.

| Operation                                                | Cost                           |
| -------------------------------------------------------- | ------------------------------ |
| `SUBSCRIBE`, `UNSUBSCRIBE`, `PSUBSCRIBE`, `PUNSUBSCRIBE` | O(1) per name                  |
| `PUBLISH`, channel half                                  | O(subscribers)                 |
| `PUBLISH`, pattern half                                  | O(distinct patterns)           |
| `PUBSUB CHANNELS`                                        | O(channels)                    |
| disconnection                                            | O(that client's subscriptions) |

Each frame is encoded **once** and the same buffer is written to every recipient. A
fan-out to a thousand subscribers must not build a thousand copies of the payload.

### Databases do not apply

`SELECT` has no effect here: a subscriber on database 0 receives a message published
from database 7. Verified. So neither map is nested by database — unlike
`WatchRegistry`, which is. The two structures look alike and answer different
questions, and getting this backwards would be invisible until someone used `SELECT`.

## 3. The frames

| Frame           | Shape                                                                          |
| --------------- | ------------------------------------------------------------------------------ |
| confirmation    | `*3` `subscribe`\|`unsubscribe`\|`psubscribe`\|`punsubscribe`, name, **count** |
| channel message | `*3` `message`, channel, payload                                               |
| pattern message | `*4` `pmessage`, **pattern**, channel, payload                                 |

The **count** in a confirmation is the client's total subscription count — channels and
patterns added together, not the kind being changed. So `PSUBSCRIBE p` on a connection
already holding four channels answers `:5`.

`SUBSCRIBE a b c` is **one command and three replies**, which is why these commands
return raw concatenated bytes rather than a single reply value.

## 4. Subscriber mode

Once a connection holds any subscription, the server refuses nearly everything on it:

```
GET k  ->  ERR Can't execute 'get': only (P)SUBSCRIBE / (P)UNSUBSCRIBE / PING / QUIT
           are allowed in this context
```

Three things about this are easy to get wrong, and all three were read off the
reference:

1. **`PUBLISH` and `PUBSUB` are refused too**, despite both carrying the `pubsub` flag.
   Redis checks an explicit list of five commands, not a flag — so "allow anything
   tagged pubsub" is wrong, and a subscriber cannot publish on its own connection.
2. **Leaving needs channels _and_ patterns empty.** Dropping the last channel while
   still holding one pattern leaves the connection locked.
3. **`PING` changes shape.** Not `+PONG` but a two-element array with a lower-case
   `pong`:

   ```
   PING          ->  1) "pong"  2) ""
   PING hello    ->  1) "pong"  2) "hello"
   PING a b      ->  (error) ERR wrong number of arguments for 'ping' command
   ```

   This is the path a subscriber keeping its connection alive actually takes, so it is
   not an obscure corner.

`QUIT` is allowed and is absent from the code's allow-list, because it never reaches the
command table at all — it is intercepted before lookup, which is also why the error text
mentions it.

### Where the gate lives

In the executor, with the other cross-cutting policy, and specifically **after arity and
before the `MULTI` queueing decision** — where Redis puts it. The position is
observable: a refused command inside a transaction is rejected at queue time and
poisons `EXEC`, exactly like a bad argument count.

That also produces a genuinely strange sequence, which MyRedis reproduces:

```
MULTI
  SUBSCRIBE viamulti   ->  QUEUED
  GET k                ->  QUEUED      queued *before* the connection was a subscriber
EXEC                   ->  1) 1) "subscribe" 2) "viamulti" 3) (integer) 1
                           2) (nil)          …so the GET ran
GET k                  ->  (error) Can't execute 'get' …
MULTI                  ->  (error) Can't execute 'multi' …
```

## 5. Counting, and the two counts that are not what they look like

**`PUBLISH` returns deliveries, not clients.** A client subscribed to `dual` _and_ to
`du*` is counted twice, and receives two frames — the `message` first, then the
`pmessage`. A client holding two patterns that both match is likewise counted twice.

**`PUBSUB NUMPAT` counts pattern _subscriptions_, not distinct patterns.** Two clients
subscribed to `same.*` make it answer `2`. Redis 6.0 keeps pattern subscriptions in a
flat list and returns its length; the obvious implementation — a set of patterns —
answers `1` and is wrong. Verified, and the reason `PubSubRegistry` keeps a separate
pair counter rather than reporting `#patterns.size`.

**`PUBSUB CHANNELS` lists channels only.** A client holding just `news.*` puts nothing
in it, and a channel whose last subscriber left disappears rather than lingering at
zero.

## 6. Patterns use the same glob as `MATCH`

`globMatch` from Phase 6, byte for byte from `stringmatchlen` — the same function, not a
second implementation:

```
PSUBSCRIBE a[b-d]c x?z lit*

PUBLISH abc       ->  1     PUBLISH aec  ->  0
PUBLISH acc       ->  1     PUBLISH xz   ->  0
PUBLISH xyz       ->  1     PUBLISH literal -> 1
PUBLISH "a[b-d]c" ->  0     a channel named like the pattern does not match it
```

All six of the counter-intuitive glob behaviours in
[`scanning.md`](scanning.md) §7 apply here too, including the lone-`*` bypass that lets
`PSUBSCRIBE *` reach a zero-length channel name.

## 7. Surprises worth knowing

| Behaviour                          | Detail                                                               |
| ---------------------------------- | -------------------------------------------------------------------- |
| `UNSUBSCRIBE` with nothing held    | one frame with a **nil** channel name and `:0`, not an empty reply   |
| `UNSUBSCRIBE zzz` never subscribed | still confirmed, count unchanged                                     |
| a duplicate `SUBSCRIBE`            | confirmed again, count unchanged                                     |
| `UNSUBSCRIBE` with no argument     | one frame per channel, in **unspecified order**                      |
| `PUBSUB NUMPAT extra`              | `Unknown subcommand …`, not an arity error — one message covers both |
| the subcommand in that error       | echoed **exactly as typed**: `PUBSUB bogus` says `'bogus'`           |
| `PUBLISH "" ""`                    | legal; the empty channel is a channel                                |
| `PUBSUB HELP`                      | four simple strings, implemented rather than stubbed                 |

## 8. How this is tested

| Layer                                     | What it covers                                                                                                                                  |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/unit/commands/pubsub.test.js` (43) | exact wire bytes, the subscriber-mode gate, both counting rules, glob patterns, cleanup                                                         |
| `tests/integration/pubsub.test.js` (9)    | real sockets: a frame arriving on an **idle** connection, fan-out to three, disconnect cleanup, and `redis-cli` both subscribing and publishing |
| `pnpm verify:pubsub` (119)                | every observation above compared against real Redis across up to six connections                                                                |

### Why a fourth differential harness

`verify-commands` pairs one reply to one command. `verify-transactions` interleaves two
connections but still pairs. Neither can express pub/sub, because a publish delivers
frames to connections that are not waiting.

So `verify-pubsub.mjs` pairs nothing. Each connection keeps a raw byte buffer; a step
either sends or **drains**, and the drained bytes are what get compared. That makes the
_absence_ of a message testable, which matters as much as its presence — a pattern that
should not have matched must deliver nothing, and only a harness that can assert on an
empty drain can say so.

Three comparisons are deliberately loosened, each for a reason neither server promises:

| Loosened                            | Why                                                                                                                                                                                                                                                        |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBSUB CHANNELS` order             | hash order on the reference, insertion order here                                                                                                                                                                                                          |
| two `pmessage` frames to one client | Redis walks a list; the order is not part of the contract                                                                                                                                                                                                  |
| `UNSUBSCRIBE` with no argument      | the channels come back in dict order there and insertion order here, so the **set of names** and the **sequence of counts** are compared separately — what is actually promised is that each held channel is confirmed once and the count descends to zero |

Everything else is byte for byte.
