#!/usr/bin/env node
/**
 * Starts and stops a **disposable** reference Redis for protocol verification.
 *
 * ## Why this script exists
 *
 * During Phase 2 development, fixture capture was pointed at the Redis already
 * running on the default port and a `FLUSHDB` destroyed its contents. Verification
 * needs a server that can be written to freely, so the tooling now provides one
 * instead of leaving the choice to whoever is at the keyboard.
 *
 * The instance it starts is safe to abuse:
 *   - a non-default port (6390), so it cannot collide with a real deployment
 *   - `--save ''` and `--appendonly no`, so nothing is ever written to disk
 *   - its own `--dir` under the system temp directory
 *   - a pidfile, so `stop` kills exactly the process this script started
 *
 * ## Usage
 *
 * ```bash
 * node scripts/reference-redis.mjs start
 * node scripts/reference-redis.mjs status
 * node scripts/reference-redis.mjs stop
 * ```
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

const PORT = Number(process.env.REFERENCE_REDIS_PORT ?? 6390);
const STATE_FILE = join(tmpdir(), `myredis-reference-${PORT}.json`);

const command = process.argv[2] ?? 'status';

/** Resolves true when something answers PING on `port`. */
function ping(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(500);
    socket.on('connect', () => socket.write('PING\r\n'));
    socket.on('data', (chunk) => finish(chunk.toString('latin1').startsWith('+PONG')));
    socket.on('error', () => finish(false));
    socket.on('timeout', () => finish(false));
  });
}

function readState() {
  if (!existsSync(STATE_FILE)) return null;
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * `--load-rdb <file>` starts the reference with a snapshot already in place.
 *
 * That is how Phase 12 checks its writer: MyRedis produces a file, a real Redis is
 * pointed at it, and every key is read back and compared. Nothing else can prove a
 * binary format is right — a self-written reader would agree with a self-written writer
 * about any mistake they happened to share.
 */
const LOAD_RDB = (() => {
  const at = process.argv.indexOf('--load-rdb');
  return at === -1 ? null : process.argv[at + 1];
})();

async function start() {
  if (await ping(PORT)) {
    process.stdout.write(`reference Redis already answering on port ${PORT}\n`);
    return 0;
  }

  const which = spawnSync('redis-server', ['--version'], { encoding: 'utf8' });
  if (which.error) {
    process.stderr.write(
      'redis-server is not installed. Differential verification will be skipped;\n' +
        'install it (apt install redis-server / brew install redis) to enable it.\n',
    );
    return 1;
  }

  const dir = mkdtempSync(join(tmpdir(), 'myredis-reference-'));
  const pidfile = join(dir, 'redis.pid');

  if (LOAD_RDB !== null) {
    if (!existsSync(LOAD_RDB)) {
      process.stderr.write(`no such snapshot: ${LOAD_RDB}\n`);
      rmSync(dir, { recursive: true, force: true });
      return 1;
    }
    // Copied rather than pointed at, so the server cannot overwrite the file under
    // test — and so the temp directory stays the only thing it touches.
    writeFileSync(join(dir, 'dump.rdb'), readFileSync(LOAD_RDB));
  }

  const result = spawnSync(
    'redis-server',
    [
      '--port',
      String(PORT),
      '--bind',
      '127.0.0.1',
      // Nothing this server holds is worth keeping, and nothing it holds should
      // ever land on disk.
      '--save',
      '',
      '--appendonly',
      'no',
      '--dir',
      dir,
      '--pidfile',
      pidfile,
      '--daemonize',
      'yes',
    ],
    { encoding: 'utf8' },
  );

  if (result.status !== 0) {
    process.stderr.write(`failed to start redis-server: ${result.stderr || result.stdout}\n`);
    rmSync(dir, { recursive: true, force: true });
    return 1;
  }

  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await ping(PORT)) {
      const pid = existsSync(pidfile) ? Number(readFileSync(pidfile, 'utf8').trim()) : null;
      writeFileSync(STATE_FILE, JSON.stringify({ port: PORT, dir, pidfile, pid }, null, 2));
      process.stdout.write(
        `reference Redis ${which.stdout.trim().split(' ')[2] ?? ''} listening on 127.0.0.1:${PORT}\n` +
          `  data dir: ${dir} (persistence disabled)\n` +
          `  stop it with: node scripts/reference-redis.mjs stop\n`,
      );
      return 0;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }

  process.stderr.write(`redis-server did not become reachable on port ${PORT}\n`);
  return 1;
}

async function stop() {
  const state = readState();
  if (!state) {
    process.stdout.write(`no reference Redis recorded for port ${PORT}\n`);
    return 0;
  }

  if (state.pid) {
    try {
      process.kill(state.pid, 'SIGTERM');
      process.stdout.write(`stopped reference Redis (pid ${state.pid})\n`);
    } catch (err) {
      if (err.code !== 'ESRCH') throw err;
      process.stdout.write(`reference Redis (pid ${state.pid}) was already gone\n`);
    }
  }

  rmSync(state.dir, { recursive: true, force: true });
  rmSync(STATE_FILE, { force: true });
  return 0;
}

async function status() {
  const reachable = await ping(PORT);
  const state = readState();
  process.stdout.write(
    `port ${PORT}: ${reachable ? 'reachable' : 'not reachable'}` +
      (state ? ` (started by this script, pid ${state.pid ?? 'unknown'})` : '') +
      '\n',
  );
  return reachable ? 0 : 1;
}

const actions = { start, stop, status };
if (!Object.hasOwn(actions, command)) {
  process.stderr.write(`unknown command '${command}'. Use start, stop or status.\n`);
  process.exit(2);
}
process.exit(await actions[command]());
