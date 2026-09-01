import { describe, it, expect } from 'vitest';
import { loadConfig, CONFIG_SCHEMA, KNOWN_ENV_VARS, describeConfig } from '@myredis/config';
import { ConfigError } from '@myredis/shared/errors';

/** Loads config from an explicit environment, ignoring the repo `.env`. */
function load(env = {}, options = {}) {
  return loadConfig({ env, dotEnvPath: false, ...options });
}

describe('schema integrity', () => {
  it('has no duplicate config paths or environment variable names', () => {
    const paths = CONFIG_SCHEMA.map((s) => s.path);
    const envs = CONFIG_SCHEMA.map((s) => s.env);
    expect(new Set(paths).size).toBe(paths.length);
    expect(new Set(envs).size).toBe(envs.length);
  });

  it('documents every setting, since .env.example and the docs derive from this', () => {
    for (const spec of CONFIG_SCHEMA) {
      expect(spec.description, `${spec.env} is missing a description`).toBeTruthy();
      expect(spec.description.length).toBeGreaterThan(20);
    }
  });

  it('gives every enum setting an allowed-values list containing its default', () => {
    for (const spec of CONFIG_SCHEMA.filter((s) => s.type === 'enum')) {
      expect(Array.isArray(spec.values), `${spec.env} needs values`).toBe(true);
      expect(spec.values).toContain(spec.default);
    }
  });

  it('exposes the env var list used to detect typos', () => {
    expect(KNOWN_ENV_VARS).toContain('REDIS_PORT');
    expect(KNOWN_ENV_VARS).toContain('API_PORT');
  });
});

describe('defaults', () => {
  it('produces a Redis-shaped default configuration', () => {
    const config = load();

    expect(config.server).toMatchObject({
      host: '127.0.0.1',
      port: 6379,
      databases: 16,
      maxClients: 10_000,
      connectionTimeoutMs: 0,
      tcpNoDelay: true,
    });
    expect(config.auth.enabled).toBe(false);
    expect(config.memory.maxMemoryPolicy).toBe('noeviction');
  });

  it('binds loopback by default, so an unauthenticated server is not network-exposed', () => {
    expect(load().server.host).toBe('127.0.0.1');
  });

  it('freezes the result so no component can mutate shared configuration', () => {
    const config = load();
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.server)).toBe(true);
    expect(() => {
      config.server.port = 1;
    }).toThrow(TypeError);
  });
});

describe('type coercion', () => {
  it('turns numeric strings into numbers', () => {
    const config = load({ REDIS_PORT: '7000', REDIS_DATABASES: '4' });
    expect(config.server.port).toBe(7000);
    expect(config.server.databases).toBe(4);
  });

  it('accepts both Redis-style yes/no and boolean spellings', () => {
    for (const truthy of ['yes', 'true', '1', 'on', 'ENABLED']) {
      expect(load({ REDIS_APPENDONLY: truthy }).persistence.appendOnly).toBe(true);
    }
    for (const falsy of ['no', 'false', '0', 'off']) {
      expect(load({ REDIS_APPENDONLY: falsy }).persistence.appendOnly).toBe(false);
    }
  });

  it('parses byte-size suffixes', () => {
    expect(load({ REDIS_MAX_MEMORY: '256mb' }).memory.maxMemory).toBe(268_435_456);
    expect(load({ REDIS_MAX_MEMORY: '1gb' }).memory.maxMemory).toBe(1_073_741_824);
  });

  it('lowercases and validates enums', () => {
    expect(load({ REDIS_AOF_FSYNC: 'ALWAYS' }).persistence.aofFsync).toBe('always');
  });

  it('allows port 0 so tests can bind an ephemeral port', () => {
    expect(load({ REDIS_PORT: '0' }).server.port).toBe(0);
  });
});

describe('validation', () => {
  it('rejects a port above the 16-bit range', () => {
    expect(() => load({ REDIS_PORT: '99999' })).toThrow(ConfigError);
  });

  it('rejects a non-numeric port', () => {
    expect(() => load({ REDIS_PORT: 'six-thousand' })).toThrow(/expected an integer/);
  });

  it('rejects an unknown enum value and lists the valid ones', () => {
    expect(() => load({ REDIS_AOF_FSYNC: 'sometimes' })).toThrow(
      /expected one of always \| everysec \| no/,
    );
  });

  it('rejects an out-of-range database count', () => {
    expect(() => load({ REDIS_DATABASES: '0' })).toThrow(/must be >= 1/);
  });

  it('rejects an unparseable byte size', () => {
    expect(() => load({ REDIS_MAX_MEMORY: 'lots' })).toThrow(/expected a byte size/);
  });

  it('rejects a path containing a NUL byte', () => {
    expect(() => load({ REDIS_DATA_DIR: 'data\0/etc' })).toThrow(/NUL bytes/);
  });

  it('reports every problem at once instead of failing on the first', () => {
    try {
      load({ REDIS_PORT: '99999', REDIS_AOF_FSYNC: 'sometimes', REDIS_DATABASES: 'many' });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect(err.issues.map((i) => i.key).sort()).toEqual([
        'REDIS_AOF_FSYNC',
        'REDIS_DATABASES',
        'REDIS_PORT',
      ]);
    }
  });

  it('refuses to start unauthenticated in production on a non-loopback interface', () => {
    expect(() => load({ NODE_ENV: 'production', REDIS_HOST: '0.0.0.0' })).toThrow(
      /refusing to start in production/,
    );
  });

  it('allows the same production binding once a password is set', () => {
    const config = load({
      NODE_ENV: 'production',
      REDIS_HOST: '0.0.0.0',
      REDIS_PASSWORD: 'strong-secret',
    });
    expect(config.auth.enabled).toBe(true);
  });

  it('rejects an eviction policy that cannot take effect', () => {
    expect(() => load({ REDIS_MAX_MEMORY_POLICY: 'allkeys-lru' })).toThrow(/has no effect while/);
    expect(() =>
      load({ REDIS_MAX_MEMORY_POLICY: 'allkeys-lru', REDIS_MAX_MEMORY: '128mb' }),
    ).not.toThrow();
  });

  it('rejects a management API port that collides with the Redis port', () => {
    expect(() => load({ API_PORT: '6379' })).toThrow(/must differ from REDIS_PORT/);
  });

  it('rejects an inline request limit larger than the bulk limit', () => {
    expect(() => load({ REDIS_MAX_INLINE_REQUEST: '2mb', REDIS_MAX_BULK_BYTES: '1mb' })).toThrow(
      /must not exceed REDIS_MAX_BULK_BYTES/,
    );
  });
});

