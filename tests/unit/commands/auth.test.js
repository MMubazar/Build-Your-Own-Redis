import { describe, it, expect, beforeEach } from 'vitest';
import { createCommandHarness } from '../../helpers/command-harness.js';
import { secretsMatch } from '@myredis/shared/util';

/**
 * `AUTH`, and the gate every other command passes through.
 *
 * Two harnesses, because authentication only exists when a password is configured and
 * half the interesting behaviour is what happens when one is not.
 *
 * `pnpm verify:auth` re-checks 70 of these against a live Redis — reconfiguring the
 * reference with `CONFIG SET requirepass` to do it — and this file is the fast half.
 */

const PASSWORD = 'correct horse battery staple';

/** @type {ReturnType<typeof createCommandHarness>} */
let open;
/** @type {ReturnType<typeof createCommandHarness>} */
let locked;

beforeEach(() => {
  open = createCommandHarness();
  locked = createCommandHarness({ overrides: { 'auth.password': PASSWORD } });
});

describe('with no password configured', () => {
  it('starts every connection authenticated', () => {
    expect(open.client.authenticated).toBe(true);
    expect(open.run('PING')).toBe('+PONG\r\n');
    expect(open.run('SET', 'k', 'v')).toBe('+OK\r\n');
  });

  it('refuses the one-argument form with a very specific complaint', () => {
    // Long, and quoted exactly: an operator grepping for this string must find the
    // same message real Redis would have given them.
    expect(open.runExpectingError('AUTH', 'anything')).toBe(
      'ERR AUTH <password> called without any password configured for the default user. ' +
        'Are you sure your configuration is correct?',
    );
  });

  it('accepts the two-argument form for the default user, with any password', () => {
    // Not a shortcut: a `default` user with no password carries `nopass`, and `nopass`
    // accepts anything at all. Verified against the reference.
    expect(open.run('AUTH', 'default', 'anything')).toBe('+OK\r\n');
    expect(open.run('AUTH', 'default', '')).toBe('+OK\r\n');
  });

  it('still refuses any other user', () => {
    expect(open.runExpectingError('AUTH', 'other', 'anything')).toBe(
      'WRONGPASS invalid username-password pair',
    );
    // Usernames are case-sensitive, so this is a different user.
    expect(open.runExpectingError('AUTH', 'DEFAULT', 'anything')).toBe(
      'WRONGPASS invalid username-password pair',
    );
  });
});

describe('with a password configured', () => {
  it('starts every connection unauthenticated', () => {
    expect(locked.client.authenticated).toBe(false);
  });

  const refused = [
    ['PING'],
    ['GET', 'k'],
    ['SET', 'k', 'v'],
    ['DBSIZE'],
    ['MULTI'],
    ['EXEC'],
    ['SUBSCRIBE', 'ch'],
    ['PUBLISH', 'ch', 'x'],
    ['SCAN', '0'],
    ['WATCH', 'k'],
    ['ECHO', 'hi'],
    ['BLPOP', 'q', '0'],
  ];

  it.each(refused)('refuses %s', (...argv) => {
    const reply = locked.runExpectingError(...argv);
    // `EXEC` is the one exception: rejecting it produces an `EXECABORT` carrying the
    // reason, not the reason on its own.
    if (argv[0] === 'EXEC') {
      expect(reply).toBe(
        'EXECABORT Transaction discarded because of: NOAUTH Authentication required.',
      );
    } else {
      expect(reply).toBe('NOAUTH Authentication required.');
    }
  });

  it('checks lookup and arity before authentication', () => {
    // Which is why a typo is reported as a typo rather than hidden behind NOAUTH.
    // Verified: the reference orders these the same way.
    expect(locked.runExpectingError('NOSUCHCOMMAND', 'x')).toContain('unknown command');
    expect(locked.runExpectingError('GET')).toBe("ERR wrong number of arguments for 'get' command");
    expect(locked.runExpectingError('AUTH')).toBe(
      "ERR wrong number of arguments for 'auth' command",
    );
  });

  it('accepts the right password', () => {
    expect(locked.run('AUTH', PASSWORD)).toBe('+OK\r\n');
    expect(locked.client.authenticated).toBe(true);
    expect(locked.run('PING')).toBe('+PONG\r\n');
  });

  it('accepts the two-argument form for the default user', () => {
    expect(locked.run('AUTH', 'default', PASSWORD)).toBe('+OK\r\n');
    expect(locked.client.authenticated).toBe(true);
  });

  const wrong = [
    ['a wrong password', ['AUTH', 'wrong']],
    ['an empty password', ['AUTH', '']],
    ['the right password for the wrong user', ['AUTH', 'other', PASSWORD]],
    ['a wrong password for the right user', ['AUTH', 'default', 'wrong']],
    ['a case-different username', ['AUTH', 'DEFAULT', PASSWORD]],
    ['a password with trailing space', ['AUTH', `${PASSWORD} `]],
    ['a truncated password', ['AUTH', PASSWORD.slice(0, -1)]],
    ['a lengthened password', ['AUTH', `${PASSWORD}x`]],
  ];

  it.each(wrong)('rejects %s', (_label, argv) => {
    // One message for every failure. Distinguishing "no such user" from "wrong
    // password" would let a client enumerate usernames.
    expect(locked.runExpectingError(...argv)).toBe('WRONGPASS invalid username-password pair');
    expect(locked.client.authenticated).toBe(false);
  });

  it('rejects more than two arguments as a syntax error', () => {
    expect(locked.runExpectingError('AUTH', 'a', 'b', 'c')).toBe('ERR syntax error');
  });

  it('does not un-authenticate on a later failure', () => {
    locked.run('AUTH', PASSWORD);
    expect(locked.runExpectingError('AUTH', 'wrong')).toContain('WRONGPASS');

    // Still authenticated. Verified against the reference.
    expect(locked.client.authenticated).toBe(true);
    expect(locked.run('PING')).toBe('+PONG\r\n');
  });

  it('authenticates one connection without affecting another', () => {
    const other = locked.newClient();
    locked.run('AUTH', PASSWORD);

    expect(locked.run('PING')).toBe('+PONG\r\n');
    expect(other.runExpectingError('PING')).toBe('NOAUTH Authentication required.');
  });
});

