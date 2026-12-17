import { describe, expect, it } from "vitest";
import { signToken, verifyToken } from "../src/lib/jwt.js";
import { lockedUntil, retryAfterSeconds } from "../src/lib/lockout.js";
import { generatePasscode, isWeakPasscode, lookupHash, safeEqualHex } from "../src/lib/passcode.js";

describe("passcode", () => {
  it("generates 6 random digits, never weak, leading zeros allowed", () => {
    const seen = new Set<string>();
    let leadingZero = false;
    for (let i = 0; i < 5000; i++) {
      const p = generatePasscode();
      expect(p).toMatch(/^\d{6}$/);
      expect(isWeakPasscode(p)).toBe(false);
      if (p.startsWith("0")) leadingZero = true;
      seen.add(p);
    }
    expect(leadingZero).toBe(true);
    expect(seen.size).toBeGreaterThan(4900);
  });

  it.each(["000000", "111111", "123456", "654321", "890123", "121212", "123123", "abcdef", "12345"])(
    "treats %s as weak or invalid",
    (code) => {
      const acceptable = /^\d{6}$/.test(code) && !isWeakPasscode(code);
      expect(acceptable).toBe(false);
    },
  );

  it.each(["482913", "027461", "905318"])("accepts %s", (code) => {
    expect(isWeakPasscode(code)).toBe(false);
  });

  it("HMAC lookup is deterministic, pepper-dependent and compares in constant time", () => {
    const a = lookupHash("pepper-1", "482913");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(lookupHash("pepper-1", "482913")).toBe(a);
    expect(lookupHash("pepper-2", "482913")).not.toBe(a);
    expect(safeEqualHex(a, lookupHash("pepper-1", "482913"))).toBe(true);
    expect(safeEqualHex(a, lookupHash("pepper-1", "482914"))).toBe(false);
    expect(safeEqualHex(a, "")).toBe(false);
  });
});

describe("session token", () => {
  const secret = "x".repeat(48);
  const now = 1_700_000_000;
  const claims = { sub: "c1", role: "company" as const, ver: 2, iat: now, exp: now + 60 };

  it("round-trips valid claims", () => {
    expect(verifyToken(signToken(claims, secret), secret, now)).toEqual(claims);
  });

  it("rejects expired, tampered or wrongly signed tokens", () => {
    const t = signToken(claims, secret);
    expect(verifyToken(t, secret, now + 61)).toBeNull();
    expect(verifyToken(t, "y".repeat(48), now)).toBeNull();
    const [h, , s] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ ...claims, role: "admin" })).toString("base64url");
    expect(verifyToken(`${h}.${forged}.${s}`, secret, now)).toBeNull();
    expect(verifyToken("garbage", secret, now)).toBeNull();
  });
});

describe("lockout", () => {
  const MIN = 60_000;
  const t0 = 1_700_000_000_000;

  it("locks after 5 failures within the window, for the lock duration", () => {
    const f = [0, 1, 2, 3, 4].map((m) => t0 + m * MIN);
    const until = lockedUntil(f, 5, 15 * MIN, 15 * MIN);
    expect(until).toBe(t0 + 4 * MIN + 15 * MIN);
    expect(retryAfterSeconds(until, t0 + 5 * MIN)).toBe(14 * 60);
    expect(retryAfterSeconds(until, t0 + 20 * MIN)).toBe(0); // unlocked after the window
  });

  it("does not lock on 4 failures or on failures spread wider than the window", () => {
    expect(lockedUntil([0, 1, 2, 3].map((m) => t0 + m * MIN), 5, 15 * MIN, 15 * MIN)).toBeNull();
    expect(lockedUntil([0, 5, 10, 15, 20].map((m) => t0 + m * MIN), 5, 15 * MIN, 15 * MIN)).toBeNull();
  });
});
