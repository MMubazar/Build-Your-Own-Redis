import { encodeArrayOf, encodeBulkString, encodeInteger, SHARED } from '@myredis/protocol';
import { globMatch, isMatchAllPattern } from '@myredis/shared/util';
import { decodeKey } from '@myredis/core';

const MESSAGE = encodeBulkString(Buffer.from('message', 'latin1'));
const PMESSAGE = encodeBulkString(Buffer.from('pmessage', 'latin1'));
const SUBSCRIBE = encodeBulkString(Buffer.from('subscribe', 'latin1'));
const UNSUBSCRIBE = encodeBulkString(Buffer.from('unsubscribe', 'latin1'));
const PSUBSCRIBE = encodeBulkString(Buffer.from('psubscribe', 'latin1'));
const PUNSUBSCRIBE = encodeBulkString(Buffer.from('punsubscribe', 'latin1'));

/**
 * Channels, patterns, and who is listening to each.
 *
 * Pub/sub is the first thing in MyRedis where the server speaks **without being
 * asked**. Every reply so far has answered a command on the same connection; a
 * `message` frame arrives on a connection that is not waiting for anything. That one
 * difference drives most of the design here, and all of the testing difficulty — a
 * harness that pairs one reply to one command desynchronises the moment a publish
 * lands.
 *
 * ## Two maps, not one
 *
 * ```
 * #channels   "news"   -> {clientA, clientB}
 *             "sport"  -> {clientA}
 * #patterns   "news.*" -> {clientC}
 *             "n*"     -> {clientC, clientD}
 * ```
 *
 * A channel publish is a single `Map.get`. A **pattern** publish cannot be: a pattern
 * is not a key, so there is nothing to look up. Every pattern has to be tested against
 * the channel, which makes `PUBLISH` O(patterns). Redis has exactly the same cost and
 * for the same reason — it walks `server.pubsub_patterns` on every publish — so this
 * is faithful rather than lazy, and it is why a server with thousands of distinct
 * patterns publishes slowly.
 *
 * | Operation | Cost |
 * | --- | --- |
 * | `subscribe`, `unsubscribe`, `psubscribe`, `punsubscribe` | O(1) |
 * | `publish` to a channel | O(subscribers) |
 * | `publish`, pattern half | O(distinct patterns + matches) |
 * | `channels()` | O(channels) |
 * | `releaseClient` | O(that client's subscriptions) |
 *
 * ## Databases do not apply
 *
 * `SELECT` has no effect on pub/sub: a subscriber on database 0 receives a message
 * published from database 7. Verified. So neither map is nested by database, unlike
 * `WatchRegistry`, which is — the two look similar and are not.
 */
export class PubSubRegistry {
  /** @type {Map<string, Set<object>>} channel -> subscribers */
  #channels = new Map();
  /** @type {Map<string, Set<object>>} pattern -> subscribers */
  #patterns = new Map();
  /**
   * (client, pattern) pairs, which is what `PUBSUB NUMPAT` reports.
   *
   * Not the number of *distinct* patterns: two clients subscribed to `same.*` make
   * `NUMPAT` answer 2, because Redis 6.0 keeps pattern subscriptions in a flat list
   * and returns its length. Verified, and the obvious implementation gets it wrong.
   */
  #patternPairs = 0;
  #deliver;

  /**
   * @param {object} deps
   * @param {(client: object, bytes: Buffer) => void} deps.deliver How a frame reaches a
   *   connection. A callback so this class never learns what a socket is.
   */
  constructor({ deliver }) {
    this.#deliver = deliver;
  }

  get channelCount() {
    return this.#channels.size;
  }

  /** `PUBSUB NUMPAT`. */
  get patternCount() {
    return this.#patternPairs;
  }

  get stats() {
    return { channels: this.#channels.size, patterns: this.#patternPairs };
  }

  // ── subscribing ─────────────────────────────────────────────────────────────

  /**
   * The four subscribe/unsubscribe commands all answer the same three-element frame:
   * the verb, the channel or pattern, and **the client's total subscription count** —
   * channels and patterns added together, not just the kind being changed. So
   * `PSUBSCRIBE p` on a client already holding four channels answers `:5`. Verified.
   */
  #confirm(client, verb, name, count) {
    return encodeArrayOf([
      verb,
      name === null ? SHARED.nilBulk : encodeBulkString(name),
      encodeInteger(count),
    ]);
  }

