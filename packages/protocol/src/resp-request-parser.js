import { ProtocolError } from '@myredis/shared/errors';
import { ByteBuffer } from './byte-buffer.js';
import { RespCommand } from './resp-command.js';
import { tokenizeInlineCommand } from './inline-tokenizer.js';
import { CR, TypeByte, DEFAULT_LIMITS } from './constants.js';

/**
 * Parser states. Each one is waiting for a specific, bounded thing, which is what
 * makes resumption across packet boundaries mechanical rather than clever.
 */
export const ParserState = Object.freeze({
  /** Between commands. The next byte decides multibulk vs inline. */
  COMMAND_START: 'command-start',
  /** Waiting for a complete inline line. */
  INLINE: 'inline',
  /** Waiting for the `*<count>` line. */
  MULTIBULK_COUNT: 'multibulk-count',
  /** Waiting for a `$<length>` argument header. */
  BULK_HEADER: 'bulk-header',
  /** Waiting for `<length>` body bytes plus the two-byte terminator. */
  BULK_BODY: 'bulk-body',
});

/**
 * Incremental RESP request decoder.
 *
 * ## Usage
 *
 * ```js
 * parser.push(chunk);
 * let command;
 * while ((command = parser.next()) !== null) execute(command);
 * ```
 *
 * `push`/`next` rather than `feed(chunk) -> Command[]`: no array is allocated per
 * read, and the caller can stop mid-pipeline — which it must, because a `QUIT`
 * halfway through a batch means the commands behind it are never run.
 *
 * ## Why a state machine and not "re-parse from the start"
 *
 * The tempting shortcut is to keep every byte and re-attempt the parse whenever
 * more data arrives. That is O(n²) in the size of a value: a 512 MiB bulk string
 * delivered in 64 KiB packets would be re-scanned ~8000 times. Instead the parser
 * remembers exactly where it was — how many arguments remain, how long the current
 * body is — so every byte is examined once.
 *
 * ## Resumption is the normal case, not the edge case
 *
 * A TCP read boundary has no relationship to a protocol boundary. `next()`
 * returning `null` means "not enough bytes yet" and is completely routine; the
 * accumulated state survives until the rest arrives. The test suite drives the
 * parser one byte at a time to prove it.
 *
 * ## Errors
 *
 * Every protocol violation throws a {@link ProtocolError}, which is fatal to the
 * connection: once framing is lost there is no way to find the next command.
 * Wire text for each case was captured from a live reference server — the three
 * different "too big" messages in particular are not guessable.
 */
export class RespRequestParser {
  #buffer;
  #state = ParserState.COMMAND_START;
  #limits;

  /** Arguments still expected for the command being assembled. */
  #argsRemaining = 0;
  /** Arguments collected so far. */
  #args = [];
  /** Declared length of the body the parser is currently waiting for. */
  #bulkLength = -1;

  /** Lifetime counters, surfaced by `INFO stats` in Phase 17. */
  #commandsParsed = 0;
  #inlineCommandsParsed = 0;
  #bytesReceived = 0;

  /**
   * @param {object} [options]
   * @param {{ maxInlineRequestBytes: number, maxBulkBytes: number, maxMultibulkCount: number }} [options.limits]
   * @param {number} [options.initialCapacity]
   */
  constructor({ limits = DEFAULT_LIMITS, initialCapacity } = {}) {
    this.#limits = limits;
    this.#buffer = new ByteBuffer(initialCapacity ? { initialCapacity } : undefined);
  }

  get state() {
    return this.#state;
  }

  /** Unconsumed bytes held by the parser. */
  get bufferedBytes() {
    return this.#buffer.length;
  }

  get bufferCapacity() {
    return this.#buffer.capacity;
  }

  get stats() {
    return {
      commandsParsed: this.#commandsParsed,
      inlineCommandsParsed: this.#inlineCommandsParsed,
      bytesReceived: this.#bytesReceived,
      bufferedBytes: this.#buffer.length,
      bufferCapacity: this.#buffer.capacity,
      state: this.#state,
    };
  }

  /**
   * Adds raw socket bytes. Never parses — parsing is driven by {@link next}, so a
   * caller that stops consuming does not silently keep decoding.
   *
   * @param {Buffer} chunk
   */
  push(chunk) {
    this.#bytesReceived += chunk.length;
    this.#buffer.append(chunk);
  }

