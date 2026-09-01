import { ProtocolError } from '@myredis/shared/errors';

const SPACE = 0x20;
const TAB = 0x09;
const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const VERTICAL_TAB = 0x0b;
const FORM_FEED = 0x0c;
const DOUBLE_QUOTE = 0x22;
const SINGLE_QUOTE = 0x27;
const BACKSLASH = 0x5c;
const LOWERCASE_X = 0x78;

function isWhitespace(byte) {
  return (
    byte === SPACE ||
    byte === TAB ||
    byte === NEWLINE ||
    byte === CARRIAGE_RETURN ||
    byte === VERTICAL_TAB ||
    byte === FORM_FEED
  );
}

function hexValue(byte) {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30; // 0-9
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10; // a-f
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10; // A-F
  return -1;
}

/** Escape sequences expanded inside double quotes. */
const ESCAPES = new Map([
  [0x6e, 0x0a], // \n
  [0x72, 0x0d], // \r
  [0x74, 0x09], // \t
  [0x62, 0x08], // \b
  [0x61, 0x07], // \a
]);

/**
 * Splits an inline command line into argument buffers, mirroring Redis'
 * `sdssplitargs`.
 *
 * Inline commands are a permanent part of RESP — they are what makes
 * `nc host 6379` usable, and the reference server still accepts them — so this
 * lives in the protocol package alongside the array parser rather than being
 * treated as a curiosity.
 *
 * Operates on **bytes**, never on a decoded string. RESP is binary-safe, so a
 * value may contain arbitrary bytes; decoding to UTF-16 first would silently
 * replace invalid sequences with U+FFFD and corrupt the data.
 *
 * ## Quoting rules, as verified against the reference server
 *
 * The subtle part — and the reason this was checked against a live server rather
 * than written from intuition — is that a quote is a **state switch, not a token
 * delimiter**. It may appear part-way through a token:
 *
 *   `ECHO a"b`   the `"` opens quoted mode mid-token, then the line ends while
 *                still inside it, so this is an *unbalanced quotes* error rather
 *                than the literal `a"b`.
 *   `ECHO "a"b`  a closing quote must be followed by whitespace or end of line,
 *                so this is an error too, not the concatenation `ab`.
 *
 * Inside double quotes: `\n \r \t \b \a \\ \" \xHH`; an unrecognised escape
 * yields the escaped character literally. Inside single quotes only `\'` is an
 * escape; everything else is literal.
 *
 * @param {Buffer} line A single line, without its terminating CR/LF.
 * @returns {Buffer[]} argument list; empty for a blank line
 * @throws {ProtocolError} on unbalanced quotes
 */
export function tokenizeInlineCommand(line) {
  /** @type {Buffer[]} */
  const args = [];
  const length = line.length;
  let index = 0;

  for (;;) {
    while (index < length && isWhitespace(line[index])) index += 1;
    if (index >= length) return args;

    /** @type {number[]} */
    const current = [];
    let inDoubleQuotes = false;
    let inSingleQuotes = false;
    let tokenComplete = false;

    while (!tokenComplete) {
      if (index >= length) {
        // End of line. Still inside a quote means the client sent a broken request.
        if (inDoubleQuotes || inSingleQuotes) throw ProtocolError.unbalancedQuotes();
        break;
      }

      const byte = line[index];

      if (inDoubleQuotes) {
        if (byte === BACKSLASH && index + 3 < length && line[index + 1] === LOWERCASE_X) {
          const high = hexValue(line[index + 2]);
          const low = hexValue(line[index + 3]);
          if (high !== -1 && low !== -1) {
            current.push(high * 16 + low);
            index += 4;
            continue;
          }
        }
        if (byte === BACKSLASH && index + 1 < length) {
          const next = line[index + 1];
          current.push(ESCAPES.get(next) ?? next);
          index += 2;
          continue;
        }
        if (byte === DOUBLE_QUOTE) {
          if (index + 1 < length && !isWhitespace(line[index + 1])) {
            throw ProtocolError.unbalancedQuotes();
          }
          index += 1;
          tokenComplete = true;
          continue;
        }
        current.push(byte);
        index += 1;
        continue;
      }

      if (inSingleQuotes) {
        if (byte === BACKSLASH && index + 1 < length && line[index + 1] === SINGLE_QUOTE) {
          current.push(SINGLE_QUOTE);
          index += 2;
          continue;
        }
        if (byte === SINGLE_QUOTE) {
          if (index + 1 < length && !isWhitespace(line[index + 1])) {
            throw ProtocolError.unbalancedQuotes();
          }
          index += 1;
          tokenComplete = true;
          continue;
        }
        current.push(byte);
        index += 1;
        continue;
      }

      // Unquoted state.
      if (isWhitespace(byte)) {
        index += 1;
        tokenComplete = true;
        continue;
      }
      if (byte === DOUBLE_QUOTE) {
        inDoubleQuotes = true;
        index += 1;
        continue;
      }
      if (byte === SINGLE_QUOTE) {
        inSingleQuotes = true;
        index += 1;
        continue;
      }
      current.push(byte);
      index += 1;
    }

    args.push(Buffer.from(current));
  }
}
