const STAR = 0x2a; // *
const QUESTION = 0x3f; // ?
const OPEN_BRACKET = 0x5b; // [
const CLOSE_BRACKET = 0x5d; // ]
const CARET = 0x5e; // ^
const BACKSLASH = 0x5c; // \
const DASH = 0x2d; // -

/**
 * Redis glob matching: a transliteration of `stringmatchlen` from `util.c`.
 *
 * `MATCH` on the `SCAN` family uses it, and `KEYS`, pattern subscriptions
 * (`PSUBSCRIBE`) and ACL key patterns will use the same function later, so it is
 * worth being exact once rather than approximately right four times.
 *
 * Operates on **bytes**, not characters. Keys, set members and hash fields are all
 * binary safe, and a pattern may itself contain arbitrary bytes.
 *
 * ## The syntax
 *
 * | Pattern | Meaning                       |
 * | ------- | ----------------------------- |
 * | `*`     | any sequence, including empty |
 * | `?`     | exactly one byte              |
 * | `[abc]` | one byte from the class       |
 * | `[^ab]` | one byte *not* in the class   |
 * | `[a-c]` | one byte in the range         |
 * | `\x`    | a literal `x`                 |
 *
 * ## Six behaviours that are not what you would guess
 *
 * Each was read off a live 6.0.16 server, and each would be a silent bug if
 * implemented from intuition.
 *
 * 1. **`*` does not match the empty string.** `stringmatchlen("*", "")` is false,
 *    because the main loop is `while (patternLen && stringLen)` and never runs when
 *    the subject is empty, leaving one unconsumed pattern byte. See
 *    {@link isMatchAllPattern} for why `SCAN … MATCH *` nonetheless returns a key
 *    named `""` while `MATCH **` does not.
 * 2. **A reversed range still works.** `[c-a]` is the same class as `[a-c]`; the
 *    endpoints are swapped when `start > end`.
 * 3. **`[a-]` is the range `a` to `]`**, not "an `a` or a dash". The parser sees `a`,
 *    then `-`, and takes the *next* byte as the range end — which is the closing
 *    bracket. So `[a-]` matches `]`, `^`, `_`, `` ` `` and `a`. Verified on the
 *    reference, which returned exactly `]` and `a` from a set containing both.
 * 4. **Only `^` negates.** `[!ab]` is a three-byte class — `!`, `a`, `b` — not a
 *    negation. The shell convention does not carry over.
 * 5. **An unterminated class still matches.** `[a` behaves as `[a]`: the inner loop
 *    runs out of pattern, steps back one byte and stops.
 * 6. **An escape at the very end is a literal backslash.** `\` needs two bytes to
 *    act as an escape.
 *
 * ## Cost, and the pathological case
 *
 * `*` recurses, trying every split point. Left alone that is exponential: the classic
 * `a*a*a*a*a*b` against a long run of `a`s. Redis 6.0 added a `skipLongerMatches`
 * flag, carried through the whole call tree, which this port keeps — see
 * {@link match}. It is what makes `MATCH` safe to expose to a client that chooses the
 * pattern.
 *
 * @param {Buffer} pattern
 * @param {Buffer} subject
 * @param {{ caseInsensitive?: boolean }} [options]
 * @returns {boolean} whether the whole subject matches the whole pattern
 */
export function globMatch(pattern, subject, options = {}) {
  return match(
    pattern,
    0,
    pattern.length,
    subject,
    0,
    subject.length,
    options.caseInsensitive === true,
    { skipLongerMatches: false },
  );
}

/**
 * Whether a pattern is the single byte `*`, which callers must treat as "no filter"
 * rather than passing to {@link globMatch}.
 *
 * This is not an optimisation, it is a semantic requirement. `scanGenericCommand`
 * computes `use_pattern = !(pat[0] == '*' && patlen == 1)` and skips matching
 * altogether for a lone star, and `KEYS` has the identical `allkeys` shortcut. Since
 * `stringmatchlen("*", "")` is false (note 1 above), the shortcut is the only reason
 * `SCAN … MATCH *` returns a key named `""`. Drop it and the zero-length key
 * silently disappears from `SCAN` and `KEYS` — while `MATCH **`, which has no
 * shortcut, correctly continues to omit it.
 *
 * @param {Buffer} pattern
 * @returns {boolean}
 */
