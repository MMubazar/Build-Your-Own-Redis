import { InvalidCursorError, CommandSyntaxError } from '@myredis/shared/errors';
import {
  parseRedisInteger64,
  globMatch,
  isMatchAllPattern,
  formatRedisDouble,
} from '@myredis/shared/util';
import { RedisType, decodeKey } from '@myredis/core';
import { SHARED } from '@myredis/protocol';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * Incremental iteration: `SCAN`, `SSCAN`, `HSCAN`, `ZSCAN`.
 *
 * The contract these four exist to provide, and the only one clients may rely on:
 *
 * > A full iteration returns every element that was present for its whole duration.
 * > Elements that came or went part-way through may or may not appear, and any
 * > element may appear more than once.
 *
 * That is deliberately weaker than a snapshot, and the weakness is what makes it
 * affordable: no server-side iterator state, no memory held per in-flight scan, and
 * a bound on the work each call does. `KEYS` gives the stronger answer by walking the
 * whole keyspace in one command, which is exactly what §16 asks these to avoid.
 *
 * See `docs/scanning.md` for the cursor design and `ScanIndex` for the structure.
 *
 * ## What the cursor is
 *
 * An opaque unsigned integer. Redis' cursors are reverse-binary hash-bucket indices;
 * MyRedis' are slot numbers in a `ScanIndex`. **Both are implementation details**, so
 * the numbers differ between the two servers and always will. This is why the
 * differential harness compares the *set of elements a full iteration yields* rather
 * than per-call batches or cursor values — comparing those would be testing an
 * implementation detail and would fail for two correct servers.
 *
 * ## The validation order, which is observable
 *
 * Established by probing the reference, because every step of it can be seen:
 *
 * | # | Step | Evidence |
 * | - | ---- | -------- |
 * | 1 | arity | `SSCAN S` -> `wrong number of arguments for 'sscan' command` |
 * | 2 | cursor | `HSCAN str notanumber` -> `invalid cursor`, **not** `WRONGTYPE` |
 * | 3 | key lookup | `HSCAN missing 0 BOGUS` -> empty scan, options never checked |
 * | 4 | type | `SSCAN str 0` -> `WRONGTYPE` |
 * | 5 | options | `SSCAN S 0 BOGUS` -> `syntax error` |
 *
 * Steps 3 and 4 are the surprising pair: `HSCAN missing 0 COUNT abc` succeeds, while
 * `HSCAN str 0 COUNT abc` is a `WRONGTYPE`. Neither ever reports the bad `COUNT`.
 */

/** `COUNT` when the client does not say. Redis uses the same default. */
const DEFAULT_COUNT = 10;

/** The cursor space is C `unsigned long`: `strtoul`, so 64 bits. */
const ULONG_MAX = 18446744073709551615n;

/**
 * Parses a cursor exactly as `parseScanCursorOrReply` does — which is `strtoul`, not
 * the usual Redis integer parser, and the difference shows:
 *
 * | Input | Result | Why |
 * | ----- | ------ | --- |
 * | `0`, `00`, `000` | accepted | `strtoul` has no leading-zero rule, unlike `string2ll` |
 * | `-1` | accepted as `2^64-1` | `strtoul` wraps a negative instead of failing |
 * | `+1` | accepted | a leading plus is fine |
 * | `""` | accepted as `0` | nothing is converted, and nothing is left over either |
 * | `" 0"` | `invalid cursor` | Redis rejects leading whitespace explicitly |
 * | `"0 "`, `0x10`, `1.0` | `invalid cursor` | trailing bytes are left unconsumed |
 * | `18446744073709551616` | `invalid cursor` | `ERANGE` |
 *
 * Every row was read off the reference server. `SCAN 00` succeeding while `EXPIRE k 00`
 * fails is not an inconsistency to tidy up; it is two different C functions.
 *
 * @param {string} text latin1
 * @returns {number} a slot index; a cursor beyond any slot array reads as finished
 * @throws {InvalidCursorError}
 */
function parseCursor(text) {
  // `strtoul("")` converts nothing, leaves the terminator at `eptr[0]`, and so passes
  // Redis' check. Verified: `SCAN ""` replies with a normal first page.
  if (text === '') return 0;

  const parts = /^([+-]?)(\d+)$/.exec(text);
  if (parts === null) throw new InvalidCursorError();

  const magnitude = BigInt(parts[2]);
  if (magnitude > ULONG_MAX) throw new InvalidCursorError(); // ERANGE

  // A negative wraps into the unsigned space rather than being rejected.
  const value = parts[1] === '-' ? (ULONG_MAX + 1n - magnitude) & ULONG_MAX : magnitude;

  // Slot indices never come near 2^53, so anything above it is certainly past the
  // end of the array and will read as a finished iteration.
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
}

