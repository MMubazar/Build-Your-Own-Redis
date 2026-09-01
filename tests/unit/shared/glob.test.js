import { describe, it, expect } from 'vitest';
import { globMatch, isMatchAllPattern } from '@myredis/shared/util';

/**
 * Glob matching, the `MATCH` half of `SCAN`.
 *
 * Every expectation here is a reference-server observation, not a reading of the C.
 * `pnpm verify:glob` re-checks the whole 76 x 62 cross product against a live Redis;
 * this file is the subset worth failing loudly and by name, so a regression says
 * *which* rule broke instead of "1 of 4712 differed".
 */

const matches = (pattern, subject) =>
  globMatch(Buffer.from(pattern, 'latin1'), Buffer.from(subject, 'latin1'));

describe('the ordinary syntax', () => {
  it('matches literals exactly and wholly', () => {
    expect(matches('abc', 'abc')).toBe(true);
    expect(matches('abc', 'abcd')).toBe(false);
    expect(matches('abc', 'ab')).toBe(false);
    expect(matches('', '')).toBe(true);
  });

  it('treats ? as exactly one byte', () => {
    expect(matches('a?c', 'abc')).toBe(true);
    expect(matches('a?c', 'ac')).toBe(false);
    expect(matches('a?c', 'abbc')).toBe(false);
    expect(matches('?', 'a')).toBe(true);
    expect(matches('?', '')).toBe(false);
  });

  it('treats * as any sequence, and collapses runs of them', () => {
    expect(matches('a*c', 'ac')).toBe(true);
    expect(matches('a*c', 'abc')).toBe(true);
    expect(matches('a*c', 'abbbbbc')).toBe(true);
    expect(matches('a**c', 'abc')).toBe(true);
    expect(matches('*', 'anything')).toBe(true);
    expect(matches('user:*', 'user:1000')).toBe(true);
    expect(matches('*:name', 'user:1:name')).toBe(true);
    expect(matches('a*', 'a')).toBe(true);
  });

  it('handles a class, a negated class and a range', () => {
    expect(matches('[ab]', 'a')).toBe(true);
    expect(matches('[ab]', 'c')).toBe(false);
    expect(matches('[^ab]', 'c')).toBe(true);
    expect(matches('[^ab]', 'a')).toBe(false);
    expect(matches('[a-c]', 'b')).toBe(true);
    expect(matches('[a-c]', 'd')).toBe(false);
    expect(matches('a[b-d]c', 'acc')).toBe(true);
  });

  it('escapes a metacharacter with a backslash', () => {
    expect(matches('a\\*b', 'a*b')).toBe(true);
    expect(matches('a\\*b', 'axb')).toBe(false);
    expect(matches('\\?', '?')).toBe(true);
    expect(matches('\\\\', '\\')).toBe(true);
    // An escape before an ordinary byte is just that byte.
    expect(matches('\\a', 'a')).toBe(true);
  });
});

describe('the six behaviours that are not what you would guess', () => {
  it('1. does not let * match the empty string', () => {
    // The main loop is `while (patternLen && stringLen)` and never runs on an empty
    // subject, leaving one unconsumed pattern byte. Surprising, and load-bearing:
    // `MATCH **` really does omit a zero-length key on the reference server.
    expect(matches('*', '')).toBe(false);
    expect(matches('**', '')).toBe(false);
    expect(matches('a*', 'a')).toBe(true); // a trailing star after progress is fine
  });

  it('2. accepts a reversed range', () => {
    expect(matches('[c-a]', 'b')).toBe(true);
    expect(matches('[c-a]', 'd')).toBe(false);
    // Same class either way round.
    expect(matches('[a-c]', 'b')).toBe(matches('[c-a]', 'b'));
  });

  it('3. reads [a-] as the range a to ]', () => {
    // Not "an `a` or a dash". The parser takes the byte after the dash as the range
    // end, which here is the closing bracket: 0x5d..0x61.
    expect(matches('[a-]', 'a')).toBe(true);
    expect(matches('[a-]', ']')).toBe(true);
    expect(matches('[a-]', '^')).toBe(true);
    expect(matches('[a-]', '_')).toBe(true);
    expect(matches('[a-]', '`')).toBe(true);
    expect(matches('[a-]', '-')).toBe(false);
    expect(matches('[a-]', 'b')).toBe(false);

    // `[-a]` is different: the dash comes first, so there is no range to form and
    // both bytes are literals.
    expect(matches('[-a]', '-')).toBe(true);
    expect(matches('[-a]', 'a')).toBe(true);
    expect(matches('[-a]', ']')).toBe(false);
  });

  it('4. negates with ^ only, never with !', () => {
    expect(matches('[!ab]', 'a')).toBe(true);
    expect(matches('[!ab]', 'b')).toBe(true);
    expect(matches('[!ab]', '!')).toBe(true);
    expect(matches('[!ab]', 'c')).toBe(false);
  });

  it('5. still matches an unterminated class', () => {
    expect(matches('[a', 'a')).toBe(true);
    expect(matches('[a', 'b')).toBe(false);
    expect(matches('[^a', 'b')).toBe(true);
    expect(matches('[^a', 'a')).toBe(false);
    // An empty class matches nothing at all.
    expect(matches('[]', '')).toBe(false);
    expect(matches('[]', ']')).toBe(false);
  });

  it('6. treats a trailing backslash as a literal backslash', () => {
    expect(matches('\\', '\\')).toBe(true);
    expect(matches('a\\', 'a\\')).toBe(true);
  });
});