export function isMatchAllPattern(pattern) {
  return pattern.length === 1 && pattern[0] === STAR;
}

/** ASCII-only, matching C's `tolower` in the default locale. */
function lower(byte) {
  return byte >= 0x41 && byte <= 0x5a ? byte + 32 : byte;
}

function sameByte(a, b, caseInsensitive) {
  return caseInsensitive ? lower(a) === lower(b) : a === b;
}

/**
 * The recursive worker. Indices replace C's pointer arithmetic; `pEnd - p` and
 * `sEnd - s` stand in for `patternLen` and `stringLen`.
 *
 * `state.skipLongerMatches` is shared by the entire call tree, exactly as the C
 * passes one `int *` down. When a `*` fails to match the rest of the pattern starting
 * from *any* position in the remaining subject, no earlier `*` can succeed by
 * consuming more, so the whole tree can unwind instead of re-exploring.
 */
function match(pattern, pStart, pEnd, subject, sStart, sEnd, caseInsensitive, state) {
  let p = pStart;
  let s = sStart;

  while (p < pEnd && s < sEnd) {
    switch (pattern[p]) {
      case STAR: {
        // Collapse a run of stars: `a**c` is `a*c`.
        while (p + 1 < pEnd && pattern[p + 1] === STAR) p += 1;

        // A star in final position takes the whole remainder.
        if (pEnd - p === 1) return true;

        for (; s < sEnd; s += 1) {
          if (match(pattern, p + 1, pEnd, subject, s, sEnd, caseInsensitive, state)) return true;
          if (state.skipLongerMatches) return false;
        }

        state.skipLongerMatches = true;
        return false;
      }

      case QUESTION:
        s += 1;
        break;

      case OPEN_BRACKET: {
        p += 1;
        const negated = p < pEnd && pattern[p] === CARET;
        if (negated) p += 1;

        let matched = false;
        for (;;) {
          if (pattern[p] === BACKSLASH && pEnd - p >= 2) {
            p += 1;
            if (sameByte(pattern[p], subject[s], caseInsensitive)) matched = true;
          } else if (pattern[p] === CLOSE_BRACKET) {
            break;
          } else if (p === pEnd) {
            // Unterminated class. Step back so the shared advance below lands where
            // it would have if a `]` had been present.
            p -= 1;
            break;
          } else if (pEnd - p >= 3 && pattern[p + 1] === DASH) {
            // `[a-c]`, and equally `[a-]`, whose range end is the closing bracket.
            let start = pattern[p];
            let end = pattern[p + 2];
            let byte = subject[s];
            if (start > end) {
              const swap = start;
              start = end;
              end = swap;
            }
            if (caseInsensitive) {
              start = lower(start);
              end = lower(end);
              byte = lower(byte);
            }
            p += 2;
            if (byte >= start && byte <= end) matched = true;
          } else if (sameByte(pattern[p], subject[s], caseInsensitive)) {
            matched = true;
          }
          p += 1;
        }

        if (negated) matched = !matched;
        if (!matched) return false;

        s += 1;
        break;
      }

      case BACKSLASH:
        // Two bytes are needed to escape; a trailing backslash is a literal one.
        if (pEnd - p >= 2) p += 1;
      // falls through
      default:
        if (!sameByte(pattern[p], subject[s], caseInsensitive)) return false;
        s += 1;
        break;
    }

    p += 1;

    if (s === sEnd) {
      // The subject ran out mid-pattern. Trailing stars may match nothing; anything
      // else left over is a failure. Note this lives *inside* the loop, so it never
      // runs for an empty subject — which is behaviour 1 above.
      while (p < pEnd && pattern[p] === STAR) p += 1;
      break;
    }
  }

  return p === pEnd && s === sEnd;
}
