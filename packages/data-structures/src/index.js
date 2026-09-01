/**
 * `@myredis/data-structures` — the structures behind the Redis value types.
 *
 * Split from `@myredis/core` because these are *general* structures with no notion
 * of a keyspace, a client or a command. That separation is what lets the skip list
 * be tested against a naive sorted array over tens of thousands of randomised
 * operations without a server in sight.
 *
 * | Type | Structure | Why |
 * | --- | --- | --- |
 * | list | `Deque` (ring buffer) | O(1) at both ends *and* O(1) indexing |
 * | set | native `Set` of latin1 members | O(1) membership |
 * | hash | native `Map` of latin1 fields | O(1) field access, stable order |
 * | sorted set | `SkipList` + score `Map` | O(log n) rank and range, O(1) score |
 * | expiry index | `MinHeap` keyed on expiry time | O(1) "is anything due?", O(log n) per collection |
 * | scan cursor | `ScanIndex` (slot array) | O(1) resumption with a position no neighbour can move |
 */
export { Deque } from './deque.js';
export { MinHeap } from './min-heap.js';
export { ScanIndex } from './scan-index.js';
export { SkipList, SKIPLIST_MAX_LEVEL, SKIPLIST_P } from './skip-list.js';
export { SortedSet } from './sorted-set.js';
export { RedisList } from './redis-list.js';
export { RedisSet } from './redis-set.js';
export { RedisHash } from './redis-hash.js';
export { normalizeRangeIndices, normalizeIndex } from './range.js';
