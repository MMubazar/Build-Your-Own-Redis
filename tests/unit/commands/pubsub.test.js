import { describe, it, expect, beforeEach } from 'vitest';
import { createCommandHarness } from '../../helpers/command-harness.js';

/**
 * Pub/sub on exact wire bytes.
 *
 * Two things make these tests read differently from every other command file. A
 * `SUBSCRIBE` reply is **several frames to one command**, so the assertions are
 * concatenations; and a `message` arrives on a connection that issued nothing, so it is
 * read from `client.pushed` rather than from a return value.
 *
 * `pnpm verify:pubsub` re-checks 119 of these against a live Redis across up to six
 * connections; this file is the fast, named half.
 */

/** @type {ReturnType<typeof createCommandHarness>} */
let h;
/** @type {ReturnType<ReturnType<typeof createCommandHarness>['newClient']>} */
let sub;
/** @type {ReturnType<ReturnType<typeof createCommandHarness>['newClient']>} */
let other;

beforeEach(() => {
  h = createCommandHarness();
  sub = h.newClient();
  other = h.newClient();
});

/** Everything pushed to a client since the last read, as one latin1 string. */
const pushed = (target) => {
  const out = target.client.pushed.join('');
  target.client.pushed.length = 0;
  return out;
};

describe('subscribing', () => {
  it('confirms with the verb, the channel and the running count', () => {
    expect(sub.run('SUBSCRIBE', 'news')).toBe('*3\r\n$9\r\nsubscribe\r\n$4\r\nnews\r\n:1\r\n');
  });

  it('answers one frame per channel in a single command', () => {
    expect(sub.run('SUBSCRIBE', 'a', 'b')).toBe(
      '*3\r\n$9\r\nsubscribe\r\n$1\r\na\r\n:1\r\n' + '*3\r\n$9\r\nsubscribe\r\n$1\r\nb\r\n:2\r\n',
    );
  });

  it('confirms a duplicate without changing the count', () => {
    sub.run('SUBSCRIBE', 'news');
    expect(sub.run('SUBSCRIBE', 'news')).toBe('*3\r\n$9\r\nsubscribe\r\n$4\r\nnews\r\n:1\r\n');
  });

  it('counts channels and patterns together', () => {
    sub.run('SUBSCRIBE', 'a', 'b');
    // Not `:1` — the count is the client's total subscription count, both kinds.
    expect(sub.run('PSUBSCRIBE', 'p.*')).toBe('*3\r\n$10\r\npsubscribe\r\n$3\r\np.*\r\n:3\r\n');
  });

  it('confirms unsubscribing from a channel it never held', () => {
    sub.run('SUBSCRIBE', 'news');
    expect(sub.run('UNSUBSCRIBE', 'zzz')).toBe('*3\r\n$11\r\nunsubscribe\r\n$3\r\nzzz\r\n:1\r\n');
  });

  it('unsubscribes from everything when given no argument', () => {
    sub.run('SUBSCRIBE', 'a', 'b');
    expect(sub.run('UNSUBSCRIBE')).toBe(
      '*3\r\n$11\r\nunsubscribe\r\n$1\r\na\r\n:1\r\n' +
        '*3\r\n$11\r\nunsubscribe\r\n$1\r\nb\r\n:0\r\n',
    );
  });

  it('answers a nil channel name when there was nothing to unsubscribe from', () => {
    // Not an empty reply and not an error: one frame carrying `$-1`. Verified.
    expect(sub.run('UNSUBSCRIBE')).toBe('*3\r\n$11\r\nunsubscribe\r\n$-1\r\n:0\r\n');
    expect(sub.run('PUNSUBSCRIBE')).toBe('*3\r\n$12\r\npunsubscribe\r\n$-1\r\n:0\r\n');
  });

  it('rejects subscribing to nothing', () => {
    expect(sub.runExpectingError('SUBSCRIBE')).toBe(
      "ERR wrong number of arguments for 'subscribe' command",
    );
    expect(sub.runExpectingError('PSUBSCRIBE')).toBe(
      "ERR wrong number of arguments for 'psubscribe' command",
    );
  });
});

