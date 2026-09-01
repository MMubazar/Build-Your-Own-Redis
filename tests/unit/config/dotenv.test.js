import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDotEnv, loadDotEnvFile, loadConfig } from '@myredis/config';

/** @type {string[]} */
const tempDirs = [];

function writeEnvFile(contents) {
  const dir = mkdtempSync(join(tmpdir(), 'myredis-dotenv-'));
  tempDirs.push(dir);
  const file = join(dir, '.env');
  writeFileSync(file, contents, 'utf8');
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('parseDotEnv', () => {
  it('parses simple assignments', () => {
    expect(parseDotEnv('REDIS_PORT=6380\nREDIS_HOST=0.0.0.0')).toEqual({
      REDIS_PORT: '6380',
      REDIS_HOST: '0.0.0.0',
    });
  });

  it('ignores comments and blank lines', () => {
    expect(parseDotEnv('# a comment\n\n  \nREDIS_PORT=1\n')).toEqual({ REDIS_PORT: '1' });
  });

  it('accepts an export prefix, as copied from a shell script', () => {
    expect(parseDotEnv('export REDIS_PORT=1')).toEqual({ REDIS_PORT: '1' });
  });

  it('strips double quotes and expands escapes inside them', () => {
    expect(parseDotEnv('A="one two"\nB="line1\\nline2"\nC="say \\"hi\\""')).toEqual({
      A: 'one two',
      B: 'line1\nline2',
      C: 'say "hi"',
    });
  });

  it('treats single quotes as literal apart from the closing quote', () => {
    expect(parseDotEnv("A='keep \\n literal'")).toEqual({ A: 'keep \\n literal' });
  });

  it('strips an inline comment only when the value is unquoted', () => {
    expect(parseDotEnv('A=value # trailing\nB="value # kept"')).toEqual({
      A: 'value',
      B: 'value # kept',
    });
  });

  it('preserves an empty value, which is how REDIS_PASSWORD= disables auth', () => {
    expect(parseDotEnv('REDIS_PASSWORD=')).toEqual({ REDIS_PASSWORD: '' });
  });

  it('skips malformed lines instead of throwing', () => {
    expect(parseDotEnv('NOEQUALS\n=novalue\n1BAD=x\nGOOD=y')).toEqual({ GOOD: 'y' });
  });

  it('handles CRLF files', () => {
    expect(parseDotEnv('A=1\r\nB=2\r\n')).toEqual({ A: '1', B: '2' });
  });

  it('keeps equals signs inside the value', () => {
    expect(parseDotEnv('TOKEN=abc=def==')).toEqual({ TOKEN: 'abc=def==' });
  });
});

describe('loadDotEnvFile', () => {
  it('reads an existing file', () => {
    expect(loadDotEnvFile(writeEnvFile('REDIS_PORT=6390'))).toEqual({ REDIS_PORT: '6390' });
  });

  it('returns an empty object for a missing file, since real env vars are the norm', () => {
    expect(loadDotEnvFile('/definitely/not/here/.env')).toEqual({});
  });
});

describe('loadConfig with a .env file', () => {
  it('layers the file under the real environment', () => {
    const file = writeEnvFile('REDIS_PORT=6390\nREDIS_DATABASES=8');
    const config = loadConfig({ env: {}, dotEnvPath: file });

    expect(config.server.port).toBe(6390);
    expect(config.server.databases).toBe(8);
  });

  it('lets an explicit environment variable win over the file', () => {
    // `REDIS_PORT=7000 pnpm redis` must not be overridden by a stale .env.
    const file = writeEnvFile('REDIS_PORT=6390');
    expect(loadConfig({ env: { REDIS_PORT: '7000' }, dotEnvPath: file }).server.port).toBe(7000);
  });

  it('can skip the file entirely, which is what the test suite relies on', () => {
    const file = writeEnvFile('REDIS_PORT=6390');
    expect(loadConfig({ env: {}, dotEnvPath: false, overrides: {} }).server.port).toBe(6379);
    expect(loadConfig({ env: {}, dotEnvPath: file }).server.port).toBe(6390);
  });
});
