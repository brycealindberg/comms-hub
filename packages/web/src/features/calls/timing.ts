export function recordingTime(currentTime: number, startedAtMs = 0) {
  return currentTime + startedAtMs / 1000;
}

export function trackTime(seconds: number, startedAtMs = 0, duration = Infinity) {
  return Math.min(Math.max(0, seconds - startedAtMs / 1000), Number.isFinite(duration) ? duration : Infinity);
}

export function formatCallTime(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  return [hours ? pad(hours) : null, pad(Math.floor(total / 60) % 60), pad(total % 60)]
    .filter(Boolean)
    .join(":");
}

/** Last turn to start at or before the playhead, excluding silent gaps. Input is chronological. */
export function activeTurnIndex(turns: readonly { start: number; end: number }[], seconds: number): number {
  let lo = 0;
  let hi = turns.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (turns[mid]!.start <= seconds) lo = mid + 1;
    else hi = mid;
  }
  const turn = turns[lo - 1];
  return turn && seconds < turn.end ? lo - 1 : -1;
}