  /** Channels plus patterns. Subscriber mode ends only when this reaches zero. */
  static subscriptionCount(client) {
    return client.subscriptions.size + client.patternSubscriptions.size;
  }

  /**
   * @param {object} client
   * @param {Buffer} channelBuffer
   * @returns {Buffer} the confirmation frame
   */
  subscribe(client, channelBuffer) {
    const channel = channelBuffer.toString('latin1');

    // A repeat subscription is not an error and does not change the count — it just
    // gets confirmed again. Verified.
    if (!client.subscriptions.has(channel)) {
      client.subscriptions.add(channel);
      let subscribers = this.#channels.get(channel);
      if (subscribers === undefined) {
        subscribers = new Set();
        this.#channels.set(channel, subscribers);
      }
      subscribers.add(client);
    }

    return this.#confirm(
      client,
      SUBSCRIBE,
      channelBuffer,
      PubSubRegistry.subscriptionCount(client),
    );
  }

  /**
   * @param {object} client
   * @param {Buffer | null} channelBuffer `null` unsubscribes from everything.
   * @returns {Buffer[]} one confirmation per channel — possibly none, and possibly one
   *   carrying a **nil** name when there was nothing to unsubscribe from.
   */
  unsubscribe(client, channelBuffer) {
    if (channelBuffer !== null) {
      const channel = channelBuffer.toString('latin1');
      this.#dropChannel(client, channel);
      // Unsubscribing from a channel the client never held still gets a confirmation.
      return [
        this.#confirm(client, UNSUBSCRIBE, channelBuffer, PubSubRegistry.subscriptionCount(client)),
      ];
    }

    if (client.subscriptions.size === 0) {
      // `UNSUBSCRIBE` with nothing subscribed answers one frame with a *nil* channel
      // name and a count of zero, rather than an empty reply. Verified.
      return [this.#confirm(client, UNSUBSCRIBE, null, PubSubRegistry.subscriptionCount(client))];
    }

    const frames = [];
    for (const channel of [...client.subscriptions]) {
      this.#dropChannel(client, channel);
      frames.push(
        this.#confirm(
          client,
          UNSUBSCRIBE,
          decodeKey(channel),
          PubSubRegistry.subscriptionCount(client),
        ),
      );
    }
    return frames;
  }

  /**
   * @param {object} client
   * @param {Buffer} patternBuffer
   * @returns {Buffer}
   */
  psubscribe(client, patternBuffer) {
    const pattern = patternBuffer.toString('latin1');

    if (!client.patternSubscriptions.has(pattern)) {
      client.patternSubscriptions.add(pattern);
      let subscribers = this.#patterns.get(pattern);
      if (subscribers === undefined) {
        subscribers = new Set();
        this.#patterns.set(pattern, subscribers);
      }
      subscribers.add(client);
      this.#patternPairs += 1;
    }

    return this.#confirm(
      client,
      PSUBSCRIBE,
      patternBuffer,
      PubSubRegistry.subscriptionCount(client),
    );
  }

  /**
   * @param {object} client
   * @param {Buffer | null} patternBuffer `null` unsubscribes from every pattern.
   * @returns {Buffer[]}
   */
  punsubscribe(client, patternBuffer) {
    if (patternBuffer !== null) {
      this.#dropPattern(client, patternBuffer.toString('latin1'));
      return [
        this.#confirm(
          client,
          PUNSUBSCRIBE,
          patternBuffer,
          PubSubRegistry.subscriptionCount(client),
        ),
      ];
    }

    if (client.patternSubscriptions.size === 0) {
      return [this.#confirm(client, PUNSUBSCRIBE, null, PubSubRegistry.subscriptionCount(client))];
    }

    const frames = [];
    for (const pattern of [...client.patternSubscriptions]) {
      this.#dropPattern(client, pattern);
      frames.push(
        this.#confirm(
          client,
          PUNSUBSCRIBE,
          decodeKey(pattern),
          PubSubRegistry.subscriptionCount(client),
        ),
      );
    }
    return frames;
  }

  // ── publishing ──────────────────────────────────────────────────────────────

  /**
   * Delivers to channel subscribers, then to pattern subscribers.
   *
   * The order matters and is observable: a client subscribed to `dual` *and* to `du*`
   * receives the `message` frame first and the `pmessage` second. Verified.
   *
   * The reply counts **deliveries, not clients** — that same client is counted twice,
   * and so is a client holding two patterns that both match. Verified.
   *
   * Each frame is encoded once and the same buffer is written to every recipient; a
   * fan-out to a thousand subscribers must not build a thousand copies of the payload.
   *
   * @param {Buffer} channelBuffer
   * @param {Buffer} payload
   * @returns {number} how many deliveries were made
   */
  publish(channelBuffer, payload) {
    const channel = channelBuffer.toString('latin1');
    let delivered = 0;

    const subscribers = this.#channels.get(channel);
    if (subscribers !== undefined && subscribers.size > 0) {
      const frame = encodeArrayOf([
        MESSAGE,
        encodeBulkString(channelBuffer),
        encodeBulkString(payload),
      ]);
      for (const client of subscribers) {
        this.#deliver(client, frame);
        delivered += 1;
      }
    }

    // No lookup is possible here: a pattern is not a key, so every one has to be tried.
    // Redis walks its whole pattern list on each publish for the same reason.
    if (this.#patterns.size > 0) {
      for (const [pattern, watchers] of this.#patterns) {
        if (watchers.size === 0) continue;
        const patternBuffer = decodeKey(pattern);
        // A lone `*` bypasses the matcher rather than being passed to it — the same
        // call-site rule `SCAN … MATCH *` needs, and the only reason a zero-length
        // channel name is reachable by pattern.
        if (!isMatchAllPattern(patternBuffer) && !globMatch(patternBuffer, channelBuffer)) continue;

        const frame = encodeArrayOf([
          PMESSAGE,
          encodeBulkString(patternBuffer),
          encodeBulkString(channelBuffer),
          encodeBulkString(payload),
        ]);
        for (const client of watchers) {
          this.#deliver(client, frame);
          delivered += 1;
        }
      }
    }

    return delivered;
  }

  // ── introspection ───────────────────────────────────────────────────────────

  /**
   * `PUBSUB CHANNELS [pattern]`.
   *
   * Only channels with at least one subscriber, and **patterns are not channels** — a
   * client holding only `news.*` puts nothing in this list. Verified.
   *
   * @param {Buffer | null} patternBuffer
   * @returns {Buffer[]} channel names
   */
  channels(patternBuffer) {
    const matchAll = patternBuffer === null || isMatchAllPattern(patternBuffer);
    const out = [];
    for (const [channel, subscribers] of this.#channels) {
      if (subscribers.size === 0) continue;
      const channelBuffer = decodeKey(channel);
      if (!matchAll && !globMatch(patternBuffer, channelBuffer)) continue;
      out.push(channelBuffer);
    }
    return out;
  }

  /**
   * `PUBSUB NUMSUB [channel …]`. Excludes pattern subscribers, and reports `0` for a
   * channel nobody is on rather than omitting it.
   *
   * @param {Buffer} channelBuffer
   * @returns {number}
   */
  subscriberCount(channelBuffer) {
    return this.#channels.get(channelBuffer.toString('latin1'))?.size ?? 0;
  }

  // ── lifecycle ───────────────────────────────────────────────────────────────

  /** Drops everything a connection held. Disconnection and `RESET` both end here. */
  releaseClient(client) {
    for (const channel of client.subscriptions) this.#removeChannelEntry(channel, client);
    client.subscriptions.clear();

    for (const pattern of client.patternSubscriptions) this.#removePatternEntry(pattern, client);
    client.patternSubscriptions.clear();
  }

  #dropChannel(client, channel) {
    if (!client.subscriptions.delete(channel)) return;
    this.#removeChannelEntry(channel, client);
  }

  #dropPattern(client, pattern) {
    if (!client.patternSubscriptions.delete(pattern)) return;
    this.#removePatternEntry(pattern, client);
  }

  #removeChannelEntry(channel, client) {
    const subscribers = this.#channels.get(channel);
    if (subscribers === undefined) return;
    subscribers.delete(client);
    // Pruned, so `PUBSUB CHANNELS` never reports a channel nobody is listening to and
    // the pattern walk in `publish` stays proportional to live subscriptions.
    if (subscribers.size === 0) this.#channels.delete(channel);
  }

  #removePatternEntry(pattern, client) {
    const subscribers = this.#patterns.get(pattern);
    if (subscribers === undefined) return;
    if (subscribers.delete(client)) this.#patternPairs -= 1;
    if (subscribers.size === 0) this.#patterns.delete(pattern);
  }
}
