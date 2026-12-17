import { isSupportedCountry, parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js/max";

export type PhoneStatus = "ok" | "missing" | "invalid";

export interface NormalizedPhone {
  /** E.164, e.g. +94771234567, when status is "ok". */
  e164: string | null;
  status: PhoneStatus;
}

export const isCountry = (c: string): c is CountryCode => isSupportedCountry(c);

/**
 * Normalizes a phone number typed in any common local or international form
 * (0771234567, 771234567, +94 77 123 4567, 0094771234567) to E.164, using the
 * company's default country for numbers without a country code. Only numbers that can
 * receive WhatsApp (mobile, or fixed-line-or-mobile where the plan is ambiguous) are "ok".
 */
export function normalizePhone(raw: string | null | undefined, country: string): NormalizedPhone {
  const text = (raw ?? "").trim();
  if (!text) return { e164: null, status: "missing" };
  const cc = isCountry(country) ? country : "LK";
  // "00" international prefix → "+"
  const cleaned = text.replace(/^\s*00/, "+");
  const p = parsePhoneNumberFromString(cleaned, cc);
  if (!p || !p.isValid()) return { e164: null, status: "invalid" };
  const type = p.getType();
  if (type && type !== "MOBILE" && type !== "FIXED_LINE_OR_MOBILE") return { e164: null, status: "invalid" };
  return { e164: p.number, status: "ok" };
}

/** For logs and UIs: only the last 4 digits. */
export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return "";
  const digits = phone.replace(/\D/g, "");
  return digits.length <= 4 ? "••••" : `••••${digits.slice(-4)}`;
}
