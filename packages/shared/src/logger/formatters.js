// ANSI escape introducer, built from its char code so no raw control byte ever
// lands in source. Colour is only ever applied when the sink is a TTY.
const ESC = String.fromCharCode(27);

const ANSI = {
  reset: `${ESC}[0m`,
  dim: `${ESC}[2m`,
  bold: `${ESC}[1m`,
  gray: `${ESC}[90m`,
  red: `${ESC}[31m`,
  brightRed: `${ESC}[91m`,
  green: `${ESC}[32m`,
  yellow: `${ESC}[33m`,
  magenta: `${ESC}[35m`,
  cyan: `${ESC}[36m`,
};

const LEVEL_COLOR = {
  trace: ANSI.gray,
  debug: ANSI.cyan,
  info: ANSI.green,
  warn: ANSI.yellow,
  error: ANSI.red,
  fatal: ANSI.brightRed,
};

/**
 * Machine-readable one-line JSON. The default outside development, because this
 * is what log shippers, `jq` and the observability stack (§63) consume.
 *
 * @param {object} record
 * @returns {string}
 */
export function jsonFormatter(record) {
  return JSON.stringify(record);
}

/**
 * Human-readable output for local development:
 * `11:21:03.512 INFO  [redis-server] Client connected id=3 addr=127.0.0.1:52140`
 *
 * @param {object} record
 * @param {{ color?: boolean }} [options]
 * @returns {string}
 */
export function prettyFormatter(record, options = {}) {
  const color = options.color ?? false;
  const paint = (text, ansi) => (color && ansi ? `${ansi}${text}${ANSI.reset}` : text);

  const { time, level, component, msg, ...meta } = record;

  const clock = paint(timeOfDay(time), ANSI.gray);
  const levelTag = paint(String(level).toUpperCase().padEnd(5), LEVEL_COLOR[level]);
  const scope = component ? paint(`[${component}]`, ANSI.magenta) : '';
  const message = level === 'fatal' ? paint(msg, ANSI.bold) : msg;
  const tail = formatMeta(meta, color);

  return [clock, levelTag, scope, message, tail].filter(Boolean).join(' ');
}

function timeOfDay(iso) {
  // `2026-08-31T11:21:03.512Z` -> `11:21:03.512`
  const text = String(iso);
  const t = text.indexOf('T');
  return t === -1 ? text : text.slice(t + 1, t + 13);
}

function formatMeta(meta, color) {
  const keys = Object.keys(meta);
  if (keys.length === 0) return '';

  const parts = [];
  for (const key of keys) {
    const value = meta[key];
    if (key === 'err' || key === 'error') {
      // Stacks are multi-line; keep them at the end so the line stays scannable.
      parts.push(renderError(value, color));
      continue;
    }
    const rendered =
      typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
    parts.push(`${color ? ANSI.dim : ''}${key}=${color ? ANSI.reset : ''}${rendered}`);
  }
  return parts.join(' ');
}

function renderError(value, color) {
  if (value === null || typeof value !== 'object') return `err=${String(value)}`;
  const head = `${value.name ?? 'Error'}: ${value.message ?? ''}`.trim();
  const stack = typeof value.stack === 'string' ? `\n${indentBlock(value.stack)}` : '';
  return `${color ? ANSI.red : ''}${head}${color ? ANSI.reset : ''}${stack}`;
}

function indentBlock(text) {
  return text
    .split('\n')
    .map((line) => `    ${line.trim()}`)
    .join('\n');
}

/**
 * @param {'json'|'pretty'} format
 * @param {{ color?: boolean }} [options]
 * @returns {(record: object) => string}
 */
export function resolveFormatter(format, { color = false } = {}) {
  if (format === 'json') return jsonFormatter;
  if (format === 'pretty') return (record) => prettyFormatter(record, { color });
  throw new TypeError(`unknown log format: ${format}`);
}
