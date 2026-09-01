# Authentication

`AUTH`, and the gate every other command passes through.

---

## 1. A hook that waited ten phases

Phase 1 wrote the check and deliberately left it switched off:

```js
// Phase 11 — authentication:
//   if (this.#config.auth.enabled && !client.authenticated
//       && !definition.allowedWithoutAuth) throw new AuthenticationRequiredError();
// Deliberately inactive until `AUTH` exists: enabling it now would make a
// password-protected server unusable rather than protected.
```

That note was the whole point of writing it early. The alternative — adding the gate
and `AUTH` together in one go — would have meant either a period where
`REDIS_PASSWORD` silently did nothing, or one where setting it locked the operator out
of their own server. Everything else was already in place: `config.auth.enabled`, the
`no-auth` flag, `client.authenticated`, and `ConnectionManager` starting connections
authenticated only when no password is configured.

Phase 11 replaced the comment with the code. Nothing else in the request path moved.

## 2. Where the gate sits, and why the position is visible

```
QUIT → lookup → arity → **authentication** → subscriber mode → loading → memory → run
```

Everything before the auth check happens whether or not you are authenticated, which
produces replies that look like leaks and are not:

```
NOSUCHCOMMAND     →  ERR unknown command `NOSUCHCOMMAND`, …
GET               →  ERR wrong number of arguments for 'get' command
GET k             →  NOAUTH Authentication required.
```

An unauthenticated client can therefore discover _which command names exist_ and what
their argument counts are. That is the reference's behaviour, verified, and it is not
much of a disclosure — the command table is public — but it is worth knowing it is
deliberate rather than an oversight.

`QUIT` works unauthenticated because it never reaches the command table at all; it is
intercepted before lookup, the same way it has been since Phase 1. It needs no
exemption flag, and the reference answers it too.

### One flag, and one that was wrong

`no-auth` marks the commands exempt from the check. On the reference exactly two carry
it — `AUTH` and `HELLO` — and MyRedis has no `HELLO`, so it has exactly one.

Phase 1 had guessed `PING` was exempt. It is not: `COMMAND INFO ping` lists only
`stale fast`, and an unauthenticated `PING` really does answer `NOAUTH`. The guess sat
in the code for ten phases because nothing could check it until there was a gate to
check it against. It is now removed, and a test asserts the exempt list is exactly
`['AUTH']` so the next guess fails loudly.

## 3. `AUTH` has two forms and no ACL

Redis 6 turned `AUTH` into a front end for ACL users and added `AUTH username password`.
MyRedis has no ACL, and pretending otherwise would be the false compatibility §79 rules
out — so there is exactly one user, `default`, whose password is `requirepass`.

That is enough to reproduce **every** observable behaviour of both forms on a server
with no ACL configured:

| Command             | No password configured                                        | Password configured |
| ------------------- | ------------------------------------------------------------- | ------------------- |
| `AUTH pass`         | `ERR AUTH <password> called without any password configured…` | `+OK` / `WRONGPASS` |
| `AUTH default pass` | **`+OK`**, whatever `pass` is                                 | `+OK` / `WRONGPASS` |
| `AUTH other pass`   | `WRONGPASS`                                                   | `WRONGPASS`         |
| `AUTH`              | arity error                                                   | arity error         |
| `AUTH a b c`        | `ERR syntax error`                                            | `ERR syntax error`  |

The second row is the one nobody guesses. A `default` user with no password carries the
`nopass` flag, and `nopass` accepts anything at all — so on an open server
`AUTH default hunter2` succeeds. Verified.

Usernames are case-sensitive: `AUTH DEFAULT pass` is a different, non-existent user.

### One error for every failure

A wrong password, a wrong username, and a username that does not exist all answer:

```
WRONGPASS invalid username-password pair
```

Deliberately identical, so a client cannot enumerate usernames by watching which
guesses produce a different message. Redis 6.2 later extended the text to
`…pair or user is disabled.`; MyRedis follows the 6.0.16 wording it is validated
against — see [`protocol.md`](protocol.md) §11.

### A failed `AUTH` does not undo a successful one

```
AUTH correct   →  OK
AUTH wrong     →  WRONGPASS
GET k          →  "v"          still authenticated
```

