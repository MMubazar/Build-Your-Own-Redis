#!/usr/bin/env node
/**
 * Differential verification of the glob matcher against a real Redis.
 *
 * `MATCH` semantics look obvious and are not: reversed ranges, `[a-]`, `!` failing to
 * negate, `*` not matching the empty string. Rather than trust a reading of
 * `stringmatchlen`, this drives every (pattern, subject) pair through the reference
 * server and compares its answer to `globMatch`.
 *
 * The trick that makes it cheap: load every subject as a member of one set, then
 * `SSCAN key 0 MATCH p` is a pure batch pattern test — one round trip per pattern
 * returns the whole set of subjects that pattern accepts.
 *
 * Requires the disposable reference server: `pnpm reference:start`. It is never
 * pointed at 6379 — see the header of `scripts/reference-redis.mjs`.
 *
 *   node scripts/verify-glob.mjs [--port 6390] [--verbose]
 */
import net from 'node:net';
import { globMatch, isMatchAllPattern } from '../packages/shared/src/util/glob.js';

const args = process.argv.slice(2);
const PORT = Number(args[args.indexOf('--port') + 1]) || 6390;
const VERBOSE = args.includes('--verbose');

const SET_KEY = '__glob_probe__';

const byte = (code) => String.fromCharCode(code);

/**
 * Subjects, chosen to exercise every branch and to put every metacharacter on the
 * data side of the comparison. Bytes above 0x7f are built from char codes so this
 * file stays pure ASCII.
 */
const SUBJECTS = [
  '',
  'a',
  'b',
  'c',
  'A',
  'B',
  'Z',
  '1',
  '9',
  '-',
  '_',
  '^',
  '`',
  '!',
  '.',
  '*',
  '?',
  '[',
  ']',
  '\\',
  '/',
  ':',
  ' ',
  'aa',
  'ab',
  'ba',
  'aaa',
  'aab',
  'abc',
  'abd',
  'aXc',
  'a.c',
  'a-c',
  'a*c',
  'a?c',
  'a[c',
  'a]c',
  'a\\c',
  'a^c',
  'ab]',
  '[ab]',
  'a-',
  '-a',
  'ab*',
  '*ab',
  'user:1',
  'user:10',
  'user:100',
  'user:1:name',
  'session',
  'sessions',
  'SESSION',
  'aaaaaaaaaaaaaaaaaaaa',
  'aaaaaaaaaaaaaaaaaaaab',
  'a b',
  '\t',
  byte(0x00),
  `a${byte(0x00)}c`,
  byte(0xff),
  byte(0x80),
  `k${byte(0xff)}z`,
  `caf${byte(0xe9)}`,
];

/** Patterns: anything a client might plausibly send, plus every trap. */
const PATTERNS = [
  '*',
  '**',
  '***',
  '',
  'a',
  'abc',
  'a*',
  '*a',
  '*a*',
  'a*c',
  'a**c',
  '*a*b*',
  '?',
  '??',
  '???',
  'a?',
  '?a',
  'a?c',
  '?*',
  '*?',
  '?*?',
  '[ab]',
  '[abc]',
  '[a-c]',
  '[c-a]',
  '[A-Za-z]',
  '[0-9]',
  '[^a]',
  '[^ab]',
  '[^a-c]',
  '[!ab]',
  '[a-]',
  '[-a]',
  '[]',
  '[^]',
  '[a',
  '[^a',
  '[a-',
  'a]',
  '[[]',
  '[]]',
  '[\\]]',
  '[*]',
  '[?]',
  '\\*',
  '\\?',
  '\\[',
  '\\\\',
  '\\a',
  '\\',
  'a\\*c',
  'a\\?c',
  'a\\\\c',
  '[ab]*',
  '*[ab]',
  'a[b-d]c',
  'a[^b]c',
  'user:*',
  'user:?',
  'user:1*',
  'user:*:name',
  'session*',
  'a*a*a*a*a*b',
  'a*a*a*a*a*a*a*c',
  ' ',
  'a b',
  '\t',
  byte(0x00),
  `a${byte(0x00)}c`,
  byte(0xff),
  `*${byte(0xff)}*`,
  'caf?',
  `caf${byte(0xe9)}`,
  `[${byte(0xe0)}-${byte(0xff)}]`,
  '[^ ]',
  `k?z`,
];

function encode(...parts) {
  let out = `*${parts.length}\r\n`;
  for (const part of parts) {
    out += `$${Buffer.byteLength(part, 'latin1')}\r\n${part}\r\n`;
  }
  return out;
}

