import { readFileSync } from 'node:fs';

/**
 * Minimal `.env` parser.
 *
 * Node 22 ships `--env-file`, but that only works when the flag is on the command
 * line — it cannot help a library that is imported, or tests that need to load a
 * fixture env. Forty lines here avoids a dependency in the boot path of a database.
 *
 * Supported: `KEY=value`, `export KEY=value`, `#` comments, blank lines,
 * single/double quoted values, and `\n` escapes inside double quotes.
 *
 * @param {string} contents
 * @returns {Record<string, string>}
 */
export function parseDotEnv(contents) {
  /** @type {Record<string, string>} */
  const out = {};

  for (const rawLine of String(contents).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;

    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = withoutExport.indexOf('=');
    if (eq <= 0) continue;

    const key = withoutExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = withoutExport.slice(eq + 1).trim();

    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"');
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    } else {
      // Strip a trailing inline comment only when unquoted.
      const hash = value.indexOf(' #');
      if (hash !== -1) value = value.slice(0, hash).trimEnd();
    }

    out[key] = value;
  }

  return out;
}

/**
 * Loads a `.env` file into a plain object. Missing files are not an error —
 * production deployments set real environment variables instead.
 *
 * Existing `process.env` entries always win, matching dotenv semantics: an
 * explicit `REDIS_PORT=7000 pnpm redis` must not be overridden by a stale file.
 *
 * @param {string} filePath
 * @returns {Record<string, string>}
 */
export function loadDotEnvFile(filePath) {
  try {
    return parseDotEnv(readFileSync(filePath, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}
