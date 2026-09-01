import { MyRedisError } from '@myredis/shared/errors';
import { RespRequestParser } from '@myredis/protocol';

/**
 * Bridges the RESP parser to command execution for one connection.
 *
 * Sits in the `handlerFactory` seam that Phase 1 built into `ConnectionManager`.
 * Its whole job is four things, and deliberately nothing more:
 *
 *   1. hand socket bytes to the parser,
 *   2. drain every complete command the parser can produce,
 *   3. classify a failure as "answer and continue" or "answer and close",
 *   4. release the parser's buffer when the connection ends.
 *
 * Command *dispatch* moved out in Phase 3. The handler no longer knows what a
 * command is; it asks the {@link CommandExecutor} and writes whatever bytes come
 * back. That is the boundary that keeps this file the same size as the command set
 * grows from three to a hundred.
 */
export class RespConnectionHandler {
  #client;
  #logger;
  #parser;
  #executor;

  /**
   * @param {object} deps
   * @param {import('../net/client.js').ClientConnection} deps.client
   * @param {import('@myredis/shared/logger').Logger} deps.logger
   * @param {object} deps.limits Protocol limits from config.
   * @param {import('../command/command-executor.js').CommandExecutor} deps.executor
   */
  constructor({ client, logger, limits, executor }) {
    this.#client = client;
    this.#logger = logger;
    this.#executor = executor;
    this.#parser = new RespRequestParser({
      limits: {
        maxInlineRequestBytes: limits.maxInlineRequestBytes,
        maxBulkBytes: limits.maxBulkBytes,
        maxMultibulkCount: limits.maxMultibulkCount,
      },
    });
  }

  /** Exposed for `CLIENT INFO` and the dashboard's per-connection view. */
  get parserStats() {
    return this.#parser.stats;
  }

  /**
   * @param {Buffer} chunk
   * @throws {import('@myredis/shared/errors').ProtocolError} on malformed input;
   *   the connection manager closes the socket, since framing cannot be recovered.
   */
  onData(chunk) {
    this.#parser.push(chunk);

    // Drain the parser rather than assuming one chunk is one command. `next()`
    // returning null simply means "not enough bytes yet".
    for (;;) {
      const command = this.#parser.next();
      if (command === null) break;

      this.#run(command);

      // A QUIT anywhere in a pipeline ends the connection; the commands behind it
      // must not run. This is why the parser exposes `next()` instead of handing
      // back an array of everything it could decode.
      if (this.#client.closing) return;
    }

    // One oversized request should not leave a large buffer attached to an
    // otherwise idle connection for the rest of its life.
    this.#parser.compact();
  }

  onClose() {
    this.#parser.reset();
  }

  /**
   * Runs one command, turning a *command-level* failure into an error reply without
   * abandoning the rest of the pipeline.
   *
   * The reference server answers a bad command and keeps going: given
   * `WRONGCMD\r\nPING\r\n` in one packet, both replies arrive. Letting the error
   * escape the drain loop would silently drop everything queued behind it, and the
   * client would wait forever for a reply that had been discarded.
   *
   * Framing errors are the exception and propagate: once the byte stream is
   * desynchronised there is no "next command" to continue with.
   */
  #run(command) {
    try {
      const reply = this.#executor.execute(this.#client, command);

      // `null` means the command parked this connection — `BLPOP` with nothing to
      // pop. There is no reply to write yet; one arrives later from the blocking
      // registry, unprompted, the way a pub/sub message does.
      if (reply !== null) this.#client.write(reply);
      this.#client.markCommandProcessed();

      // Write first, then hang up, so `QUIT` is guaranteed to deliver its `+OK`.
      if (this.#client.closeAfterReply) this.#client.close('quit');
    } catch (err) {
      if (err instanceof MyRedisError && err.operational && err.fatalToConnection !== true) {
        this.#client.writeError(err);
        if (this.#logger.isLevelEnabled('debug')) {
          this.#logger.debug('command failed', {
            clientId: this.#client.id,
            command: command.name,
            code: err.code,
            detail: err.detail,
          });
        }
        return;
      }
      throw err;
    }
  }
}

/**
 * Factory matching the `handlerFactory` contract of `ConnectionManager`.
 *
 * @param {object} deps
 * @param {object} deps.config Frozen MyRedis config.
 * @param {import('../command/command-executor.js').CommandExecutor} deps.executor
 * @returns {(ctx: { client: object, logger: object }) => RespConnectionHandler}
 */
export function createRespHandlerFactory({ config, executor }) {
  return ({ client, logger }) =>
    new RespConnectionHandler({ client, logger, limits: config.limits, executor });
}
