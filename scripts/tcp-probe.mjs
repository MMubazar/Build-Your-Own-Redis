#!/usr/bin/env node
/**
 * Raw TCP probe for a running MyRedis (or any Redis).
 *
 * Sends the given lines verbatim and prints the reply with escapes visible, so a
 * wrong length prefix or a missing CRLF is obvious rather than swallowed by a
 * terminal. Useful precisely because it is *not* a Redis client: it never parses,
 * normalises, or forgives.
 *
 * Usage:
 *   node scripts/tcp-probe.mjs 'PING' 'ECHO hi'
 *   node scripts/tcp-probe.mjs --port 6380 --raw 'PING'
 *   node scripts/tcp-probe.mjs --port 6380 --wait 800 'ECHO "hello world"'
 *
 * Options:
 *   --host <host>   default 127.0.0.1
 *   --port <port>   default 6379 (or REDIS_PORT)
 *   --wait <ms>     how long to keep reading after the last line, default 300
 *   --raw           print the reply bytes unescaped
 */
import net from 'node:net';

const argv = process.argv.slice(2);
const options = {
  host: '127.0.0.1',
  port: Number(process.env.REDIS_PORT ?? 6379),
  wait: 300,
  raw: false,
};
const lines = [];

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--host') options.host = argv[++i];
  else if (arg === '--port') options.port = Number(argv[++i]);
  else if (arg === '--wait') options.wait = Number(argv[++i]);
  else if (arg === '--raw') options.raw = true;
  else if (arg === '--help' || arg === '-h') {
    process.stdout.write(
      'usage: node scripts/tcp-probe.mjs [--host H] [--port P] [--wait MS] [--raw] <line>...\n',
    );
    process.exit(0);
  } else lines.push(arg);
}

if (lines.length === 0) lines.push('PING');

const socket = net.connect({ host: options.host, port: options.port });
const chunks = [];

socket.on('connect', () => {
  process.stdout.write(`connected to ${options.host}:${options.port}\n`);
  for (const line of lines) {
    process.stdout.write(`> ${line}\n`);
    socket.write(`${line}\r\n`);
  }
  setTimeout(() => socket.end(), options.wait);
});

socket.on('data', (chunk) => chunks.push(chunk));

socket.on('error', (err) => {
  process.stderr.write(`socket error: ${err.code ?? err.message}\n`);
  process.exitCode = 1;
});

socket.on('close', () => {
  const reply = Buffer.concat(chunks);
  process.stdout.write(`< ${reply.length} bytes\n`);
  if (options.raw) {
    process.stdout.write(reply.toString('latin1'));
    if (reply.length > 0) process.stdout.write('\n');
    return;
  }
  // Show CR/LF explicitly: an off-by-one length prefix is invisible otherwise.
  process.stdout.write(
    `${reply.toString('latin1').replaceAll('\r', '\\r').replaceAll('\n', '\\n\n')}\n`,
  );
});