/**
 * Parses `MATCH`, `COUNT` and — for `SCAN` only — `TYPE`.
 *
 * A repeated option is not an error; the **last one wins**, because Redis simply
 * overwrites as it walks the argument list. Verified: `SCAN 0 MATCH a MATCH zzz`
 * returns nothing.
 *
 * @param {import('@myredis/protocol').RespCommand} command
 * @param {number} first index of the first option argument
 * @param {boolean} allowType `TYPE` is rejected by the collection scans, and not
 *   with a syntax error — see the note in {@link makeCollectionScan}
 * @returns {{ count: number, pattern: Buffer | null, matchAll: boolean, type: string | null }}
 */
function parseScanOptions(command, first, allowType) {
  let count = DEFAULT_COUNT;
  /** @type {Buffer | null} */
  let pattern = null;
  let matchAll = false;
  /** @type {string | null} */
  let type = null;

  let i = first;
  while (i < command.argc) {
    const option = command.argAsLatin1(i).toUpperCase();
    const hasValue = i + 1 < command.argc;

    if (option === 'COUNT' && hasValue) {
      // `getLongFromObjectOrReply`, so a bad value is the ordinary integer error…
      const parsed = parseRedisInteger64(command.argAsLatin1(i + 1));
      // …but a value below 1 is a *syntax* error. Two different messages for one
      // argument, both verified: `COUNT abc` against `COUNT 0`.
      if (parsed < 1n) throw new CommandSyntaxError();
      // Clamped so a client cannot ask for a reply larger than the collection; the
      // element budget is what bounds the work, not the number the client sent.
      count = parsed > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(parsed);
      i += 2;
      continue;
    }

    if (option === 'MATCH' && hasValue) {
      pattern = command.arg(i + 1);
      // A lone `*` bypasses matching entirely rather than being passed to the
      // matcher, which is the only reason a zero-length key survives `MATCH *`.
      // See `isMatchAllPattern` — this is semantics, not a shortcut.
      matchAll = isMatchAllPattern(pattern);
      i += 2;
      continue;
    }

    if (option === 'TYPE' && hasValue && allowType) {
      // Compared case-insensitively, and an unknown name is not an error — it simply
      // matches nothing. `SCAN 0 TYPE nosuchtype` replies with an empty page.
      type = command.argAsLatin1(i + 1).toLowerCase();
      i += 2;
      continue;
    }

    throw new CommandSyntaxError();
  }

  return { count, pattern, matchAll, type };
}

/**
 * The two-element reply: a **bulk string** cursor, then the elements.
 *
 * The cursor being a bulk string rather than an integer is what lets it carry the
 * full unsigned 64-bit range without RESP2's signed integer type getting in the way.
 *
 * @param {object} ctx
 * @param {number} cursor
 * @param {Buffer[]} items
 */
function scanReply(ctx, cursor, items) {
  return ctx.encoder.arrayOf([
    ctx.encoder.bulk(Buffer.from(String(cursor), 'latin1')),
    ctx.encoder.bulkArray(items),
  ]);
}

const scan = {
  name: 'SCAN',
  syntax: 'SCAN cursor [MATCH pattern] [COUNT count] [TYPE type]',
  arity: -2,
  // `random` is what tells a client — and Phase 12's script support — that two calls
  // with the same arguments may legitimately answer differently.
  flags: [CommandFlag.READONLY, CommandFlag.RANDOM],
  categories: [CommandCategory.KEYSPACE, CommandCategory.READ, CommandCategory.SLOW],
  summary: 'Incrementally iterates the keys in the current database.',
  complexity: 'O(1) amortised per call; O(N) for a complete iteration',
  execute(ctx, command) {
    const cursor = parseCursor(command.argAsLatin1(1));
    const options = parseScanOptions(command, 2, true);

    // Built on first use, so a server that never scans carries no index at all.
    const page = ctx.db.scanIndex().read(cursor, options.count);

    /** @type {Buffer[]} */
    const items = [];
    for (const token of page.tokens) {
      // Decoded at most once per key, and only when something needs the bytes.
      // `MATCH` does; the lookup and the type check work on the stored form. The
      // difference is two allocations per key, which a 200,000-key scan notices.
      let keyBuffer = null;
      if (options.pattern !== null && !options.matchAll) {
        keyBuffer = decodeKey(token);
        if (!globMatch(options.pattern, keyBuffer)) continue;
      }

      // The reference filters expired keys here *and collects them* — `DBSIZE` drops
      // from 2 to 1 across a `SCAN` that skipped one. `lookupToken` applies the same
      // lazy expiry, so MyRedis gets both halves of that behaviour for free.
      const value = ctx.db.lookupToken(token);
      if (value === undefined) continue;

      if (options.type !== null && value.type !== options.type) continue;

      items.push(keyBuffer ?? decodeKey(token));
    }

    return scanReply(ctx, page.cursor, items);
  },
};

