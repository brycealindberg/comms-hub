export const windowThreshold = 100;

export function threadOffsets(
  threads: readonly { id: string }[], heights: ReadonlyMap<string, number>, compact: boolean,
) {
  const offsets = [0];
  let total = 0;
  for (const thread of threads) {
    total += (heights.get(thread.id) ?? (compact ? 72 : 98)) + 2;
    offsets.push(total);
  }
  return offsets;
}

function rowAt(offsets: readonly number[], y: number) {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsets[mid]! <= y) lo = mid;
    else hi = mid;
  }
  return lo;
}

export function threadWindow(offsets: readonly number[], top: number, height: number) {
  const count = offsets.length - 1;
  if (count <= windowThreshold) return { start: 0, end: count };
  const overscan = 6;
  return {
    start: Math.max(0, rowAt(offsets, top) - overscan),
    end: Math.min(count, rowAt(offsets, top + height) + 1 + overscan),
  };
}