describe('delivery', () => {
  it('sends a message frame to a channel subscriber', () => {
    sub.run('SUBSCRIBE', 'news');
    expect(h.run('PUBLISH', 'news', 'hello')).toBe(':1\r\n');
    expect(pushed(sub)).toBe('*3\r\n$7\r\nmessage\r\n$4\r\nnews\r\n$5\r\nhello\r\n');
  });

  it('reports zero when nobody is listening', () => {
    expect(h.run('PUBLISH', 'nobody', 'x')).toBe(':0\r\n');
  });

  it('sends a pmessage carrying the pattern and the channel', () => {
    sub.run('PSUBSCRIBE', 'news.*');
    expect(h.run('PUBLISH', 'news.sport', 'x')).toBe(':1\r\n');
    expect(pushed(sub)).toBe(
      '*4\r\n$8\r\npmessage\r\n$6\r\nnews.*\r\n$10\r\nnews.sport\r\n$1\r\nx\r\n',
    );
  });

  it('does not deliver to a pattern that does not match', () => {
    sub.run('PSUBSCRIBE', 'news.*');
    expect(h.run('PUBLISH', 'news', 'x')).toBe(':0\r\n');
    expect(pushed(sub)).toBe('');
  });

  it('sends both frames to a client subscribed both ways, channel first', () => {
    sub.run('SUBSCRIBE', 'dual');
    sub.run('PSUBSCRIBE', 'du*');

    // Counted twice: the reply counts deliveries, not distinct clients.
    expect(h.run('PUBLISH', 'dual', 'once')).toBe(':2\r\n');
    expect(pushed(sub)).toBe(
      '*3\r\n$7\r\nmessage\r\n$4\r\ndual\r\n$4\r\nonce\r\n' +
        '*4\r\n$8\r\npmessage\r\n$3\r\ndu*\r\n$4\r\ndual\r\n$4\r\nonce\r\n',
    );
  });

  it('delivers to every subscriber of a channel', () => {
    sub.run('SUBSCRIBE', 'order');
    other.run('SUBSCRIBE', 'order');

    expect(h.run('PUBLISH', 'order', 'm')).toBe(':2\r\n');
    const frame = '*3\r\n$7\r\nmessage\r\n$5\r\norder\r\n$1\r\nm\r\n';
    expect(pushed(sub)).toBe(frame);
    expect(pushed(other)).toBe(frame);
  });

  it('is binary safe in the channel name and the payload', () => {
    const channel = Buffer.from([0x63, 0x68, 0x00, 0xff]);
    const payload = Buffer.from([0x00, 0x80, 0xff]);
    sub.run('SUBSCRIBE', channel);
    pushed(sub);

    expect(h.run('PUBLISH', channel, payload)).toBe(':1\r\n');
    expect(pushed(sub)).toBe(
      Buffer.concat([
        Buffer.from('*3\r\n$7\r\nmessage\r\n$4\r\n', 'latin1'),
        channel,
        Buffer.from('\r\n$3\r\n', 'latin1'),
        payload,
        Buffer.from('\r\n', 'latin1'),
      ]).toString('latin1'),
    );
  });

  it('accepts an empty channel name and an empty payload', () => {
    sub.run('SUBSCRIBE', '');
    expect(h.run('PUBLISH', '', '')).toBe(':1\r\n');
    expect(pushed(sub)).toBe('*3\r\n$7\r\nmessage\r\n$0\r\n\r\n$0\r\n\r\n');
  });

  it('ignores databases entirely', () => {
    // `SELECT` has no bearing on pub/sub, which is why the registry is not nested by
    // database the way `WatchRegistry` is.
    sub.client.db = 0;
    sub.run('SUBSCRIBE', 'global');
    h.run('SELECT', '7');

    expect(h.run('PUBLISH', 'global', 'x')).toBe(':1\r\n');
    expect(pushed(sub)).toContain('global');
  });

  it('uses the same glob as MATCH', () => {
    sub.run('PSUBSCRIBE', 'a[b-d]c', 'x?z');
    for (const [channel, expected] of [
      ['abc', ':1\r\n'],
      ['acc', ':1\r\n'],
      ['aec', ':0\r\n'],
      ['xyz', ':1\r\n'],
      ['xz', ':0\r\n'],
      // A channel whose *name* looks like the pattern does not match it.
      ['a[b-d]c', ':0\r\n'],
    ]) {
      expect(h.run('PUBLISH', channel, 'v'), channel).toBe(expected);
    }
  });
});

