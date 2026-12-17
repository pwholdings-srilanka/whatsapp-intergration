import { createHmac, timingSafeEqual } from "node:crypto";

export type Role = "admin" | "company";

export interface SessionClaims {
  /** "admin" for the admin, the company id for a company. */
  sub: string;
  role: Role;
  /** session_version at issue time; a bump on the server invalidates the token. */
  ver: number;
  iat: number;
  exp: number;
}

const HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");

function sign(data: string, secret: string): string {
  return createHmac("sha256", secret).update(data).digest("base64url");
}

/** Minimal HS256 JWT (no external dependency, header is fixed so `alg` can't be swapped). */
export function signToken(claims: SessionClaims, secret: string): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const body = `${HEADER}.${payload}`;
  return `${body}.${sign(body, secret)}`;
}

export function verifyToken(token: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): SessionClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== HEADER) return null;
  const expected = Buffer.from(sign(`${parts[0]}.${parts[1]}`, secret));
  const actual = Buffer.from(parts[2]!);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const c = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as SessionClaims;
    if (typeof c.exp !== "number" || c.exp <= nowSec) return null;
    if (c.role !== "admin" && c.role !== "company") return null;
    if (typeof c.sub !== "string" || typeof c.ver !== "number") return null;
    return c;
  } catch {
    return null;
  }
}
