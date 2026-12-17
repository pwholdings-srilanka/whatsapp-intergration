/**
 * Pure lockout rule: if any `max` consecutive failures happened within `windowMs`,
 * the client is locked until the last of them + `lockMs`. Returns the latest such
 * time (ms epoch), or null when no run of failures qualifies.
 */
export function lockedUntil(failuresMs: number[], max: number, windowMs: number, lockMs: number): number | null {
  const t = [...failuresMs].sort((a, b) => a - b);
  let until = 0;
  for (let j = max - 1; j < t.length; j++) {
    if (t[j]! - t[j - max + 1]! <= windowMs) until = Math.max(until, t[j]! + lockMs);
  }
  return until || null;
}

/** Seconds left on a lock (rounded up), or 0 if not locked. */
export function retryAfterSeconds(until: number | null, nowMs = Date.now()): number {
  return until && until > nowMs ? Math.ceil((until - nowMs) / 1000) : 0;
}