describe('subscriber mode', () => {
  const refused = [
    ['GET', 'k'],
    ['SET', 'k', 'v'],
    ['SELECT', '1'],
    ['MULTI'],
    ['WATCH', 'k'],
    ['ECHO', 'hi'],
    ['DBSIZE'],
    ['SCAN', '0'],
    // The two that surprise: both carry the `pubsub` flag and are still refused.
    ['PUBLISH', 'ch', 'x'],
    ['PUBSUB', 'CHANNELS'],
  ];

  it.each(refused)('refuses %s', (...argv) => {
    sub.run('SUBSCRIBE', 'ch');
    expect(sub.runExpectingError(...argv)).toBe(
      `ERR Can't execute '${argv[0].toLowerCase()}': only (P)SUBSCRIBE / (P)UNSUBSCRIBE / PING / QUIT are allowed in this context`,
    );
  });

  it('allows the four subscribe commands and PING', () => {
    sub.run('SUBSCRIBE', 'ch');
    expect(sub.runExpectingError('SUBSCRIBE', 'more')).toBeNull();
    expect(sub.runExpectingError('PSUBSCRIBE', 'p*')).toBeNull();
    expect(sub.runExpectingError('PUNSUBSCRIBE', 'p*')).toBeNull();
    expect(sub.runExpectingError('UNSUBSCRIBE', 'more')).toBeNull();
    expect(sub.runExpectingError('PING')).toBeNull();
  });

  it('changes what PING answers', () => {
    // `+PONG` becomes a two-element array with a lower-case `pong`.
    expect(sub.run('PING')).toBe('+PONG\r\n');

    sub.run('SUBSCRIBE', 'ch');
    expect(sub.run('PING')).toBe('*2\r\n$4\r\npong\r\n$0\r\n\r\n');
    expect(sub.run('PING', 'hello')).toBe('*2\r\n$4\r\npong\r\n$5\r\nhello\r\n');
    // …but the argument count is still checked.
    expect(sub.runExpectingError('PING', 'a', 'b')).toBe(
      "ERR wrong number of arguments for 'ping' command",
    );
  });

  it('needs both channels and patterns empty before it lets go', () => {
    sub.run('SUBSCRIBE', 'ch');
    sub.run('PSUBSCRIBE', 'p*');

    sub.run('UNSUBSCRIBE', 'ch');
    // The channel is gone but a pattern remains, so the connection is still locked.
    expect(sub.runExpectingError('GET', 'k')).toContain("Can't execute 'get'");

    sub.run('PUNSUBSCRIBE', 'p*');
    expect(sub.run('GET', 'k')).toBe('$-1\r\n');
  });

  it('poisons a transaction when the refusal happens at queue time', () => {
    // The gate sits before the MULTI queueing decision, exactly as in Redis, so a
    // refused command inside a transaction behaves like a bad argument count.
    sub.run('MULTI');
    sub.run('SUBSCRIBE', 'ch');
    sub.run('EXEC');

    expect(sub.client.inSubscriberMode).toBe(true);
    expect(sub.runExpectingError('MULTI')).toContain("Can't execute 'multi'");
  });
});

