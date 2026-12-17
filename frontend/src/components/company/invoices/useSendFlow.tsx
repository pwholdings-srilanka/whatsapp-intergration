"use client";

import { useCallback, useState } from "react";
import { ApiError, api } from "@/lib/api";
import type { InvoiceRow, QueueResult } from "@/lib/types";
import { useToast } from "@/components/ui/Toast";
import { useCompany } from "../CompanyContext";
import { skipSummary } from "./InvoiceBits";
import { SendDialog } from "./SendDialog";

/** Fired on window after a send or an undo, so any open invoice list or dashboard reloads. */
export const INVOICES_CHANGED = "portal:invoices-changed";

export const isSent = (i: Pick<InvoiceRow, "sendStatus">) => ["sent", "delivered", "read"].includes(i.sendStatus);
export const canSend = (i: InvoiceRow) => !i.removed && i.phoneStatus === "ok" && i.sendStatus !== "queued" && i.sendStatus !== "sending";
/** Sending one invoice: its number can be typed in the send window, so a missing saved number doesn't block it. */
export const canSendOne = (i: InvoiceRow) => !i.removed && i.sendStatus !== "queued" && i.sendStatus !== "sending";
/** Send / Resend / Retry, by where the invoice is. */
export const sendLabel = (i: InvoiceRow) => (i.sendStatus === "failed" ? "Retry" : isSent(i) ? "Resend" : "Send");

/**
 * The send window plus what follows it: the "Sending…" toast with Undo, and refreshing the
 * sidebar counts. `onChange` runs after a send or an undo so the caller can reload its data.
 */
export function useSendFlow(onChange?: () => void) {
  const toast = useToast();
  const { refreshStatus } = useCompany();
  const [dialog, setDialog] = useState<{ invoices: InvoiceRow[]; resend: boolean } | null>(null);

  const changed = useCallback(() => {
    refreshStatus();
    onChange?.();
    window.dispatchEvent(new Event(INVOICES_CHANGED));
  }, [refreshStatus, onChange]);

  const undo = useCallback(
    async (batchId: string) => {
      try {
        const r = await api<{ restored: number; alreadySent: number }>("/app/invoices/send/undo", { body: { batchId } });
        toast.show(
          r.restored
            ? `Cancelled ${r.restored} invoice${r.restored === 1 ? "" : "s"}.${r.alreadySent ? ` ${r.alreadySent} had already gone out.` : ""}`
            : "Too late to undo: the messages had already gone out.",
          { tone: r.restored ? "success" : "info" },
        );
      } catch (err) {
        toast.show(err instanceof ApiError ? err.message : "Couldn't undo.", { tone: "error" });
      }
      changed();
    },
    [toast, changed],
  );

  const onQueued = (r: QueueResult) => {
    setDialog(null);
    changed();
    const skipped = skipSummary(r.skipped);
    if (!r.queued) {
      toast.show(`Nothing was sent${skipped ? `: ${skipped}` : ""}.`, { tone: "info" });
      return;
    }
    toast.show(`Sending ${r.queued} invoice${r.queued === 1 ? "" : "s"}${r.to ? ` to ${r.to}` : ""}…${skipped ? ` ${r.skipped.length} skipped: ${skipped}.` : ""}`, {
      tone: "success",
      durationMs: r.undoSeconds * 1000,
      action: r.batchId ? { label: "Undo", onClick: () => void undo(r.batchId!) } : undefined,
    });
  };

  const open = useCallback((invoices: InvoiceRow[], resend = invoices.some(isSent)) => setDialog({ invoices, resend }), []);

  const element = (
    <SendDialog
      open={!!dialog}
      invoices={dialog?.invoices ?? []}
      resend={dialog?.resend ?? false}
      onClose={() => setDialog(null)}
      onQueued={onQueued}
    />
  );
  return { open, element };
}