  /**
   * Returns the next complete command, or `null` when more bytes are needed.
   *
   * @returns {RespCommand | null}
   * @throws {ProtocolError} on any malformed input
   */
  next() {
    for (;;) {
      switch (this.#state) {
        case ParserState.COMMAND_START: {
          if (this.#buffer.isEmpty) return null;
          // Only `*` starts a RESP array. Every other first byte — including `$`,
          // `+` and `:` — is an inline command, which is why the reference server
          // answers `$4\r\nPING\r\n` with "unknown command `$4`".
          this.#state =
            this.#buffer.peek(0) === TypeByte.ARRAY
              ? ParserState.MULTIBULK_COUNT
              : ParserState.INLINE;
          continue;
        }

        case ParserState.INLINE: {
          const command = this.#parseInline();
          if (command === undefined) return null;
          if (command === null) continue; // blank line: ignored, keep parsing
          return command;
        }

        case ParserState.MULTIBULK_COUNT: {
          if (!this.#parseMultibulkCount()) return null;
          continue;
        }

        case ParserState.BULK_HEADER: {
          if (!this.#parseBulkHeader()) return null;
          continue;
        }

        case ParserState.BULK_BODY: {
          const command = this.#parseBulkBody();
          if (command === undefined) return null;
          if (command === null) continue; // argument stored, more to come
          return command;
        }

        /* c8 ignore next 2 */
        default:
          throw new ProtocolError(`parser in unknown state '${this.#state}'`);
      }
    }
  }

  /**
   * @returns {RespCommand | null | undefined} command, `null` for a blank line,
   *   `undefined` when the line is incomplete
   */
  #parseInline() {
    const lineEnd = this.#buffer.indexOfLF();

    if (lineEnd === -1) {
      // Only *unterminated* input is size-limited. A complete oversized line is
      // accepted — verified against the reference server, which checks the limit
      // solely on the "no line ending yet" path.
      if (this.#buffer.length > this.#limits.maxInlineRequestBytes) {
        this.#fail(ProtocolError.tooBigInlineRequest());
      }
      return undefined;
    }

    // Tolerate both CRLF and a bare LF.
    const contentEnd = lineEnd > 0 && this.#buffer.peek(lineEnd - 1) === CR ? lineEnd - 1 : lineEnd;
    const line = this.#buffer.read(contentEnd);
    this.#buffer.skip(lineEnd - contentEnd + 1);

    this.#state = ParserState.COMMAND_START;

    if (line.length === 0) return null;

    let args;
    try {
      args = tokenizeInlineCommand(line);
    } catch (err) {
      this.#fail(err);
    }
    if (args.length === 0) return null;

    this.#commandsParsed += 1;
    this.#inlineCommandsParsed += 1;
    return new RespCommand(args, true);
  }

  /** @returns {boolean} whether the count line was consumed */
  #parseMultibulkCount() {
    const crlf = this.#buffer.indexOfCRLF();

    if (crlf === -1) {
      if (this.#buffer.length > this.#limits.maxInlineRequestBytes) {
        this.#fail(ProtocolError.tooBigMbulkCountString());
      }
      return false;
    }

    // Skip the leading `*`, then parse the digits in place — no allocation.
    const count = this.#buffer.parseInteger(1, crlf);
    this.#buffer.skip(crlf + 2);

    if (Number.isNaN(count) || count > this.#limits.maxMultibulkCount) {
      this.#fail(ProtocolError.invalidMultibulkLength());
    }

    if (count <= 0) {
      // `*0` and any negative count are silently ignored and the stream continues,
      // exactly as the reference server does: `*-1\r\nPING\r\n` answers `+PONG`.
      this.#state = ParserState.COMMAND_START;
      return true;
    }

    this.#argsRemaining = count;
    this.#args = [];
    this.#state = ParserState.BULK_HEADER;
    return true;
  }

  /** @returns {boolean} whether the header was consumed */
  #parseBulkHeader() {
    const crlf = this.#buffer.indexOfCRLF();

    if (crlf === -1) {
      // Note the ordering: the line ending is checked *before* the `$` marker.
      // That is why unterminated junk in this state reports "too big bulk count
      // string" rather than "expected '$'" — confirmed against the reference.
      if (this.#buffer.length > this.#limits.maxInlineRequestBytes) {
        this.#fail(ProtocolError.tooBigBulkCountString());
      }
      return false;
    }

    const marker = this.#buffer.peek(0);
    if (marker !== TypeByte.BULK_STRING) {
      this.#fail(ProtocolError.expectedButGot('$', String.fromCharCode(marker)));
    }

    const length = this.#buffer.parseInteger(1, crlf);
    this.#buffer.skip(crlf + 2);

    // A request may not contain a null bulk string, so a negative length is
    // invalid here even though `$-1` is a legal *reply*.
    if (Number.isNaN(length) || length < 0 || length > this.#limits.maxBulkBytes) {
      this.#fail(ProtocolError.invalidBulkLength());
    }

    this.#bulkLength = length;
    this.#state = ParserState.BULK_BODY;

    // Size the buffer for the whole body up front rather than letting it double
    // its way there while the value streams in. A no-op when it already fits.
    this.#buffer.reserveTotal(length + 2);

    return true;
  }

  /**
   * @returns {RespCommand | null | undefined} command when the last argument
   *   completed it, `null` when more arguments follow, `undefined` when the body
   *   is still incomplete
   */
  #parseBulkBody() {
    if (this.#buffer.length < this.#bulkLength + 2) return undefined;

    const body = this.#buffer.read(this.#bulkLength);

    // The reference server does not validate this terminator — it advances two
    // bytes and carries on, so `$4\r\nPINGXX\r\n` runs PING and leaves `\r\n` to
    // be read as a blank inline line. MyRedis reproduces that rather than being
    // stricter, because a visible behavioural difference is worse than leniency
    // here and the input is already bounded by the length limits above.
    this.#buffer.skip(2);

    this.#args.push(body);
    this.#argsRemaining -= 1;

    if (this.#argsRemaining > 0) {
      this.#state = ParserState.BULK_HEADER;
      return null;
    }

    const args = this.#args;
    this.#args = [];
    this.#bulkLength = -1;
    this.#state = ParserState.COMMAND_START;
    this.#commandsParsed += 1;
    return new RespCommand(args, false);
  }

  /**
   * Discards buffered bytes and state, then throws.
   *
   * Clearing matters: the connection is about to be closed, and holding a 64 KiB
   * (or 512 MiB) buffer while the socket drains would keep memory pinned for no
   * reason.
   *
   * @param {Error} error
   * @returns {never}
   */
  #fail(error) {
    this.reset();
    throw error;
  }

  /** Returns the parser to a clean state, releasing buffered input. */
  reset() {
    this.#buffer.clear();
    this.#state = ParserState.COMMAND_START;
    this.#args = [];
    this.#argsRemaining = 0;
    this.#bulkLength = -1;
  }

  /**
   * Hook for the connection layer to call once a batch has been processed, so a
   * single large request does not permanently pin a large buffer.
   * @returns {boolean} whether memory was released
   */
  compact() {
    return this.#buffer.shrinkIfOversized();
  }
}