describe('PUBSUB', () => {
  beforeEach(() => {
    sub.run('SUBSCRIBE', 'news', 'sport');
    other.run('SUBSCRIBE', 'news');
    h.newClient().run('PSUBSCRIBE', 'ne*', 'sp*');
  });

  it('lists active channels', () => {
    const reply = h.run('PUBSUB', 'CHANNELS');
    expect(reply).toContain('news');
    expect(reply).toContain('sport');
    expect(reply.startsWith('*2\r\n')).toBe(true);
  });

  it('does not count patterns as channels', () => {
    expect(h.run('PUBSUB', 'CHANNELS')).not.toContain('ne*');
  });

  it('filters channels by glob', () => {
    expect(h.run('PUBSUB', 'CHANNELS', 'ne*')).toBe('*1\r\n$4\r\nnews\r\n');
    expect(h.run('PUBSUB', 'CHANNELS', 'zzz*')).toBe('*0\r\n');
  });

  it('reports subscriber counts as a flat array, zero included', () => {
    expect(h.run('PUBSUB', 'NUMSUB', 'news', 'sport', 'zzz')).toBe(
      '*6\r\n$4\r\nnews\r\n:2\r\n$5\r\nsport\r\n:1\r\n$3\r\nzzz\r\n:0\r\n',
    );
    expect(h.run('PUBSUB', 'NUMSUB')).toBe('*0\r\n');
  });

  it('counts pattern subscriptions, not distinct patterns', () => {
    // Two clients on the same pattern make this 2. The obvious implementation — a set
    // of patterns — answers 1 and is wrong. Verified against the reference.
    expect(h.run('PUBSUB', 'NUMPAT')).toBe(':2\r\n');

    h.newClient().run('PSUBSCRIBE', 'ne*');
    expect(h.run('PUBSUB', 'NUMPAT')).toBe(':3\r\n');
  });

  it('takes its subcommand case-insensitively', () => {
    expect(h.run('PUBSUB', 'numpat')).toBe(h.run('PUBSUB', 'NUMPAT'));
  });

  it('answers HELP', () => {
    expect(h.run('PUBSUB', 'HELP')).toBe(
      '*4\r\n' +
        '+PUBSUB <subcommand> arg arg ... arg. Subcommands are:\r\n' +
        '+CHANNELS [<pattern>] -- Return the currently active channels matching a pattern (default: all).\r\n' +
        '+NUMPAT -- Return number of subscriptions to patterns.\r\n' +
        '+NUMSUB [channel-1 .. channel-N] -- Returns the number of subscribers for the specified channels (excluding patterns, default: none).\r\n',
    );
  });

  it('uses one message for an unknown subcommand and a bad argument count', () => {
    const message = (sub2) =>
      `ERR Unknown subcommand or wrong number of arguments for '${sub2}'. Try PUBSUB HELP.`;

    expect(h.runExpectingError('PUBSUB', 'BOGUS')).toBe(message('BOGUS'));
    // Echoed exactly as typed, not upper-cased.
    expect(h.runExpectingError('PUBSUB', 'bogus')).toBe(message('bogus'));
    // A real subcommand with the wrong arity gets the same wording.
    expect(h.runExpectingError('PUBSUB', 'NUMPAT', 'extra')).toBe(message('NUMPAT'));
    expect(h.runExpectingError('PUBSUB', 'CHANNELS', 'a', 'b')).toBe(message('CHANNELS'));
    expect(h.runExpectingError('PUBSUB', 'HELP', 'extra')).toBe(message('HELP'));
  });

  it('needs a subcommand', () => {
    expect(h.runExpectingError('PUBSUB')).toBe(
      "ERR wrong number of arguments for 'pubsub' command",
    );
  });
});

describe('cleanup', () => {
  it('releases every channel and pattern when a client goes', () => {
    sub.run('SUBSCRIBE', 'leaving', 'shared');
    sub.run('PSUBSCRIBE', 'lea*');
    other.run('SUBSCRIBE', 'shared');

    expect(h.run('PUBSUB', 'NUMSUB', 'shared')).toBe('*2\r\n$6\r\nshared\r\n:2\r\n');

    h.pubsub.releaseClient(sub.client);

    expect(h.run('PUBSUB', 'CHANNELS')).toBe('*1\r\n$6\r\nshared\r\n');
    expect(h.run('PUBSUB', 'NUMSUB', 'shared', 'leaving')).toBe(
      '*4\r\n$6\r\nshared\r\n:1\r\n$7\r\nleaving\r\n:0\r\n',
    );
    expect(h.run('PUBSUB', 'NUMPAT')).toBe(':0\r\n');
    expect(sub.client.inSubscriberMode).toBe(false);
  });

  it('leaves other subscribers of the same channel alone', () => {
    sub.run('SUBSCRIBE', 'shared');
    other.run('SUBSCRIBE', 'shared');
    h.pubsub.releaseClient(sub.client);

    expect(h.run('PUBLISH', 'shared', 'x')).toBe(':1\r\n');
    expect(pushed(other)).toContain('shared');
    expect(pushed(sub)).toBe('');
  });
});