/** A minimal RESP reader: enough for `+`, `-`, `:`, `$` and nested `*`. */
function parseReply(buffer, at) {
  const lineEnd = buffer.indexOf('\r\n', at, 'latin1');
  if (lineEnd === -1) return null;
  const type = buffer[at];
  const head = buffer.toString('latin1', at + 1, lineEnd);
  const after = lineEnd + 2;

  if (type === 0x2b || type === 0x2d || type === 0x3a) return { value: head, next: after };

  if (type === 0x24) {
    const length = Number(head);
    if (length === -1) return { value: null, next: after };
    if (buffer.length < after + length + 2) return null;
    return { value: buffer.toString('latin1', after, after + length), next: after + length + 2 };
  }

  if (type === 0x2a) {
    const count = Number(head);
    if (count === -1) return { value: null, next: after };
    const items = [];
    let cursor = after;
    for (let i = 0; i < count; i += 1) {
      const item = parseReply(buffer, cursor);
      if (item === null) return null;
      items.push(item.value);
      cursor = item.next;
    }
    return { value: items, next: cursor };
  }

  throw new Error(`unexpected reply byte 0x${type.toString(16)}`);
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let buffer = Buffer.alloc(0);
    const waiting = [];

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (waiting.length > 0 && buffer.length > 0) {
        const reply = parseReply(buffer, 0);
        if (reply === null) break;
        buffer = buffer.subarray(reply.next);
        waiting.shift().resolve(reply.value);
      }
    });
    socket.on('error', (error) => {
      while (waiting.length > 0) waiting.shift().reject(error);
      reject(error);
    });
    socket.once('connect', () =>
      resolve({
        command: (...parts) =>
          new Promise((res, rej) => {
            waiting.push({ resolve: res, reject: rej });
            socket.write(Buffer.from(encode(...parts), 'latin1'));
          }),
        close: () => socket.end(),
      }),
    );
  });
}

/** A full SSCAN iteration, so the harness is correct whatever the set's encoding. */
async function sscanAll(client, pattern) {
  const seen = new Set();
  let cursor = '0';
  let guard = 0;
  do {
    const reply = await client.command('SSCAN', SET_KEY, cursor, 'MATCH', pattern, 'COUNT', '1000');
    cursor = reply[0];
    for (const member of reply[1]) seen.add(member);
    if (guard++ > 10_000) throw new Error('SSCAN did not terminate');
  } while (cursor !== '0');
  return seen;
}

const show = (text) =>
  JSON.stringify(text).replace(/[^\x20-\x7e]/g, (ch) => {
    const code = ch.charCodeAt(0).toString(16).padStart(2, '0');
    return `\\x${code}`;
  });

async function main() {
  let client;
  try {
    client = await connect(PORT);
  } catch {
    console.error(
      `\nCannot reach a reference Redis on port ${PORT}.\n` +
        `Start the disposable one with:  pnpm reference:start\n`,
    );
    process.exit(2);
  }

  const version = (await client.command('INFO', 'server'))
    .split('\r\n')
    .find((line) => line.startsWith('redis_version:'));
  console.log(`\nReference on port ${PORT} - ${version}`);

  const unique = [...new Set(SUBJECTS)];
  if (unique.length !== SUBJECTS.length) {
    throw new Error(
      `SUBJECTS contains duplicates: ${SUBJECTS.length} entries, ${unique.length} distinct`,
    );
  }

  // The empty string is a legal set member, so every subject fits in one set.
  await client.command('DEL', SET_KEY);
  await client.command('SADD', SET_KEY, ...SUBJECTS);
  const loaded = Number(await client.command('SCARD', SET_KEY));
  if (loaded !== SUBJECTS.length) {
    throw new Error(`expected ${SUBJECTS.length} members, the set holds ${loaded}`);
  }

  let compared = 0;
  const failures = [];

  for (const pattern of PATTERNS) {
    const expected = await sscanAll(client, pattern);
    const patternBytes = Buffer.from(pattern, 'latin1');
    // The call-site shortcut is semantics, not optimisation: a lone `*` bypasses
    // matching entirely, which is the only reason it accepts the empty subject.
    const matchAll = isMatchAllPattern(patternBytes);

    for (const subject of SUBJECTS) {
      compared += 1;
      const mine = matchAll || globMatch(patternBytes, Buffer.from(subject, 'latin1'));
      const theirs = expected.has(subject);
      if (mine !== theirs) {
        failures.push({ pattern, subject, mine, theirs });
      } else if (VERBOSE && theirs) {
        console.log(`  ${show(pattern).padEnd(20)} matches ${show(subject)}`);
      }
    }
  }

  await client.command('DEL', SET_KEY);
  client.close();

  console.log(
    `\n${PATTERNS.length} patterns x ${SUBJECTS.length} subjects = ${compared} comparisons`,
  );

  if (failures.length === 0) {
    console.log(`All ${compared} glob decisions identical to the reference.\n`);
    return 0;
  }

  console.log(`${failures.length} disagreement(s):\n`);
  for (const failure of failures.slice(0, 40)) {
    console.log(
      `  pattern ${show(failure.pattern).padEnd(18)} subject ${show(failure.subject).padEnd(18)}` +
        ` mine=${String(failure.mine).padEnd(5)} reference=${failure.theirs}`,
    );
  }
  if (failures.length > 40) console.log(`  ... and ${failures.length - 40} more`);
  console.log();
  return 1;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
