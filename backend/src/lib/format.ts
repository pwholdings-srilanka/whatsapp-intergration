/** Amount for messages: "LKR 1,116,250" (decimals only when there are cents). */
export function formatMoney(amount: number, currency: string): string {
  const cents = Math.round(amount * 100) % 100 !== 0;
  const n = new Intl.NumberFormat("en-US", { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: 2 }).format(amount);
  return `${currency} ${n}`;
}

/** Date for messages: "15 Jan 2027". Accepts YYYY-MM-DD or a Date. */
export function formatDay(d: string | Date): string {
  const date = typeof d === "string" ? new Date(`${d.slice(0, 10)}T00:00:00Z`) : d;
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(date);
}
