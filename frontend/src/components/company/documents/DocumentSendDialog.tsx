"use client";

import { ChevronLeft, ChevronRight, Clock, Info } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { DOC_UI } from "@/lib/docTypes";
import { documentValues, MAX_BODY, renderTemplate, unknownPlaceholders } from "@/lib/messageTemplate";
import type { DocType, DocumentRow, MessageTemplate, QueueResult, SendOptions } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { Spinner } from "@/components/ui/Spinner";
import { handleCompanyAuthError, useCompany } from "../CompanyContext";
import { MessageEditor } from "../MessageEditor";
import { looksLikePhone, SendToField } from "../SendToField";
import { AttachFiles, useAttachments } from "../AttachFiles";
import { WhatsAppPreview } from "../WhatsAppPreview";
import { aboutDuration, SKIP_LABEL } from "../invoices/InvoiceBits";

const selectCls =
  "h-9 w-full rounded border border-border-strong bg-surface px-3 text-sm text-text focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none";

/** The message values of one document (the same the server fills in when it sends). */
export const docValues = (d: DocumentRow, companyName: string) =>
  documentValues(
    d.docType,
    { party: d.party, number: d.number, total: d.total, currency: d.currency, date: d.date, due: d.dueDate, reference: d.reference, paymentMode: d.paymentMode },
    companyName,
  );

/**
 * The send window for quotations, orders and payments: choose a saved message of that type,
 * edit it for this send, check the preview for each document, then send. Same rules as invoices
 * (one at a time, 10-20 s apart, Undo), with Zoho's own PDF of each document.
 */