describe('interaction with the other gates', () => {
  it('is queueable inside a transaction', () => {
    locked.run('AUTH', PASSWORD);
    locked.run('MULTI');
    expect(locked.run('AUTH', PASSWORD)).toBe('+QUEUED\r\n');
    expect(locked.run('PING')).toBe('+QUEUED\r\n');
    expect(locked.run('EXEC')).toBe('*2\r\n+OK\r\n+PONG\r\n');
  });

  it('reports a failure inside a transaction as an element, not an abort', () => {
    // `AUTH wrong` queues fine — it is a valid command with a valid argument count —
    // and fails at run time, so the rest of the transaction still happens.
    locked.run('AUTH', PASSWORD);
    locked.run('MULTI');
    locked.run('AUTH', 'wrong');
    locked.run('PING');

    expect(locked.run('EXEC')).toBe('*2\r\n-WRONGPASS invalid username-password pair\r\n+PONG\r\n');
  });

  it('is refused in subscriber mode despite being exempt from the auth check', () => {
    // Two separate gates, checked in order: `AUTH` clears the first by carrying
    // `no-auth`, and is then stopped by the second.
    locked.run('AUTH', PASSWORD);
    locked.run('SUBSCRIBE', 'ch');

    expect(locked.runExpectingError('AUTH', PASSWORD)).toBe(
      "ERR Can't execute 'auth': only (P)SUBSCRIBE / (P)UNSUBSCRIBE / PING / QUIT are allowed in this context",
    );
  });
});

describe('flags', () => {
  it('marks only AUTH as exempt', () => {
    // Phase 1 guessed that `PING` was exempt too. It is not: `COMMAND INFO ping` on the
    // reference lists no `no_auth`, and an unauthenticated `PING` really does answer
    // NOAUTH. The guess sat in the code until this phase had a way to check it.
    const exempt = locked.registry
      .names()
      .filter((n) => locked.registry.lookup(n).hasFlag('no-auth'));
    expect(exempt).toEqual(['AUTH']);
  });
});

describe('the password comparison', () => {
  it('is exact', () => {
    expect(secretsMatch('abc', 'abc')).toBe(true);
    expect(secretsMatch('abc', 'abd')).toBe(false);
    expect(secretsMatch('abc', 'ab')).toBe(false);
    expect(secretsMatch('', '')).toBe(true);
    expect(secretsMatch('', 'a')).toBe(false);
  });

  it('handles bytes above ASCII and embedded NULs', () => {
    const secret = `pre${String.fromCharCode(0)}fix${String.fromCharCode(0xff)}`;
    expect(secretsMatch(secret, secret)).toBe(true);
    expect(secretsMatch(secret, 'prefix')).toBe(false);
  });

  it('takes about the same time whether the first byte matches or the last', () => {
    // Not a proof — a timing test on a shared machine cannot be one — but it does catch
    // the failure mode that matters: an early-exit comparison shows an order-of-
    // magnitude difference here, not the small one a constant-time compare gives.
    const secret = 'z'.repeat(4096);
    const differsFirst = `a${'z'.repeat(4095)}`;
    const differsLast = `${'z'.repeat(4095)}a`;

    const measure = (candidate) => {
      const started = process.hrtime.bigint();
      for (let i = 0; i < 2000; i += 1) secretsMatch(candidate, secret);
      return Number(process.hrtime.bigint() - started);
    };
    measure(secret); // warm up

    const ratio = measure(differsFirst) / measure(differsLast);
    expect(ratio).toBeGreaterThan(0.2);
    expect(ratio).toBeLessThan(5);
  });
});
