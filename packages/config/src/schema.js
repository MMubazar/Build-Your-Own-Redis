/**
 * The single source of truth for every tunable in MyRedis.
 *
 * One declarative table instead of scattered `process.env.X ?? default` reads.
 * That buys four things at once:
 *   1. `.env.example` and the docs can be generated from it, so they cannot drift.
 *   2. Validation is uniform — no command forgets to range-check its own option.
 *   3. `secret: true` fields are masked everywhere by construction (§56).
 *   4. The Settings page (§35) and `CONFIG GET` (later phase) enumerate this table
 *      rather than hard-coding a list.
 *
 * `path` is the dotted location in the produced config object.
 */

/**
 * @typedef {object} ConfigSpec
 * @property {string} path        Dotted path in the resulting config object.
 * @property {string} env         Environment variable name.
 * @property {string} type        Key of the coercer table in `./coerce.js`.
 * @property {unknown} default
 * @property {string} description
 * @property {number} [min]
 * @property {number} [max]
 * @property {string[]} [values]  Allowed values for `type: 'enum'`.
 * @property {boolean} [secret]   Mask in logs, `describe()` and the API.
 * @property {string} [phase]     Phase that starts consuming this setting.
 */

/** @type {ConfigSpec[]} */
export const CONFIG_SCHEMA = [
  // ── TCP server ─────────────────────────────────────────────────────────────
  {
    path: 'server.host',
    env: 'REDIS_HOST',
    type: 'string',
    default: '127.0.0.1',
    description:
      'Interface the Redis TCP server binds to. Loopback by default: binding 0.0.0.0 on an unauthenticated server exposes the database to the network.',
  },
  {
    path: 'server.port',
    env: 'REDIS_PORT',
    type: 'port',
    default: 6379,
    description: 'TCP port. 0 asks the OS for an ephemeral port (used by the test suite).',
  },
  {
    path: 'server.databases',
    env: 'REDIS_DATABASES',
    type: 'integer',
    default: 16,
    min: 1,
    max: 65536,
    description: 'Number of logical databases addressable via SELECT.',
  },
  {
    path: 'server.maxClients',
    env: 'REDIS_MAX_CLIENTS',
    type: 'integer',
    default: 10_000,
    min: 1,
    max: 1_000_000,
    description:
      'Hard cap on concurrent connections. Further clients are rejected with -ERR max number of clients reached.',
  },
  {
    path: 'server.connectionTimeoutMs',
    env: 'REDIS_CONNECTION_TIMEOUT',
    type: 'integer',
    default: 0,
    min: 0,
    description:
      'Close a connection after this many idle milliseconds. 0 disables the timeout (Redis default behaviour).',
  },
  {
    path: 'server.shutdownGraceMs',
    env: 'REDIS_SHUTDOWN_GRACE_MS',
    type: 'integer',
    default: 5_000,
    min: 0,
    max: 120_000,
    description:
      'Time allowed for in-flight sockets to drain during graceful shutdown before they are destroyed.',
  },
  {
    path: 'server.tcpNoDelay',
    env: 'REDIS_TCP_NODELAY',
    type: 'boolean',
    default: true,
    description:
      'Disable Nagle-style write coalescing. Essential for a request/response protocol: batching small replies can add tens of milliseconds of latency each.',
  },
  {
    path: 'server.tcpKeepAliveMs',
    env: 'REDIS_TCP_KEEPALIVE',
    type: 'integer',
    default: 300_000,
    min: 0,
    description:
      'TCP keep-alive probe delay in milliseconds. Detects half-open connections behind NAT or load balancers. 0 disables.',
  },
  {
    path: 'server.backlog',
    env: 'REDIS_TCP_BACKLOG',
    type: 'integer',
    default: 511,
    min: 1,
    max: 65535,
    description: 'Listen backlog: pending connections the kernel queues before refusing new ones.',
  },

  // ── Background cycle (Phase 5) ─────────────────────────────────────────────
  {
    path: 'server.hz',
    env: 'REDIS_HZ',
    type: 'integer',
    default: 10,
    min: 1,
    max: 500,
    description:
      "How many times per second the background cycle runs, matching Redis' hz. Higher reacts to expiries sooner and costs more CPU; the cycle is nearly free when nothing is due.",
  },
  {
    path: 'expiration.active',
    env: 'REDIS_ACTIVE_EXPIRE',
    type: 'boolean',
    default: true,
    description:
      'Collect expired keys in the background. Disabling it leaves lazy expiration only, so a key nobody reads holds its memory forever — useful for tests, never in production.',
  },
  {
    path: 'expiration.cyclePercent',
    env: 'REDIS_ACTIVE_EXPIRE_PERCENT',
    type: 'integer',
    default: 25,
    min: 1,
    max: 90,
    description:
      'Share of each cycle interval the expiry pass may consume, as a percentage. Expressed as a fraction rather than a fixed millisecond budget so REDIS_HZ stays the single knob and the two can never be set to contradict each other. 25% matches Redis.',
  },
  {
    path: 'expiration.batchSize',
    env: 'REDIS_ACTIVE_EXPIRE_BATCH',
    type: 'integer',
    default: 20,
    min: 1,
    max: 10_000,
    description:
      'Keys collected per database per pass before moving to the next database, so one busy database cannot starve the others.',
  },

  // ── Authentication (Phase 11) ──────────────────────────────────────────────
  {
    path: 'auth.password',
    env: 'REDIS_PASSWORD',
    type: 'secret',
    default: '',
    secret: true,
    description: 'Require AUTH with this password. Empty string disables authentication.',
    phase: '11',
  },

  // ── Protocol limits (§56 security) ─────────────────────────────────────────
  {
    path: 'limits.maxInlineRequestBytes',
    env: 'REDIS_MAX_INLINE_REQUEST',
    type: 'bytes',
    default: 64 * 1024,
    min: 1024,
    description:
      'Maximum length of an inline (non-RESP) command. Bounds the memory a single misbehaving client can pin.',
  },
  {
    path: 'limits.maxBulkBytes',
    env: 'REDIS_MAX_BULK_BYTES',
    type: 'bytes',
    default: 512 * 1024 * 1024,
    min: 1024,
    description: 'Maximum size of a single RESP bulk string. Matches the Redis 512MB string limit.',
    phase: '2',
  },
  {
    path: 'limits.maxMultibulkCount',
    env: 'REDIS_MAX_MULTIBULK_COUNT',
    type: 'integer',
    default: 1024 * 1024,
    min: 1,
    description: 'Maximum number of elements in one RESP array, i.e. arguments in one command.',
    phase: '2',
  },
  {
    path: 'limits.clientOutputBufferBytes',
    env: 'REDIS_CLIENT_OUTPUT_BUFFER',
    type: 'bytes',
    default: 256 * 1024 * 1024,
    min: 64 * 1024,
    description:
      'Maximum bytes queued for one slow client before the connection is dropped. Prevents a slow consumer from exhausting server memory.',
  },

  // ── Persistence (Phase 12+) ────────────────────────────────────────────────
  {
    path: 'persistence.dataDir',
    env: 'REDIS_DATA_DIR',
    type: 'path',
    default: './data',
    description: 'Directory for RDB snapshots and the AOF log.',
    phase: '12',
  },
  {
    path: 'persistence.dbFilename',
    env: 'REDIS_DBFILENAME',
    type: 'string',
    default: 'dump.rdb',
    description: 'Name of the RDB snapshot inside the data directory.',
    phase: '12',
  },
  {
    path: 'persistence.appendOnly',
    env: 'REDIS_APPENDONLY',
    type: 'boolean',
    default: false,
    description: 'Enable append-only file persistence.',
    phase: '13',
  },
  {
    path: 'persistence.aofFilename',
    env: 'REDIS_APPENDFILENAME',
    type: 'string',
    default: 'appendonly.aof',
    description: 'Name of the append-only log inside the data directory.',
    phase: '13',
  },
  {
    path: 'persistence.aofFsync',
    env: 'REDIS_AOF_FSYNC',
    type: 'enum',
    default: 'everysec',
    values: ['always', 'everysec', 'no'],
    description:
      'fsync policy for the AOF. always = durable but slow, everysec = at most 1s of loss, no = the OS decides.',
    phase: '13',
  },
  {
    path: 'persistence.savePoints',
    env: 'REDIS_SAVE',
    type: 'string',
    default: '3600 1 300 100 60 10000',
    // An empty value is a decision, not an omission — see `allowEmpty` in load-config.
    allowEmpty: true,
    description:
      'Automatic snapshot triggers as "seconds changes" pairs, matching Redis\' `save` directive. Empty disables them.',
    phase: '13',
  },

  // ── Memory / eviction (Phase 15+) ──────────────────────────────────────────
  {
    path: 'memory.maxMemory',
    env: 'REDIS_MAX_MEMORY',
    type: 'bytes',
    default: 0,
    min: 0,
    description: 'Approximate memory ceiling in bytes. 0 means unlimited.',
    phase: '15',
  },
  {
    path: 'memory.maxMemoryPolicy',
    env: 'REDIS_MAX_MEMORY_POLICY',
    type: 'enum',
    default: 'noeviction',
    values: ['noeviction', 'allkeys-lru', 'allkeys-lfu', 'volatile-lru'],
    description: 'Which keys to evict once maxmemory is reached.',
    phase: '16',
  },

  // ── Management API (Phase 18+) ─────────────────────────────────────────────
  {
    path: 'api.host',
    env: 'API_HOST',
    type: 'string',
    default: '127.0.0.1',
    description: 'Interface for the Fastify management/observability API.',
    phase: '18',
  },
  {
    path: 'api.port',
    env: 'API_PORT',
    type: 'port',
    default: 7379,
    description:
      'Port for the management API. Deliberately separate from the Redis port and served by a separate process.',
    phase: '18',
  },

  // ── Runtime ────────────────────────────────────────────────────────────────
  {
    path: 'runtime.env',
    env: 'NODE_ENV',
    type: 'enum',
    default: 'development',
    values: ['development', 'test', 'production'],
    description:
      'Runtime environment. Selects logging defaults and enables stricter production checks.',
  },
  {
    path: 'runtime.logLevel',
    env: 'LOG_LEVEL',
    type: 'enum',
    default: 'info',
    values: ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'],
    description: 'Minimum severity written to the log sink.',
  },
  {
    path: 'runtime.logFormat',
    env: 'LOG_FORMAT',
    type: 'enum',
    default: '',
    values: ['json', 'pretty', ''],
    description: 'Log output format. Empty selects pretty in development and json elsewhere.',
  },
];

/** Fast lookup by env var name. */
export const SCHEMA_BY_ENV = Object.freeze(
  Object.fromEntries(CONFIG_SCHEMA.map((spec) => [spec.env, spec])),
);

/** Fast lookup by dotted config path. */
export const SCHEMA_BY_PATH = Object.freeze(
  Object.fromEntries(CONFIG_SCHEMA.map((spec) => [spec.path, spec])),
);

/** Every env var MyRedis reads. Used to warn about typo'd `REDIS_*` variables. */
export const KNOWN_ENV_VARS = Object.freeze(CONFIG_SCHEMA.map((spec) => spec.env));