describe('empty vs unset', () => {
  it('treats an empty password as an explicit choice to disable auth', () => {
    expect(load({ REDIS_PASSWORD: '' }).auth.enabled).toBe(false);
    expect(load({ REDIS_PASSWORD: 'x' }).auth.enabled).toBe(true);
  });

  it('falls back to the default when a numeric variable is set to empty', () => {
    // A CI system that exports `REDIS_PORT=` should get the default, not a crash.
    expect(load({ REDIS_PORT: '' }).server.port).toBe(6379);
  });
});

describe('derived values', () => {
  it('derives the environment predicates', () => {
    expect(load({ NODE_ENV: 'test' }).runtime).toMatchObject({
      isTest: true,
      isProduction: false,
      isDevelopment: false,
    });
  });

  it('defaults to pretty logs in development and json elsewhere', () => {
    expect(load({ NODE_ENV: 'development' }).runtime.logFormat).toBe('pretty');
    expect(load({ NODE_ENV: 'production', REDIS_PASSWORD: 'x' }).runtime.logFormat).toBe('json');
    expect(load({ NODE_ENV: 'test' }).runtime.logFormat).toBe('json');
  });

  it('honours an explicit log format over the environment default', () => {
    expect(load({ NODE_ENV: 'development', LOG_FORMAT: 'json' }).runtime.logFormat).toBe('json');
  });

  it('resolves the data directory to an absolute path at boot', () => {
    const config = load({ REDIS_DATA_DIR: './var/data' });
    expect(config.persistence.dataDirResolved.startsWith('/')).toBe(true);
    expect(config.persistence.dataDirResolved.endsWith('/var/data')).toBe(true);
  });
});

describe('overrides', () => {
  it('applies dotted-path overrides after the environment', () => {
    const config = load({ REDIS_PORT: '7000' }, { overrides: { 'server.port': 0 } });
    expect(config.server.port).toBe(0);
  });

  it('still cross-validates values that arrived via overrides', () => {
    expect(() => load({}, { overrides: { 'api.port': 6379 } })).toThrow(
      /must differ from REDIS_PORT/,
    );
  });
});

describe('unknown environment variables', () => {
  it('collects likely typos without failing the boot', () => {
    const config = load({ REDIS_PORTT: '6379', API_PROT: '1', UNRELATED_VAR: 'x' });
    expect(config.unknownEnvVars).toEqual(['API_PROT', 'REDIS_PORTT']);
  });

  it('keeps the list off the enumerable surface so it never lands in a config dump', () => {
    const config = load({ REDIS_PORTT: '1' });
    expect(Object.keys(config)).not.toContain('unknownEnvVars');
    expect(JSON.stringify(config)).not.toContain('unknownEnvVars');
  });
});

describe('describe()', () => {
  it('masks secrets so a pasted log cannot leak the password', () => {
    const config = load({ REDIS_PASSWORD: 'super-secret' });
    const described = config.describe();

    expect(described.auth.password).toBe('[SET]');
    expect(JSON.stringify(described)).not.toContain('super-secret');
  });

  it('marks an unset secret distinctly, so the state is still visible', () => {
    expect(load().describe().auth.password).toBe('[UNSET]');
  });

  it('keeps non-secret values intact', () => {
    expect(load({ REDIS_PORT: '7000' }).describe().server.port).toBe(7000);
  });

  it('is available as a standalone function too', () => {
    expect(describeConfig(load({ REDIS_PASSWORD: 'x' })).auth.password).toBe('[SET]');
  });

  it('does not mutate the original config', () => {
    const config = load({ REDIS_PASSWORD: 'keepme' });
    config.describe();
    expect(config.auth.password).toBe('keepme');
  });
});

describe('get()', () => {
  it('reads a value by dotted path', () => {
    const config = load({ REDIS_PORT: '7000' });
    expect(config.get('server.port')).toBe(7000);
    expect(config.get('nope.missing')).toBeUndefined();
  });
});