export function DocumentSendDialog({
  open,
  type,
  docs,
  resend,
  onClose,
  onQueued,
}: {
  open: boolean;
  type: DocType;
  docs: DocumentRow[];
  resend: boolean;
  onClose: () => void;
  onQueued: (r: QueueResult) => void;
}) {
  const ui = DOC_UI[type];
  const router = useRouter();
  const { status } = useCompany();
  const [templates, setTemplates] = useState<MessageTemplate[] | null>(null);
  const [options, setOptions] = useState<SendOptions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [templateId, setTemplateId] = useState("");
  const [body, setBody] = useState("");
  const [saveToTemplate, setSaveToTemplate] = useState(false);
  // Extra files (PDF or images) sent after the document PDF; removed again if the window closes unsent.
  const att = useAttachments(open);
  const [preview, setPreview] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One item only: send to another number, for this send only (never saved).
  const [useOther, setUseOther] = useState(false);
  const [otherPhone, setOtherPhone] = useState("");
  const [phoneTouched, setPhoneTouched] = useState(false);
  const [phoneError, setPhoneError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    Promise.all([api<{ templates: MessageTemplate[] }>(`/app/templates?docType=${type}`), api<SendOptions>("/app/invoices/send/options")])
      .then(([t, o]) => {
        if (!alive) return;
        const def = t.templates.find((x) => x.isDefault) ?? t.templates[0];
        setTemplates(t.templates);
        setOptions(o);
        setTemplateId(def?.id ?? "");
        setBody(def?.body ?? "");
        setSaveToTemplate(false);
        setPreview(0);
        setError(null);
        setLoadError(null);
        setUseOther(false);
        setOtherPhone("");
        setPhoneTouched(false);
        setPhoneError(null);
      })
      .catch((err) => {
        if (alive && !handleCompanyAuthError(err, router)) setLoadError(err instanceof ApiError ? err.message : "Couldn't load the send options.");
      });
    return () => {
      alive = false;
    };
  }, [open, type, router]);

  const one = docs.length === 1 ? docs[0]! : null;
  /** Sending one item to a typed number: its saved number doesn't matter then. */
  const typed = !!one && (useOther || one.phoneStatus !== "ok");
  const eligible = useMemo(
    () =>
      docs.filter(
        (d) =>
          !d.removed &&
          (typed || d.phoneStatus === "ok") &&
          (d.sendStatus === "unsent" || d.sendStatus === "failed" || (resend && ["sent", "delivered", "read"].includes(d.sendStatus))),
      ),
    [docs, resend, typed],
  );
  const noNumber = typed ? 0 : docs.filter((d) => !d.removed && d.phoneStatus !== "ok").length;
  const notAgain = docs.length - eligible.length - noNumber;
  const willSend = options ? Math.min(eligible.length, options.remainingToday) : eligible.length;
  const overLimit = options ? eligible.length - willSend : 0;

  const current = eligible[Math.min(preview, Math.max(0, eligible.length - 1))];
  const saved = templates?.find((t) => t.id === templateId);
  const edited = !!saved && saved.body !== body;
  const bad = unknownPlaceholders(body, type);
  const bodyError = !body.trim()
    ? "Enter the message text."
    : body.length > MAX_BODY
      ? `Use ${MAX_BODY.toLocaleString("en")} characters or fewer.`
      : bad.length
        ? `Unknown field ${bad.map((b) => `{${b}}`).join(", ")}. Use the Insert field buttons.`
        : null;

  const phoneInvalid = typed && !looksLikePhone(otherPhone);
  const shownPhoneError = typed
    ? (phoneError ?? (phoneTouched && phoneInvalid ? (otherPhone.trim() ? "Enter a valid mobile number, e.g. 077 123 4567." : "Enter a mobile number.") : null))
    : null;

  const gapAvg = options ? (options.minGapSeconds + options.maxGapSeconds) / 2 : 15;
  const waBlocked = options?.whatsapp === "not_linked";
  const waOffline = options && !waBlocked && options.whatsapp !== "connected";
  const zohoBlocked = options ? !options.zohoConnected : false;
  const party = ui.partyLabel.toLowerCase();
  const many = (n: number) => (n === 1 ? ui.noun : ui.plural.toLowerCase());

  const send = async () => {
    if (phoneInvalid) setPhoneTouched(true);
    if (bodyError || phoneInvalid || !willSend || sending) return;
    setSending(true);
    setError(null);
    try {
      const r = await api<QueueResult>("/app/documents/send", {
        body: { docType: type, documentIds: docs.map((d) => d.id), resend, body, templateId: templateId || null, saveToTemplate: edited && saveToTemplate, ...(typed ? { phone: otherPhone.trim() } : {}), ...(att.fileIds.length ? { fileIds: att.fileIds } : {}) },
      });
      if (r.queued) att.markSent();
      onQueued(r);
    } catch (err) {
      if (err instanceof ApiError && err.field === "phone") setPhoneError(err.message);
      else if (!handleCompanyAuthError(err, router)) setError(err instanceof ApiError ? err.message : "Couldn't send. Try again.");
    } finally {
      setSending(false);
    }
  };

  const ready = templates && options;

  return (
    <Modal
      open={open}
      onClose={onClose}
      locked={sending}
      size="xl"
      title={docs.length === 1 ? `Send ${docs[0]!.number} on WhatsApp` : `Send ${docs.length} ${ui.plural.toLowerCase()} on WhatsApp`}
      description={docs.length === 1 ? `To ${docs[0]!.party}` : `Each ${party} gets their own PDF and message.`}
      footer={
        <>
          <Button onClick={onClose} disabled={sending}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void send()} loading={sending} disabled={!ready || !!bodyError || phoneInvalid || !willSend || waBlocked || zohoBlocked || att.uploading || att.failed}>
            Send {willSend} {many(willSend)}
          </Button>
        </>
      }
    >
      {loadError ? (
        <Alert tone="bad">{loadError}</Alert>
      ) : !ready ? (
        <div className="flex items-center justify-center gap-2 py-16 text-muted" role="status">
          <Spinner className="size-5" /> Loading…
        </div>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
          <div className="flex min-w-0 flex-col gap-5">
            {error && <Alert tone="bad">{error}</Alert>}
            {waBlocked && (
              <Alert
                tone="bad"
                action={
                  <Link href="/app/settings/whatsapp" className="shrink-0 text-sm font-medium text-accent hover:underline">
                    Link WhatsApp
                  </Link>
                }
              >
                WhatsApp isn&apos;t linked yet. Scan the QR code in Settings first.
              </Alert>
            )}
            {zohoBlocked && (
              <Alert
                tone="bad"
                action={
                  <Link href="/app/settings/zoho" className="shrink-0 text-sm font-medium text-accent hover:underline">
                    Connect Zoho Books
                  </Link>
                }
              >
                The PDFs come from Zoho Books, which isn&apos;t connected (or needs connecting again).
              </Alert>
            )}
            {waOffline && <Alert tone="warn">WhatsApp is offline right now. The messages wait and go out when it reconnects (or fail after a few tries).</Alert>}
            {(noNumber > 0 || notAgain > 0 || overLimit > 0) && (
              <Alert tone="warn">
                {noNumber > 0 && (
                  <span className="block">
                    {noNumber} of {docs.length} won&apos;t be sent: no usable WhatsApp number. Fix the {party}&apos;s mobile number in Zoho Books, then sync.
                  </span>
                )}
                {notAgain > 0 && (
                  <span className="block">
                    {notAgain} of {docs.length} won&apos;t be sent: already sent or being sent. Use Resend from the Sent view to send again.
                  </span>
                )}
                {overLimit > 0 && (
                  <span className="block">
                    {overLimit} over today&apos;s limit of {options.dailyLimit} messages ({SKIP_LABEL.daily_limit}); send them tomorrow.
                  </span>
                )}
              </Alert>
            )}

            {one && !one.removed && (
              <SendToField
                partyLabel={party}
                savedPhone={one.phone}
                savedOk={one.phoneStatus === "ok"}
                useOther={useOther}
                onUseOther={(v) => {
                  setUseOther(v);
                  setPhoneError(null);
                }}
                value={otherPhone}
                onChange={(v) => {
                  setOtherPhone(v);
                  setPhoneError(null);
                }}
                onBlur={() => setPhoneTouched(true)}
                error={shownPhoneError}
              />
            )}

            <Field label="Message template">
              {({ id }) => (
                <select
                  id={id}
                  value={templateId}
                  onChange={(e) => {
                    const t = templates.find((x) => x.id === e.target.value);
                    setTemplateId(e.target.value);
                    if (t) setBody(t.body);
                    setSaveToTemplate(false);
                  }}
                  className={selectCls}
                >
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                      {t.isDefault ? " (default)" : ""}
                    </option>
                  ))}
                </select>
              )}
            </Field>

            <Field label="Message" required error={bodyError ?? undefined} hint="Changes here apply to this send only, unless you save them to the template.">
              {({ id, describedBy, invalid }) => (
                <MessageEditor kind={type} id={id} describedBy={describedBy} invalid={invalid} value={body} onChange={setBody} rows={7} />
              )}
            </Field>
            {edited && (
              <label className="-mt-3 flex items-center gap-2.5 text-sm text-text-2">
                <input type="checkbox" checked={saveToTemplate} onChange={(e) => setSaveToTemplate(e.target.checked)} className="size-4 accent-[var(--accent)]" />
                Save these changes to “{saved.name}”
                <button type="button" className="ml-auto text-[13px] font-medium text-accent hover:underline" onClick={() => setBody(saved.body)}>
                  Undo changes
                </button>
              </label>
            )}

            <p className="text-[13px] text-muted">The {ui.noun} PDF comes from Zoho Books, as it looks there.</p>

            <AttachFiles att={att} recipients={willSend} noun={ui.noun} />

            {willSend > 0 && (
              <p className="flex items-start gap-2 rounded border border-border bg-bg px-3 py-2.5 text-[13px] text-text-2">
                <Clock className="mt-0.5 size-4 shrink-0 text-muted" strokeWidth={1.8} aria-hidden="true" />
                <span>
                  {willSend === 1
                    ? `Goes out in ${options.undoSeconds} seconds (you can undo until then).`
                    : `Sent one at a time, ${options.minGapSeconds}–${options.maxGapSeconds} seconds apart: ${aboutDuration(
                        options.undoSeconds + (willSend - 1) * gapAvg,
                      )} in all. You can undo for ${options.undoSeconds} seconds.`}{" "}
                  {options.remainingToday - willSend} of {options.dailyLimit} messages left today after this.
                </span>
              </p>
            )}
          </div>

          <div className="lg:sticky lg:top-0 lg:self-start">
            <p className="mb-2 flex items-center justify-between text-[13px] font-medium text-text-2">
              <span>Preview</span>
              {eligible.length > 1 && (
                <span className="flex items-center gap-1">
                  <button
                    type="button"
                    className="rounded p-1 hover:bg-divider disabled:opacity-40"
                    aria-label={`Previous ${ui.noun}`}
                    disabled={preview === 0}
                    onClick={() => setPreview((p) => Math.max(0, p - 1))}
                  >
                    <ChevronLeft className="size-4" strokeWidth={1.8} />
                  </button>
                  <span className="num text-muted" aria-live="polite">
                    {Math.min(preview, eligible.length - 1) + 1} of {eligible.length}
                  </span>
                  <button
                    type="button"
                    className="rounded p-1 hover:bg-divider disabled:opacity-40"
                    aria-label={`Next ${ui.noun}`}
                    disabled={preview >= eligible.length - 1}
                    onClick={() => setPreview((p) => Math.min(eligible.length - 1, p + 1))}
                  >
                    <ChevronRight className="size-4" strokeWidth={1.8} />
                  </button>
                </span>
              )}
            </p>
            {current ? (
              <>
                <WhatsAppPreview
                  sender={status.org.senderName}
                  text={renderTemplate(body, docValues(current, status.org.senderName))}
                  filename={`${ui.filePrefix}-${current.number}.pdf`}
                  extras={att.items.filter((x) => x.state !== "error").map((x) => ({ name: x.name, kind: x.kind }))}
                />
                <p className="mt-2 text-center text-[12px] text-muted">
                  To {current.party} ({typed ? otherPhone.trim() || "type the number" : current.phone})
                </p>
              </>
            ) : (
              <p className="flex items-start gap-2 rounded border border-border bg-bg p-3 text-[13px] text-muted">
                <Info className="mt-0.5 size-4 shrink-0" strokeWidth={1.8} aria-hidden="true" />
                None of the chosen {ui.plural.toLowerCase()} can be sent.
              </p>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
