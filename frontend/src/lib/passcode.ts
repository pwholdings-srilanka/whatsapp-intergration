/** Mirrors backend/src/lib/passcode.ts isWeakPasscode for instant inline feedback. The server re-checks. */
export function isWeakPasscode(code: string): boolean {
  if (!/^\d+$/.test(code)) return true;
  const d = [...code].map(Number);
  const step = (dir: 1 | -1) => d.every((x, i) => i === 0 || x === (d[i - 1]! + dir + 10) % 10);
  if (step(1) || step(-1)) return true;
  for (let p = 1; p <= 3; p++) {
    if (code.length % p === 0 && code === code.slice(0, p).repeat(code.length / p)) return true;
  }
  return false;
}