/**
 * `SSCAN`, `HSCAN` and `ZSCAN`: the same shape over three collections.
 *
 * `TYPE` is not accepted here, and the reason it is not is worth stating: Redis gates
 * it on `o == NULL`, so for a collection scan the argument simply fails to match any
 * known option and falls through to `syntax error`. Passing `allowType: false` to
 * {@link parseScanOptions} reproduces that without a special case.
 *
 * @param {object} spec
 * @param {string} spec.name
 * @param {string} spec.type One of {@link RedisType}.
 * @param {string} spec.element what one element is called, for the summary
 * @param {(collection: object, token: string) => Buffer[]} spec.emit the reply bytes
 *   for one matched element — one buffer for a set, two for a hash or sorted set
 */
function makeCollectionScan({ name, type, element, emit }) {
  return {
    name,
    syntax: `${name} key cursor [MATCH pattern] [COUNT count]`,
    arity: -3,
    flags: [CommandFlag.READONLY, CommandFlag.RANDOM],
    categories: [CommandCategory.READ, CommandCategory.SLOW],
    firstKey: 1,
    lastKey: 1,
    keyStep: 1,
    summary: `Incrementally iterates the ${element} of a ${type}.`,
    complexity: 'O(1) amortised per call; O(N) for a complete iteration',
    execute(ctx, command) {
      // Order matters and is observable — see the module note. Cursor first, so
      // `HSCAN str notanumber` is `invalid cursor` rather than `WRONGTYPE`.
      const cursor = parseCursor(command.argAsLatin1(2));

      // Then the key: a missing one short-circuits, so an invalid `COUNT` on a key
      // that does not exist is never reported.
      const collection = ctx.db.lookupTyped(command.arg(1), type);
      if (collection === undefined) return SHARED.emptyScan;

      const options = parseScanOptions(command, 3, false);
      const page = collection.scanIndex().read(cursor, options.count);

      /** @type {Buffer[]} */
      const items = [];
      for (const token of page.tokens) {
        const tokenBuffer = decodeKey(token);

        // `MATCH` tests the member or field name only, never the value: `HSCAN H 0
        // MATCH f1` returns the `f1`/`v1` pair, not fields whose value matches.
        if (
          options.pattern !== null &&
          !options.matchAll &&
          !globMatch(options.pattern, tokenBuffer)
        ) {
          continue;
        }

        items.push(...emit(collection, token));
      }

      return scanReply(ctx, page.cursor, items);
    },
  };
}

const sscan = makeCollectionScan({
  name: 'SSCAN',
  type: RedisType.SET,
  element: 'members',
  emit: (_set, token) => [decodeKey(token)],
});

const hscan = makeCollectionScan({
  name: 'HSCAN',
  type: RedisType.HASH,
  element: 'fields and values',
  // Flattened, field then value, in one array — not nested pairs.
  emit: (hash, token) => [decodeKey(token), hash.get(token)],
});

const zscan = makeCollectionScan({
  name: 'ZSCAN',
  type: RedisType.ZSET,
  element: 'members and scores',
  // Same flattening, and the score uses `ZSCORE`'s `%.17g` rendering rather than
  // `INCRBYFLOAT`'s fixed notation. Two different formatters on purpose; see
  // `numbers.js`.
  emit: (zset, token) => [
    decodeKey(token),
    Buffer.from(formatRedisDouble(zset.score(token)), 'latin1'),
  ],
});

export const scanCommands = [scan, sscan, hscan, zscan];
