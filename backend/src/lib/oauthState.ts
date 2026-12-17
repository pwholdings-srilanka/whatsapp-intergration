import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * OAuth `state` for the Zoho redirect. The return trip from Zoho is a cross-site
 * navigation, so the SameSite=Strict session cookie is not sent; instead the state
 * carries the company id, the portal's organization id + session version, signed and short-lived, and its nonce
 * must match a SameSite=Lax cookie set in the same browser when the flow started.
 */
export interface OAuthState {
  cid: string;
  /** The organization being connected (zoho_orgs.id). */
  oid?: string;
  ver: number;
  nonce: string;
  exp: number;
}

const DOMAIN = "zoho-oauth-state:v1:";
const sign = (body: string, secret: string) => createHmac("sha256", DOMAIN + secret).update(body).digest("base64url");

export function newNonce(): string {
  return randomBytes(16).toString("base64url");
}

export function signState(s: OAuthState, secret: string): string {
  const body = Buffer.from(JSON.stringify(s)).toString("base64url");
  return `${body}.${sign(body, secret)}`;
}

export function verifyState(token: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): OAuthState | null {
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const a = Buffer.from(mac);
  const b = Buffer.from(sign(body, secret));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as OAuthState;
    if (typeof s.cid !== "string" || typeof s.ver !== "number" || typeof s.nonce !== "string" || typeof s.exp !== "number") return null;
    return s.exp > nowSec ? s : null;
  } catch {
    return null;
  }
}

export function sameNonce(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
