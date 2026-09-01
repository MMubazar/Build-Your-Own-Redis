import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startTestServer } from '../helpers/test-server.js';

const run = promisify(execFile);

/**
 * Authentication over real sockets.
 *
 * The unit suite covers the semantics and the differential harness compares 70 replies
 * against a live Redis. What is left here is what only a real server shows: that a
 * connection carries its own authentication state across a pipeline and across
 * reconnects, that `QUIT` works without it, and that `redis-cli -a` gets in.
 */

const PASSWORD = 'correct horse battery staple';

const multibulk = (...args) =>
  `*${args.length}\r\n${args
    .map((arg) => `$${Buffer.byteLength(arg, 'latin1')}\r\n${arg}\r\n`)
    .join('')}`;

/** @type {Awaited<ReturnType<typeof startTestServer>>} */
let harness;

beforeAll(async () => {
  harness = await startTestServer({ overrides: { 'auth.password': PASSWORD } });
});

afterAll(async () => {
  await harness?.stop();
});

describe('over a socket', () => {
  it('refuses a command and accepts it after AUTH', async () => {
    const client = await harness.connect();

    client.send(multibulk('SET', 'k', 'v'));
    expect(await client.readUntil('NOAUTH')).toBe('-NOAUTH Authentication required.\r\n');

    client.clear();
    client.send(multibulk('AUTH', PASSWORD) + multibulk('SET', 'k', 'v') + multibulk('GET', 'k'));
    expect(await client.readUntil('$1')).toBe('+OK\r\n+OK\r\n$1\r\nv\r\n');
  });

  it('applies the gate inside a pipeline, command by command', async () => {
    // The whole pipeline arrives in one packet, and the `AUTH` in the middle has to
    // take effect for the commands behind it — the gate is per command, not per read.
    const client = await harness.connect();
    client.send(
      multibulk('PING') + multibulk('AUTH', PASSWORD) + multibulk('PING') + multibulk('PING'),
    );

    expect(await client.readUntil((text) => (text.match(/PONG/g) ?? []).length === 2)).toBe(
      '-NOAUTH Authentication required.\r\n+OK\r\n+PONG\r\n+PONG\r\n',
    );
  });

  it('keeps authentication per connection', async () => {
    const authenticated = await harness.connect();
    const anonymous = await harness.connect();

    authenticated.send(multibulk('AUTH', PASSWORD));
    await authenticated.readUntil('+OK');

    anonymous.send(multibulk('PING'));
    expect(await anonymous.readUntil('NOAUTH')).toContain('NOAUTH');
  });

  it('forgets authentication when the connection goes', async () => {
    const first = await harness.connect();
    first.send(multibulk('AUTH', PASSWORD));
    await first.readUntil('+OK');
    first.close();

    const second = await harness.connect();
    second.send(multibulk('PING'));
    expect(await second.readUntil('NOAUTH')).toContain('NOAUTH');
  });

  it('lets QUIT through unauthenticated', async () => {
    // `QUIT` never reaches the command table, so it needs no exemption flag — and the
    // reference does answer it on an unauthenticated connection. Verified.
    const client = await harness.connect();
    client.send(multibulk('QUIT'));

    expect(await client.readUntil('+OK')).toBe('+OK\r\n');
    await expect.poll(() => client.isClosed).toBe(true);
  });

  it('reports an unknown command as unknown, not as NOAUTH', async () => {
    const client = await harness.connect();
    client.send(multibulk('NOSUCHCOMMAND'));
    expect(await client.readUntil('-ERR')).toContain('unknown command');
  });
});

describe('the server with no password', () => {
  it('needs no AUTH at all', async () => {
    const openServer = await startTestServer();
    try {
      const client = await openServer.connect();
      client.send(multibulk('PING'));
      expect(await client.readUntil('+PONG')).toBe('+PONG\r\n');

      client.clear();
      client.send(multibulk('AUTH', 'anything'));
      expect(await client.readUntil('-ERR')).toContain('without any password configured');
    } finally {
      await openServer.stop();
    }
  });
});

/**
 * The real client, which knows about `-a` and about `NOAUTH`.
 *
 * Skipped when `redis-cli` is absent, which is a real gap when it happens rather than
 * a pass.
 */
async function hasRedisCli() {
  try {
    await run('redis-cli', ['--version']);
    return true;
  } catch {
    return false;
  }
}

const available = await hasRedisCli();

describe.skipIf(!available)('redis-cli', () => {
  it('gets in with -a', async () => {
    const { stdout } = await run('redis-cli', [
      '-p',
      String(harness.port),
      '-a',
      PASSWORD,
      '--no-auth-warning',
      'PING',
    ]);
    expect(stdout.trim()).toBe('PONG');
  });

  it('is refused without one', async () => {
    const { stdout } = await run('redis-cli', ['-p', String(harness.port), 'PING']);
    expect(stdout).toContain('NOAUTH');
  });

  it('is refused with the wrong one', async () => {
    const { stdout, stderr } = await run('redis-cli', [
      '-p',
      String(harness.port),
      '-a',
      'wrong',
      '--no-auth-warning',
      'PING',
    ]);
    const output = stdout + stderr;

    // redis-cli swallows the `WRONGPASS` itself and prints its own warning, then sends
    // the command anyway — so what proves the rejection worked is the *second* reply.
    expect(output).toContain('AUTH failed');
    expect(output).toContain('NOAUTH');
  });
});
