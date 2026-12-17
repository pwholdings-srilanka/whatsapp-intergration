import { AlertTriangle } from "lucide-react";
import type { InvoiceRow, SendStatus, SkipReason } from "@/lib/types";
import { StatusBadge, type BadgeTone } from "@/components/ui/StatusBadge";

const STATUS: Record<SendStatus, { tone: BadgeTone; label: string }> = {
  unsent: { tone: "draft", label: "Unsent" },
  queued: { tone: "info", label: "Queued" },
  sending: { tone: "info", label: "Sending" },
  sent: { tone: "info", label: "Sent" },
  delivered: { tone: "ok", label: "Delivered" },
  read: { tone: "ok", label: "Read" },
  failed: { tone: "bad", label: "Failed" },
};

export function SendStatusBadge({ status }: { status: SendStatus }) {
  const s = STATUS[status];
  return <StatusBadge tone={s.tone}>{s.label}</StatusBadge>;
}

/** Masked number, or a warning when the invoice can't be sent on WhatsApp. */
export function PhoneCell({ inv }: { inv: Pick<InvoiceRow, "phone" | "phoneStatus"> }) {
  if (inv.phoneStatus === "ok") return <span className="num text-text-2">{inv.phone}</span>;
  return (
    <span className="inline-flex items-center gap-1 text-[13px] text-warn" title="Fix the customer's mobile number in Zoho Books, then sync">
      <AlertTriangle className="size-3.5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
      {inv.phoneStatus === "missing" ? "No number" : "Not a mobile number"}
    </span>
  );
}

/** Today as YYYY-MM-DD in the browser's time zone. */
export const todayYmd = () => new Date().toLocaleDateString("en-CA");
const today = todayYmd;
export const isOverdue = (inv: Pick<InvoiceRow, "dueDate" | "balance">) => !!inv.dueDate && inv.balance > 0 && inv.dueDate < today();

export const SKIP_LABEL: Record<SkipReason, string> = {
  not_found: "not found",
  removed: "voided or deleted in Zoho Books",
  no_number: "no WhatsApp number",
  invalid_number: "not a mobile number",
  already_queued: "already being sent",
  already_sent: "already sent",
  daily_limit: "over today's limit",
};

/** "10 queued, 2 skipped: no WhatsApp number, already sent" */
export function skipSummary(skipped: { reason: SkipReason }[]): string {
  if (!skipped.length) return "";
  const counts = new Map<SkipReason, number>();
  for (const s of skipped) counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1);
  return [...counts].map(([r, n]) => `${n} ${SKIP_LABEL[r]}`).join(", ");
}

/** Plain-language duration: "about 3 minutes". */
export function aboutDuration(seconds: number): string {
  if (seconds < 60) return "under a minute";
  const m = Math.round(seconds / 60);
  if (m < 60) return `about ${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return `about ${h} hour${h === 1 ? "" : "s"}${rest ? ` ${rest} min` : ""}`;
}
