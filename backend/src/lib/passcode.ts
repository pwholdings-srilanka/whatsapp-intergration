import { createHmac, randomInt, timingSafeEqual } from "node:crypto";

/**
 * Passcodes are never stored. We store HMAC-SHA256(PASSCODE_PEPPER, passcode) as hex:
 * deterministic (so we can look a company up and enforce uniqueness) but useless to an
 * attacker without the server-only pepper. A 6-digit code has only 1M values, so a plain
 * hash would be trivially reversible.
 */
export function lookupHash(pepper: string, passcode: string): string {
  return createHmac("sha256", pepper).update(passcode, "utf8").digest("hex");
}

/** Constant-time comparison of two hex digests. */
export function safeEqualHex(a: string, b: string): boolean {
  const A = Buffer.from(a, "hex");
  const B = Buffer.from(b, "hex");
  return A.length === B.length && A.length > 0 && timingSafeEqual(A, B);
}

/**
 * Weak = easy to guess: all one digit (000000), straight runs up or down (123456, 987654,
 * also wrapping like 890123), or a short repeating block (121212, 123123).
 */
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

/** Random digits from a CSPRNG (leading zeros allowed), never weak. */
export function generatePasscode(length = 6): string {
  for (;;) {
    const code = Array.from({ length }, () => randomInt(10)).join("");
    if (!isWeakPasscode(code)) return code;
  }
}

export const COMPANY_PASSCODE = /^\d{6}$/;
export const ADMIN_PASSCODE = /^\d{8,12}$/;
