/**
 * `@myredis/protocol` — RESP parsing and encoding.
 *
 * The only package that knows what bytes look like. Commands (Phase 3+) receive a
 * {@link RespCommand} and return a {@link Reply} value or a pre-encoded `Buffer`;
 * they never touch a socket, a CRLF or a length prefix.
 *
 * Errors are *not* redefined here. `ProtocolError` and the rest live in
 * `@myredis/shared/errors`, so a command, the parser and the connection layer all
 * throw the same classes and one place owns the Redis-compatible wording.
 */
export {
  CR,
  LF,
  CRLF,
  CRLF_BYTES,
  RespType,
  TypeByte,
  Resp3TypeByte,
  RESP2,
  RESP3,
  DEFAULT_LIMITS,
} from './constants.js';

export { ByteBuffer } from './byte-buffer.js';
export { RespCommand } from './resp-command.js';
export { ValueKind, Reply, isReplyValue } from './resp-value.js';
export {
  RespEncoder,
  resp2Encoder,
  SHARED,
  encodeSimpleString,
  encodeError,
  encodeInteger,
  encodeBulkString,
  encodeArrayOf,
  encodeBulkArray,
} from './resp-encoder.js';
export { RespRequestParser, ParserState } from './resp-request-parser.js';
export { tokenizeInlineCommand } from './inline-tokenizer.js';
