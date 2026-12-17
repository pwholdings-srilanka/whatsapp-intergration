"use client";

import { useCallback, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { DOC_UI } from "@/lib/docTypes";
import type { DocType, DocumentRow, QueueResult } from "@/lib/types";
import { useToast } from "@/components/ui/Toast";
import { useCompany } from "../CompanyContext";
import { skipSummary } from "../invoices/InvoiceBits";
import { DocumentSendDialog } from "./DocumentSendDialog";

/** Fired on window after a document send or undo, so open lists, panes and Home reload. */
export const DOCUMENTS_CHANGED = "portal:documents-changed";

export const isDocSent = (d: Pick<DocumentRow, "sendStatus">) => ["sent", "delivered", "read"].includes(d.sendStatus);
export const canSendDoc = (d: DocumentRow) => !d.removed && d.phoneStatus === "ok" && d.sendStatus !== "queued" && d.sendStatus !== "sending";
/** Sending one document: its number can be typed in the send window, so a missing saved number doesn't block it. */
export const canSendOneDoc = (d: DocumentRow) => !d.removed && d.sendStatus !== "queued" && d.sendStatus !== "sending";
export const docSendLabel = (d: DocumentRow) => (d.sendStatus === "failed" ? "Retry" : isDocSent(d) ? "Resend" : "Send");

/** The document send window plus the "Sending…" toast with Undo (like invoices). */
export function useDocSendFlow(type: DocType) {
  const ui = DOC_UI[type];
  const toast = useToast();
  const { refreshStatus } = useCompany();
  const [dialog, setDialog] = useState<{ docs: DocumentRow[]; resend: boolean } | null>(null);

  const changed = useCallback(() => {
    refreshStatus();
    window.dispatchEvent(new Event(DOCUMENTS_CHANGED));
  }, [refreshStatus]);

  const many = useCallback((n: number) => `${n} ${n === 1 ? ui.noun : ui.plural.toLowerCase()}`, [ui]);

  const undo = useCallback(
    async (batchId: string) => {
      try {
        const r = await api<{ restored: number; alreadySent: number }>("/app/documents/send/undo", { body: { batchId } });
        toast.show(
          r.restored
            ? `Cancelled ${many(r.restored)}.${r.alreadySent ? ` ${r.alreadySent} had already gone out.` : ""}`
            : "Too late to undo: the messages had already gone out.",
          { tone: r.restored ? "success" : "info" },
        );
      } catch (err) {
        toast.show(err instanceof ApiError ? err.message : "Couldn't undo.", { tone: "error" });
      }
      changed();
    },
    [toast, changed, many],
  );

  const onQueued = (r: QueueResult) => {
    setDialog(null);
    changed();
    const skipped = skipSummary(r.skipped);
    if (!r.queued) {
      toast.show(`Nothing was sent${skipped ? `: ${skipped}` : ""}.`, { tone: "info" });
      return;
    }
    toast.show(`Sending ${many(r.queued)}${r.to ? ` to ${r.to}` : ""}…${skipped ? ` ${r.skipped.length} skipped: ${skipped}.` : ""}`, {
      tone: "success",
      durationMs: r.undoSeconds * 1000,
      action: r.batchId ? { label: "Undo", onClick: () => void undo(r.batchId!) } : undefined,
    });
  };

  const open = useCallback((docs: DocumentRow[], resend = docs.some(isDocSent)) => setDialog({ docs, resend }), []);

  const element = (
    <DocumentSendDialog
      open={!!dialog}
      type={type}
      docs={dialog?.docs ?? []}
      resend={dialog?.resend ?? false}
      onClose={() => setDialog(null)}
      onQueued={onQueued}
    />
  );
  return { open, element };
}
