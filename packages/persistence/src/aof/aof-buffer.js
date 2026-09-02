/**
 * The bytes an append-only log is about to gain, and the bookkeeping around them.
 *
 * Pure: no file descriptor, no timer, no clock. Everything that makes an AOF *correct*
 * — which commands appear, in what order, wrapped in what — is decided here and can be
 * tested by reading a `Buffer`. The app-level writer deals with the file and the fsync
 * policy and makes no decisions of its own.
 *
 * ## What an AOF records
 *
 * Not the commands a client sent, but **the effects they had, expressed so that
 * replaying them produces the same state**. Three rules follow from that, and all three
 * were read off a live server:
 *
 * 1. **Nothing is logged unless something changed.** `SETNX` on an existing key,
 *    `SADD` of a member already present, `DEL` of a missing key: zero bytes.
 * 2. **Relative becomes absolute.** `EXPIRE k 100` is logged as `PEXPIREAT k <ms>`,
 *    because replaying "expire in 100 seconds" an hour later would extend the key's life
 *    by an hour.
 * 3. **Non-deterministic becomes concrete.** `SPOP` is logged as `SREM` of the member it
 *    actually removed; `INCRBYFLOAT` as `SET` of the result it actually produced.
 *
 * Rules 2 and 3 are supplied by the commands themselves, through
 * {@link AofBuffer#append}'s caller. This class owns the two structural rules below.
 *
 * ## `SELECT`
 *
 * A logged command carries no database, so the log inserts `SELECT n` whenever the
 * database differs from the last one written. The first append always emits one, since
 * a replay starts from no known database.
 *
 * ## `MULTI` / `EXEC`, and the two different rules
 *
 * There are two reasons a group of commands appears together, and the reference wraps
 * them differently. Both were established by reading a real log:
 *
 * | Group | Wrapped? |
 * | --- | --- |
 * | a client's own `MULTI`…`EXEC` | **always**, even for a single changing command |
 * | one command with several effects (`SPOP k 2`) | only when there is more than one |
 *
 * So `MULTI ; SET one 1 ; EXEC` is logged with its wrapper intact, while `SPOP k 1`
 * is logged as a bare `SREM`. That is what `wrapAlways` selects.
 *
 * Either way the wrap is emitted **lazily**, so a transaction in which nothing changed
 * leaves the log untouched — an idle `MULTI ; GET k ; EXEC` loop must not grow the file.
 * And `SELECT` is emitted *outside* the wrapper, which is where the reference puts it.
 */
export class AofBuffer {
  /** @type {Buffer[]} */
  #pending = [];
  /** Bytes across `#pending`, tracked rather than recomputed. */
  #bytes = 0;
  /**
   * The database the log is currently "in". `-1` because a replay begins knowing
   * nothing, so the first command must be preceded by a `SELECT`.
   */
  #currentDb = -1;
  /** @type {Buffer[] | null} Commands held back until the group's size is known. */
  #group = null;
  #groupDb = -1;
  #groupWrapAlways = false;

  get size() {
    return this.#bytes;
  }

  get isEmpty() {
    return this.#pending.length === 0;
  }

  /** The database a replay would be in after everything buffered so far. */
  get currentDb() {
    return this.#currentDb;
  }

  /**
   * Starts a group. Commands appended until {@link endGroup} are wrapped in
   * `MULTI`/`EXEC` if there turns out to be more than one.
   *
   * Not re-entrant, and does not need to be: the only two callers are `EXEC` and a
   * single command propagating several effects, and those cannot nest — a command
   * inside `EXEC` that propagates twice is already inside the transaction's group.
   */
  beginGroup(db, { wrapAlways = false } = {}) {
    if (this.#group !== null) return;
    this.#group = [];
    this.#groupDb = db;
    this.#groupWrapAlways = wrapAlways;
  }

  /** Ends the group, wrapping it according to the table in the class note. */
  endGroup() {
    const group = this.#group;
    const wrapAlways = this.#groupWrapAlways;
    this.#group = null;
    this.#groupWrapAlways = false;
    if (group === null || group.length === 0) return;

    this.#emitSelect(this.#groupDb);

    if (group.length === 1 && !wrapAlways) {
      this.#push(group[0]);
      return;
    }

    this.#push(encodeCommand(['MULTI']));
    for (const command of group) this.#push(command);
    this.#push(encodeCommand(['EXEC']));
  }

  /**
   * Adds one command.
   *
   * @param {number} db the database it applied to
   * @param {Array<string | Buffer>} argv the command as it should be replayed
   */
  append(db, argv) {
    const encoded = encodeCommand(argv);

    if (this.#group !== null) {
      // Held back: the group does not know yet whether it needs a wrapper. A database
      // change inside a group is recorded against the group as a whole, which is the
      // only shape the two callers can produce.
      this.#groupDb = db;
      this.#group.push(encoded);
      return;
    }

    this.#emitSelect(db);
    this.#push(encoded);
  }

  /**
   * Everything buffered, as one `Buffer`, leaving the buffer empty.
   *
   * The `SELECT` state deliberately **survives** a take: the bytes have gone to the
   * file, so a replay reaching them is already in that database, and re-emitting
   * `SELECT` on every flush would bloat the log.
   */
  take() {
    if (this.#pending.length === 0) return Buffer.alloc(0);
    const out =
      this.#pending.length === 1 ? this.#pending[0] : Buffer.concat(this.#pending, this.#bytes);
    this.#pending = [];
    this.#bytes = 0;
    return out;
  }

  /**
   * Forgets everything, including which database the log is in.
   *
   * A rewrite replaces the file wholesale, so the next command must re-emit `SELECT`.
   * Missing that would produce a log whose first command lands in database 0 by
   * accident.
   */
  reset() {
    this.#pending = [];
    this.#bytes = 0;
    this.#currentDb = -1;
    this.#group = null;
  }

  #emitSelect(db) {
    if (db === this.#currentDb) return;
    this.#push(encodeCommand(['SELECT', String(db)]));
    this.#currentDb = db;
  }

  #push(encoded) {
    this.#pending.push(encoded);
    this.#bytes += encoded.length;
  }
}

/**
 * One command as a RESP array — the same encoding a client would have sent.
 *
 * That is the whole cleverness of the format: an AOF is a transcript of a session, so a
 * loader is a client that never disconnects, and anything able to speak RESP can read
 * the file.
 *
 * @param {Array<string | Buffer>} argv
 * @returns {Buffer}
 */
export function encodeCommand(argv) {
  const parts = [Buffer.from(`*${argv.length}\r\n`, 'latin1')];
  for (const arg of argv) {
    const value = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg), 'latin1');
    parts.push(Buffer.from(`$${value.length}\r\n`, 'latin1'), value, CRLF);
  }
  return Buffer.concat(parts);
}

const CRLF = Buffer.from('\r\n', 'latin1');
