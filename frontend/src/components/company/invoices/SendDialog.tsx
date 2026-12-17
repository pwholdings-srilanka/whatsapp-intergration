"use client";

import { ChevronLeft, ChevronRight, Clock, Info } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { invoiceValues, MAX_BODY, renderTemplate, unknownPlaceholders } from "@/lib/messageTemplate";
import type { InvoiceRow, MessageTemplate, QueueResult, SendOptions, ZohoTemplateChoice } from "@/lib/types";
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
import { aboutDuration, SKIP_LABEL } from "./InvoiceBits";

/** "default" = the company's default PDF template; "own" = the one already set on each invoice. */
type PdfChoice = "default" | "own" | string;

const selectCls =
  "h-9 w-full rounded border border-border-strong bg-surface px-3 text-sm text-text focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none";

/**
 * The send window: choose a saved message, edit it for this send, choose the Zoho PDF template,
 * check the preview for each invoice, then send. Sends go out one at a time, 10-20 s apart.
 */
export function SendDialog({
  open,
  invoices,
  resend,
  onClose,
  onQueued,
}: {
  open: boolean;
  invoices: InvoiceRow[];
  /** Include invoices already sent (Resend). */
  resend: boolean;
  onClose: () => void;
  onQueued: (r: QueueResult) => void;
}) {
  const router = useRouter();
  const { status } = useCompany();
  const [templates, setTemplates] = useState<MessageTemplate[] | null>(null);
  const [options, setOptions] = useState<SendOptions | null>(null);
  const [pdfTemplates, setPdfTemplates] = useState<ZohoTemplateChoice | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [templateId, setTemplateId] = useState<string>("");
  const [body, setBody] = useState("");
  const [saveToTemplate, setSaveToTemplate] = useState(false);
  // Extra files (PDF or images) sent after the invoice PDF; removed again if the window closes unsent.
  const att = useAttachments(open);
  const [pdf, setPdf] = useState<PdfChoice>("default");
  const [preview, setPreview] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One item only: send to another number, for this send only (never saved).
  const [useOther, setUseOther] = useState(false);
  const [otherPhone, setOtherPhone] = useState("");
  const [phoneTouched, setPhoneTouched] = useState(false);
  const [phoneError, setPhoneError] = useState<string | null>(null);

  // Load what the window needs each time it opens.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    Promise.all([
      api<{ templates: MessageTemplate[] }>("/app/templates"),
      api<SendOptions>("/app/invoices/send/options"),
      api<ZohoTemplateChoice>("/app/settings/zoho/templates").catch(() => null),
    ])
      .then(([t, o, z]) => {
        if (!alive) return;
        const def = t.templates.find((x) => x.isDefault) ?? t.templates[0];
        setTemplates(t.templates);
        setOptions(o);
        setPdfTemplates(z);
        setTemplateId(def?.id ?? "");
        setBody(def?.body ?? "");
        setSaveToTemplate(false);
        setPdf("default");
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
  }, [open, router]);

  // Who will get it, and who will be skipped (the server decides; this is the same rule).
  const one = invoices.length === 1 ? invoices[0]! : null;
  /** Sending one item to a typed number: its saved number doesn't matter then. */
  const typed = !!one && (useOther || one.phoneStatus !== "ok");
  const eligible = useMemo(
    () =>
      invoices.filter(
        (i) =>
          !i.removed &&
          (typed || i.phoneStatus === "ok") &&
          (i.sendStatus === "unsent" || i.sendStatus === "failed" || (resend && ["sent", "delivered", "read"].includes(i.sendStatus))),
      ),
    [invoices, resend, typed],
  );
  const noNumber = typed ? 0 : invoices.filter((i) => !i.removed && i.phoneStatus !== "ok").length;
  const notAgain = invoices.length - eligible.length - noNumber;
  const willSend = options ? Math.min(eligible.length, options.remainingToday) : eligible.length;
  const overLimit = options ? eligible.length - willSend : 0;

  const current = eligible[Math.min(preview, Math.max(0, eligible.length - 1))];
  const saved = templates?.find((t) => t.id === templateId);
  const edited = !!saved && saved.body !== body;
  const bad = unknownPlaceholders(body);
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

  const send = async () => {
    if (phoneInvalid) setPhoneTouched(true);
    if (bodyError || phoneInvalid || !willSend || sending) return;
    setSending(true);
    setError(null);
    try {
      const r = await api<QueueResult>("/app/invoices/send", {
        body: {
          invoiceIds: invoices.map((i) => i.id),
          resend,
          body,
          zohoTemplateId: pdf === "default" ? undefined : pdf === "own" ? null : pdf,
          templateId: templateId || null,
          saveToTemplate: edited && saveToTemplate, ...(typed ? { phone: otherPhone.trim() } : {}),
          ...(att.fileIds.length ? { fileIds: att.fileIds } : {}),
        },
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

  const title = invoices.length === 1 ? `Send ${invoices[0]!.number} on WhatsApp` : `Send ${invoices.length} invoices on WhatsApp`;
  const ready = templates && options;

  return (
    <Modal
      open={open}
      onClose={onClose}
      locked={sending}
      size="xl"
      title={title}
      description={invoices.length === 1 ? `To ${invoices[0]!.customer}` : "Each customer gets their own invoice PDF and message."}
      footer={
        <>
          <Button onClick={onClose} disabled={sending}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void send()} loading={sending} disabled={!ready || !!bodyError || phoneInvalid || !willSend || waBlocked || zohoBlocked || att.uploading || att.failed}>
            {willSend === 1 ? "Send 1 invoice" : `Send ${willSend} invoices`}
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
                The invoice PDFs come from Zoho Books, which isn&apos;t connected (or needs connecting again).
              </Alert>
            )}
            {waOffline && (
              <Alert tone="warn">
                WhatsApp is offline right now. The messages wait and go out when it reconnects (or fail after a few tries).
              </Alert>
            )}
            {(noNumber > 0 || notAgain > 0 || overLimit > 0) && (
              <Alert tone="warn">
                {noNumber > 0 && (
                  <span className="block">
                    {noNumber} of {invoices.length} won&apos;t be sent: no usable WhatsApp number. Fix the customer&apos;s mobile number in
                    Zoho Books, then sync.
                  </span>
                )}
                {notAgain > 0 && (
                  <span className="block">
                    {notAgain} of {invoices.length} won&apos;t be sent: already sent or being sent. Use Resend from the Sent view to send again.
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
                partyLabel={"customer"}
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

            <Field
              label="Message"
              required
              error={bodyError ?? undefined}
              hint="Changes here apply to this send only, unless you save them to the template."
            >
              {({ id, describedBy, invalid }) => (
                <MessageEditor id={id} describedBy={describedBy} invalid={invalid} value={body} onChange={setBody} rows={7} />
              )}
            </Field>
            {edited && (
              <label className="-mt-3 flex items-center gap-2.5 text-sm text-text-2">
                <input
                  type="checkbox"
                  checked={saveToTemplate}
                  onChange={(e) => setSaveToTemplate(e.target.checked)}
                  className="size-4 accent-[var(--accent)]"
                />
                Save these changes to “{saved.name}”
                <button type="button" className="ml-auto text-[13px] font-medium text-accent hover:underline" onClick={() => setBody(saved.body)}>
                  Undo changes
                </button>
              </label>
            )}

            <AttachFiles att={att} recipients={willSend} noun="invoice" />

            <Field
              label="Invoice PDF template (Zoho Books)"
              hint={
                pdf !== "default" && pdf !== "own"
                  ? "The portal sets this template on each invoice in Zoho Books before downloading the PDF."
                  : undefined
              }
            >
              {({ id, describedBy }) => (
                <select id={id} aria-describedby={describedBy} value={pdf} onChange={(e) => setPdf(e.target.value)} className={selectCls}>
                  <option value="default">
                    {options.zohoTemplate ? `Default: ${options.zohoTemplate.name}` : "Default: the template set on each invoice"}
                  </option>
                  {options.zohoTemplate && <option value="own">The template set on each invoice</option>}
                  {pdfTemplates?.templates
                    .filter((t) => t.id !== options.zohoTemplate?.id)
                    .map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                </select>
              )}
            </Field>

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
                    aria-label="Previous invoice"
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
                    aria-label="Next invoice"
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
                  text={renderTemplate(body, invoiceValues(current, status.org.senderName))}
                  filename={`Invoice-${current.number}.pdf`}
                  extras={att.items.filter((x) => x.state !== "error").map((x) => ({ name: x.name, kind: x.kind }))}
                />
                <p className="mt-2 text-center text-[12px] text-muted">
                  To {current.customer} ({typed ? otherPhone.trim() || "type the number" : current.phone})
                </p>
              </>
            ) : (
              <p className="flex items-start gap-2 rounded border border-border bg-bg p-3 text-[13px] text-muted">
                <Info className="mt-0.5 size-4 shrink-0" strokeWidth={1.8} aria-hidden="true" />
                None of the chosen invoices can be sent.
              </p>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
