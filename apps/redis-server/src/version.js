import { createRequire } from 'node:module';
import { randomHexId } from '@myredis/shared/util';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

/** Server version reported by `INFO SERVER` and the dashboard header. */
export const MYREDIS_VERSION = pkg.version;

/**
 * The RESP protocol version currently spoken. Phase 1 has no parser yet and only
 * emits RESP2-shaped replies; RESP3 support is a later phase (§8).
 */
export const RESP_VERSION = 2;

/**
 * Per-process identity, mirroring the `run_id` in real Redis `INFO SERVER`.
 * Regenerated on every boot, which lets clients and the dashboard detect that a
 * restart happened rather than assuming continuity of state.
 */
export const RUN_ID = randomHexId(20);

/** Static facts about this process, cheap to embed in log lines and INFO output. */
export const RUNTIME_INFO = Object.freeze({
  myredisVersion: MYREDIS_VERSION,
  respVersion: RESP_VERSION,
  runId: RUN_ID,
  nodeVersion: process.versions.node,
  v8Version: process.versions.v8,
  platform: process.platform,
  arch: process.arch,
  pid: process.pid,
});