Verified. Un-authenticating on failure would turn a mistyped password into a broken
connection, and would give an attacker a way to log a legitimate client out.

## 4. Comparing the password without leaking it

`===` on a password is a real, exploitable weakness. JavaScript's string comparison
returns as soon as two bytes differ, so an attacker who can measure reply latency
learns how many leading bytes they guessed right and recovers the password one byte at
a time instead of by brute force. Length leaks the same way.

`secretsMatch` hashes both sides with SHA-256 and compares the **digests** with
`crypto.timingSafeEqual`. That fixes both problems at once:

- digests are always 32 bytes, so `timingSafeEqual` — which refuses inputs of differing
  length — always applies;
- the digest of a near-miss shares no prefix with the digest of the real secret, so
  there is no gradient for an attacker to climb.

Redis solves the same problem with `time_independent_strcmp`, which pads both strings
into fixed buffers and XORs every byte. The hashing approach is equivalent and has no
maximum length.

A test measures the ratio between "differs in the first byte" and "differs in the last"
over 4KB secrets. It is not a proof — a timing test on a shared machine cannot be — but
an early-exit comparison shows an order-of-magnitude difference there, and a
constant-time one does not.

## 5. Interaction with the other gates

**Inside a transaction.** `AUTH` is an ordinary queueable command — it carries no
`no-multi` — so it queues and runs at `EXEC` like anything else. A _failing_ `AUTH`
inside a transaction is a runtime error, not a queue error, so it becomes one element of
the reply and the rest still runs:

```
MULTI ; AUTH wrong ; PING ; EXEC
  →  1) (error) WRONGPASS invalid username-password pair
     2) PONG
```

Unauthenticated, `MULTI` itself is refused, so nothing can be queued in the first place.

**In subscriber mode.** `AUTH` clears the auth check by carrying `no-auth`, and is then
stopped by the subscriber allow-list, which has five entries and does not include it.
Two separate gates, checked in that order, and the outcome is what the reference gives.

### The `EXECABORT` detail this phase uncovered

When `EXEC` is itself rejected, the reason it reports **sometimes carries the error code
and sometimes does not**:

```
EXEC extra              →  …because of: wrong number of arguments for 'exec' command
EXEC (unauthenticated)  →  …because of: NOAUTH Authentication required.
```

In the C, the first comes from `rejectCommandFormat`, which builds a bare string, and
the second from `rejectCommand(c, shared.noautherr)`, which passes a whole pre-rendered
error frame that `execCommandAbort` only strips the leading `-` from. The shared frames
are exactly the ones whose code is not `ERR`, so MyRedis keeps the code unless it is
`ERR` — one rule that reproduces both, and will reproduce Phase 15's memory ceiling
without another special case.

Phase 7 shipped this half-right and Phase 11's harness caught the other half.

## 6. What is not here

- **No ACL.** No `ACL` command, no users beyond `default`, no permissions. The
  two-argument `AUTH` is supported because its behaviour is fully determined without
  one, not because a user database exists.
- **No `CONFIG SET requirepass`.** The password is a startup option, which is faithful:
  `CONFIG` arrives in Phase 18. The differential harness reconfigures the _reference_
  with it, and starts a fresh MyRedis instead.
- **No `HELLO`**, so `AUTH` is the only exempt command rather than one of two.
- **No rate limiting on failed attempts.** Neither has Redis.

## 7. How this is tested

| Layer                                   | What it covers                                                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `tests/unit/commands/auth.test.js` (38) | both forms on both server shapes, the single error message, the gate's ordering, the exempt list, and the timing property |
| `tests/integration/auth.test.js` (10)   | real sockets: per-connection state, a pipeline with `AUTH` in the middle, `QUIT` unauthenticated, and `redis-cli -a`      |
| `pnpm verify:auth` (70)                 | every reply above compared against real Redis, in two passes                                                              |

`verify-auth.mjs` is the only harness that **reconfigures the reference**, with
`CONFIG SET requirepass`, because authentication only exists when a password does and
half the cases are about when one does not. It clears the password again in a `finally`,
so a crash mid-run cannot leave the disposable instance locked for whichever harness
runs next.
