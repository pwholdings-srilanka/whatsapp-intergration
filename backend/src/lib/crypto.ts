import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * AES-256-GCM for stored third-party secrets (Zoho client secret / refresh token,
 * WhatsApp tokens). Stored as `iv:ciphertext:tag`, each part base64, with a fresh
 * random 12-byte IV per value.
 */
export function encryptSecret(keyB64: string, plain: string): string {
  const key = Buffer.from(keyB64, "base64");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, ct, cipher.getAuthTag()].map((b) => b.toString("base64")).join(":");
}

export function decryptSecret(keyB64: string, stored: string): string {
  const [iv, ct, tag] = stored.split(":").map((p) => Buffer.from(p, "base64"));
  if (!iv || !ct || !tag || iv.length !== 12 || tag.length !== 16) throw new Error("Malformed encrypted value");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

/** `••••••ab12`: enough to recognise a value, never enough to use it. */
export function maskSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  return `••••••${value.slice(-4)}`;
}

/** AES-256-GCM for stored bytes (files waiting to be sent): iv (12) | ciphertext | tag (16), fresh IV each time. */
export function encryptBytes(keyB64: string, plain: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, ct, cipher.getAuthTag()]);
}

export function decryptBytes(keyB64: string, stored: Buffer): Buffer {
  if (stored.length < 28) throw new Error("Malformed encrypted value");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), stored.subarray(0, 12));
  decipher.setAuthTag(stored.subarray(stored.length - 16));
  return Buffer.concat([decipher.update(stored.subarray(12, stored.length - 16)), decipher.final()]);
}