describe('binary safety', () => {
  it('compares bytes, not characters', () => {
    const high = Buffer.from([0xff, 0x00, 0x80]);
    expect(globMatch(high, high)).toBe(true);
    expect(globMatch(Buffer.from([0x3f, 0x3f, 0x3f]), high)).toBe(true); // ???
    expect(globMatch(Buffer.from('*', 'latin1'), high)).toBe(true);
  });

  it('matches a NUL byte like any other', () => {
    const withNul = Buffer.from([0x61, 0x00, 0x63]); // a NUL c
    expect(globMatch(Buffer.from([0x61, 0x3f, 0x63]), withNul)).toBe(true);
    expect(globMatch(withNul, withNul)).toBe(true);
    // A NUL does not terminate the pattern the way it would in C.
    expect(globMatch(Buffer.from([0x61, 0x00]), Buffer.from([0x61, 0x00]))).toBe(true);
    expect(globMatch(Buffer.from([0x61, 0x00]), Buffer.from([0x61]))).toBe(false);
  });

  it('ranges over high bytes', () => {
    const pattern = Buffer.from([0x5b, 0xe0, 0x2d, 0xff, 0x5d]); // [\xe0-\xff]
    expect(globMatch(pattern, Buffer.from([0xe9]))).toBe(true);
    expect(globMatch(pattern, Buffer.from([0x41]))).toBe(false);
  });
});

describe('the pathological pattern', () => {
  it('does not blow up on nested stars with no match', () => {
    // `a*a*a*...b` against a long run of `a`s is the classic exponential case. The
    // `skipLongerMatches` flag carried through the call tree is what bounds it; drop
    // that and this test hangs rather than fails, which is why it has a clock on it.
    const subject = 'a'.repeat(40);
    const pattern = 'a*'.repeat(12) + 'b';

    const started = process.hrtime.bigint();
    expect(matches(pattern, subject)).toBe(false);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

    expect(elapsedMs).toBeLessThan(100);
  });

  it('still finds a match that is genuinely there', () => {
    expect(matches('a*a*a*b', 'aaaaaaaaaab')).toBe(true);
    expect(matches('*a*b*c*', 'xxaxxbxxcxx')).toBe(true);
  });
});

describe('isMatchAllPattern', () => {
  it('recognises only a single star', () => {
    // The call sites depend on this being exact: it is what makes `SCAN … MATCH *`
    // return a zero-length key while `MATCH **` does not.
    expect(isMatchAllPattern(Buffer.from('*', 'latin1'))).toBe(true);
    expect(isMatchAllPattern(Buffer.from('**', 'latin1'))).toBe(false);
    expect(isMatchAllPattern(Buffer.from('', 'latin1'))).toBe(false);
    expect(isMatchAllPattern(Buffer.from('a', 'latin1'))).toBe(false);
    expect(isMatchAllPattern(Buffer.from('*a', 'latin1'))).toBe(false);
  });
});

describe('case-insensitive matching', () => {
  it('is off by default and available for later phases', () => {
    // `SCAN`'s MATCH is case sensitive. The flag exists because pattern subscriptions
    // and ACL rules in later phases need the other behaviour from the same function.
    expect(matches('ABC', 'abc')).toBe(false);
    expect(
      globMatch(Buffer.from('ABC', 'latin1'), Buffer.from('abc', 'latin1'), {
        caseInsensitive: true,
      }),
    ).toBe(true);
    expect(
      globMatch(Buffer.from('[A-C]', 'latin1'), Buffer.from('b', 'latin1'), {
        caseInsensitive: true,
      }),
    ).toBe(true);
  });
});
