/**
 * Turns Redis' inclusive, negative-tolerant range arguments into concrete bounds.
 *
 * `LRANGE`, `ZRANGE` and `LTRIM` all share these rules, and every one of them was
 * checked against the reference server rather than inferred:
 *
 * | Arguments on a 3-element collection | Result |
 * | --- | --- |
 * | `0 -1` | all three |
 * | `-2 -1` | last two |
 * | `-100 100` | all three — both ends clamp |
 * | `5 10` | empty; start is past the end |
 * | `2 1` | empty; start is after stop |
 *
 * A negative *start* clamps to 0 rather than wrapping: `-100` on three elements
 * means "from the beginning", not "from index -97".
 *
 * @param {number} start
 * @param {number} stop
 * @param {number} length
 * @returns {{ start: number, stop: number } | null} null when the range is empty
 */
export function normalizeRangeIndices(start, stop, length) {
  if (length === 0) return null;

  let from = start < 0 ? length + start : start;
  let to = stop < 0 ? length + stop : stop;

  if (from < 0) from = 0;
  if (to >= length) to = length - 1;

  if (from > to || from >= length) return null;
  return { start: from, stop: to };
}

/**
 * Resolves a single index, allowing negatives to count from the end.
 * `LINDEX` and `LSET` use this.
 *
 * @param {number} index
 * @param {number} length
 * @returns {number} -1 when out of range
 */
export function normalizeIndex(index, length) {
  const resolved = index < 0 ? length + index : index;
  return resolved < 0 || resolved >= length ? -1 : resolved;
}
