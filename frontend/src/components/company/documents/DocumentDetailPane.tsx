"use client";

import { CheckCheck, Clock, Download, ExternalLink, FileText, MoreHorizontal, Send, X, XCircle } from "lucide-react";
import { withOrg } from "@/lib/org";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ApiError, api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { DOC_UI, docRibbon } from "@/lib/docTypes";
import { formatDate, formatDateTime, formatMoney } from "@/lib/format";
import { renderTemplate } from "@/lib/messageTemplate";
import type { DocType, DocumentDetail, DocumentRow, EventStatus, MessageTemplate } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button, IconButton } from "@/components/ui/Button";
import { Menu } from "@/components/ui/Menu";
import { useToast } from "@/components/ui/Toast";
import { handleCompanyAuthError, useCompany } from "../CompanyContext";
import { WhatsAppPreview } from "../WhatsAppPreview";
import { PhoneCell, SendStatusBadge, todayYmd } from "../invoices/InvoiceBits";
import { docValues } from "./DocumentSendDialog";
import { canSendOneDoc, docSendLabel, DOCUMENTS_CHANGED } from "./useDocSendFlow";

type Tab = "document" | "message" | "history";

const pdfUrl = (id: string, download = false) => withOrg(`/api/app/documents/${id}/pdf${download ? "?download=1" : ""}`);
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** The right side of the split view for a quotation, order or payment. */
export function DocumentDetailPane({
  type,
  id,
  version,
  onClose,
  onSend,
}: {
  type: DocType;
  id: string;
  version: number;
  onClose: () => void;
  onSend: (d: DocumentRow) => void;
}) {
  const ui = DOC_UI[type];
  const router = useRouter();
  const toast = useToast();
  const [data, setData] = useState<DocumentDetail | null>(null);
  const [error, setError] = useState<{ message: string; missing: boolean } | null>(null);
  const [reload, setReload] = useState(0);
  const [tab, setTab] = useState<Tab>("document");
  const [seenId, setSeenId] = useState(id);
  const tabsId = useId();
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const tabs: { value: Tab; label: string }[] = [
    { value: "document", label: ui.label },
    { value: "message", label: "WhatsApp message" },
    { value: "history", label: "History" },
  ];

  if (seenId !== id) {
    setSeenId(id);
    setData(null);
    setError(null);
    setTab("document");
  }

  useEffect(() => {
    let alive = true;
    api<DocumentDetail>(`/app/documents/${id}`)
      .then((d) => {
        if (!alive) return;
        setData(d);
        setError(null);
      })
      .catch((err) => {
        if (!alive || handleCompanyAuthError(err, router)) return;
        const missing = err instanceof ApiError && err.status === 404;
        setError({
          message: missing ? `This ${ui.noun} isn't in your list any more.` : err instanceof ApiError ? err.message : `Couldn't load the ${ui.noun}.`,
          missing,
        });
      });
    return () => {
      alive = false;
    };
  }, [id, version, reload, router, ui.noun]);

  useEffect(() => {
    const on = () => setReload((n) => n + 1);
    window.addEventListener(DOCUMENTS_CHANGED, on);
    return () => window.removeEventListener(DOCUMENTS_CHANGED, on);
  }, []);

  const onTabKey = (e: KeyboardEvent, i: number) => {
    const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    const n = (next + tabs.length) % tabs.length;
    setTab(tabs[n]!.value);
    tabRefs.current[n]?.focus();
  };

  if (error) {
    return (
      <div className="p-5">
        <Alert
          tone={error.missing ? "warn" : "bad"}
          action={
            error.missing ? (
              <Button size="sm" onClick={onClose}>
                Back to list
              </Button>
            ) : (
              <Button size="sm" onClick={() => setReload((n) => n + 1)}>
                Retry
              </Button>
            )
          }
        >
          {error.message}
        </Alert>
      </div>
    );
  }

  if (!data) return <DetailSkeleton noun={ui.noun} />;

  const doc = data.document;
  const today = todayYmd();
  const expired = type === "estimate" && !!doc.dueDate && doc.dueDate < today && !["accepted", "invoiced", "declined"].includes(doc.zohoStatus ?? "");
  const expiresSoon = type === "estimate" && !expired && !!doc.dueDate && daysBetween(today, doc.dueDate) <= 7 && !["accepted", "invoiced", "declined"].includes(doc.zohoStatus ?? "");
  const party = ui.partyLabel.toLowerCase();

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="sticky top-16 z-10 flex flex-wrap items-center gap-2 border-b border-border bg-surface px-4 py-3 md:px-5">
        <div className="mr-auto min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-section font-semibold text-ink">{doc.number}</h2>
            <SendStatusBadge status={doc.sendStatus} />
          </div>
          <p className="truncate text-[13px] text-muted">{doc.party}</p>
        </div>
        {canSendOneDoc(doc) && (
          <Button variant="primary" size="sm" icon={<Send className="size-4" strokeWidth={1.8} />} onClick={() => onSend(doc)}>
            {docSendLabel(doc)}
          </Button>
        )}
        {data.zohoUrl && (
          <a
            href={data.zohoUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-8 items-center gap-1.5 rounded border border-border-strong bg-surface px-3 text-[13px] font-medium text-text hover:bg-bg"
          >
            <ExternalLink className="size-4" strokeWidth={1.8} aria-hidden="true" />
            <span className="hidden sm:inline">Open in Zoho Books</span>
            <span className="sm:hidden">Zoho</span>
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        )}
        <Menu
          trigger={(p) => (
            <IconButton {...p} label="More actions">
              <MoreHorizontal className="size-4" strokeWidth={1.8} />
            </IconButton>
          )}
          items={[
            { label: "View PDF", icon: <FileText className="size-4 text-muted" strokeWidth={1.8} />, onSelect: () => window.open(pdfUrl(doc.id), "_blank", "noopener") },
            { label: "Download PDF", icon: <Download className="size-4 text-muted" strokeWidth={1.8} />, onSelect: () => window.location.assign(pdfUrl(doc.id, true)) },
            {
              label: `Copy ${ui.noun} number`,
              icon: <CheckCheck className="size-4 text-muted" strokeWidth={1.8} />,
              onSelect: () =>
                void navigator.clipboard.writeText(doc.number).then(
                  () => toast.show("Number copied.", { tone: "success" }),
                  () => toast.show("Couldn't copy.", { tone: "error" }),
                ),
            },
          ]}
        />
        <IconButton label="Close (Esc)" onClick={onClose}>
          <X className="size-4" strokeWidth={1.8} />
        </IconButton>
      </div>

      <div className="flex flex-col gap-3 px-4 pt-4 md:px-5">
        {doc.removed && <Alert tone="warn">This {ui.noun} was voided or deleted in Zoho Books, so it can&apos;t be sent.</Alert>}
        {doc.sendStatus === "failed" && (
          <Alert tone="bad">
            <strong className="font-semibold">Not sent.</strong> {doc.lastError ?? "WhatsApp didn't accept the message."}
          </Alert>
        )}
        {doc.phoneStatus !== "ok" && (
          <Alert tone="warn">
            {doc.phoneStatus === "missing" ? `This ${party} has no mobile number in Zoho Books.` : `The ${party}'s number in Zoho Books isn't a mobile number.`} Fix it
            in Zoho Books, then sync{doc.removed ? "" : ", or select " + docSendLabel(doc) + " and type a number for this send only"}.
          </Alert>
        )}
        {expired && !doc.removed && <Alert tone="bad">This quotation expired on {formatDate(doc.dueDate)}.</Alert>}
        {expiresSoon && !doc.removed && (
          <Alert tone="warn">
            Valid until {formatDate(doc.dueDate)}
            {daysBetween(today, doc.dueDate!) === 0 ? " (today)" : ` (${daysBetween(today, doc.dueDate!)} day${daysBetween(today, doc.dueDate!) === 1 ? "" : "s"} left)`}.
          </Alert>
        )}
      </div>

      <div role="tablist" aria-label={`${ui.label} details`} className="mt-3 flex gap-1 overflow-x-auto border-b border-border px-4 md:px-5">
        {tabs.map((t, i) => (
          <button
            key={t.value}
            ref={(el) => {
              tabRefs.current[i] = el;
            }}
            id={`${tabsId}-${t.value}`}
            role="tab"
            type="button"
            aria-selected={tab === t.value}
            aria-controls={`${tabsId}-${t.value}-panel`}
            tabIndex={tab === t.value ? 0 : -1}
            onClick={() => setTab(t.value)}
            onKeyDown={(e) => onTabKey(e, i)}
            className={cn(
              "-mb-px border-b-2 px-3 py-2.5 text-sm font-medium whitespace-nowrap transition-colors",
              tab === t.value ? "border-accent text-accent" : "border-transparent text-text-2 hover:text-ink",
            )}
          >
            {t.label}
            {t.value === "history" && data.events.length > 0 && <span className="num ml-1.5 text-xs text-muted">{data.events.length}</span>}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`${tabsId}-${tab}-panel`} aria-labelledby={`${tabsId}-${tab}`} tabIndex={0} className="flex-1 bg-bg p-4 focus:outline-none md:p-6">
        {tab === "document" && <Paper type={type} doc={doc} />}
        {tab === "message" && <MessageTab type={type} doc={doc} />}
        {tab === "history" && <History detail={data} party={party} />}
      </div>
    </div>
  );
}

/** Paper-style summary from the synced fields. Items are in Zoho's PDF. */
function Paper({ type, doc }: { type: DocType; doc: DocumentRow }) {
  const ui = DOC_UI[type];
  const { status } = useCompany();
  const ribbon = docRibbon(type, doc.zohoStatus, doc.dueDate, todayYmd());
  return (
    <div className="mx-auto max-w-[720px]">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] text-muted">Summary from Zoho Books. The PDF has the full {ui.noun}.</p>
        <a
          href={pdfUrl(doc.id)}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex h-8 items-center gap-1.5 rounded border border-border-strong bg-surface px-3 text-[13px] font-medium text-text hover:bg-bg"
        >
          <FileText className="size-4" strokeWidth={1.8} aria-hidden="true" /> View PDF<span className="sr-only"> (opens in a new tab)</span>
        </a>
      </div>
      <article
        className="relative overflow-hidden rounded-card border border-border bg-surface px-6 py-8 shadow-card sm:px-10"
        aria-label={`${ui.label} ${doc.number}, ${ribbon.text}`}
      >
        <div className="pointer-events-none absolute top-0 left-0 size-32 overflow-hidden" aria-hidden="true">
          <span
            className={cn(
              "absolute top-[26px] left-[-38px] w-[160px] -rotate-45 py-1 text-center text-[11px] font-semibold tracking-wider text-white uppercase shadow",
              ribbon.cls,
            )}
          >
            {ribbon.text}
          </span>
        </div>
        <header className="flex flex-wrap items-start justify-between gap-6">
          <div className="pl-10 sm:pl-6">
            <p className="text-base font-semibold text-ink">{status.org.senderName}</p>
          </div>
          <div className="text-right">
            <p className="text-[26px] font-light tracking-wide text-ink uppercase">{ui.title}</p>
            <p className="num text-sm text-text-2"># {doc.number}</p>
            <p className="mt-3 text-xs text-muted">{ui.amountLabel}</p>
            <p className="num text-lg font-semibold text-ink">{formatMoney(doc.total, doc.currency)}</p>
          </div>
        </header>

        <div className="mt-8 grid gap-6 sm:grid-cols-2">
          <div>
            <p className="text-xs text-muted">{ui.partyHeading}</p>
            <p className="mt-0.5 font-medium break-words text-accent">{doc.party}</p>
            <p className="mt-1 text-[13px]">
              <PhoneCell inv={doc} />
            </p>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm sm:justify-self-end">
            <dt className="text-muted">{ui.dateLabel}</dt>
            <dd className="num text-right text-text">{formatDate(doc.date)}</dd>
            {ui.dueLabel && (
              <>
                <dt className="text-muted">{ui.dueLabel}</dt>
                <dd className="num text-right text-text">{formatDate(doc.dueDate)}</dd>
              </>
            )}
            {doc.paymentMode && (
              <>
                <dt className="text-muted">Payment mode</dt>
                <dd className="text-right text-text">{doc.paymentMode}</dd>
              </>
            )}
            {doc.reference && (
              <>
                <dt className="text-muted">Reference</dt>
                <dd className="max-w-[200px] truncate text-right text-text" title={doc.reference}>
                  {doc.reference}
                </dd>
              </>
            )}
          </dl>
        </div>

        {ui.applied ? (
          <Applied id={doc.id} heading={ui.applied.heading} numberLabel={ui.applied.numberLabel} currency={doc.currency} />
        ) : (
          <table className="mt-8 w-full text-sm">
            <thead>
              <tr className="bg-pane-dark text-left text-xs font-semibold text-white [&>th]:px-3 [&>th]:py-2">
                <th scope="col">Description</th>
                <th scope="col" className="text-right">
                  Amount
                </th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-divider">
                <td className="px-3 py-3 text-text-2">Items as listed in the PDF</td>
                <td className="num px-3 py-3 text-right text-text">{formatMoney(doc.total, doc.currency)}</td>
              </tr>
            </tbody>
          </table>
        )}

        <dl className="mt-4 ml-auto grid max-w-[300px] grid-cols-[1fr_auto] gap-x-6 gap-y-1.5 text-sm">
          <dt className="border-t border-divider pt-1.5 font-semibold text-ink">{ui.amountLabel}</dt>
          <dd className="num border-t border-divider pt-1.5 text-right font-semibold text-ink">{formatMoney(doc.total, doc.currency)}</dd>
        </dl>
      </article>
    </div>
  );
}

interface AppliedTo {
  number: string;
  date: string | null;
  amount: number;
}

/** Payments: the invoices or bills this payment paid, read from Zoho when opened. */
function Applied({ id, heading, numberLabel, currency }: { id: string; heading: string; numberLabel: string; currency: string }) {
  const [items, setItems] = useState<AppliedTo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [seen, setSeen] = useState(`${id}|${retry}`);
  if (seen !== `${id}|${retry}`) {
    setSeen(`${id}|${retry}`);
    setItems(null);
    setError(null);
  }
  useEffect(() => {
    let alive = true;
    api<{ items: AppliedTo[] }>(`/app/documents/${id}/applied`)
      .then((r) => alive && setItems(r.items))
      .catch((err) => alive && setError(err instanceof ApiError ? err.message : "Couldn't load this from Zoho Books."));
    return () => {
      alive = false;
    };
  }, [id, retry]);

  return (
    <section className="mt-8" aria-label={heading}>
      <h3 className="mb-2 text-sm font-semibold text-ink">{heading}</h3>
      {error ? (
        <Alert tone="warn" action={<Button size="sm" onClick={() => setRetry((n) => n + 1)}>Retry</Button>}>
          {error}
        </Alert>
      ) : (
        <table className="w-full text-sm" aria-busy={!items}>
          <thead>
            <tr className="bg-pane-dark text-left text-xs font-semibold text-white [&>th]:px-3 [&>th]:py-2">
              <th scope="col">{numberLabel}</th>
              <th scope="col">Date</th>
              <th scope="col" className="text-right">
                Amount applied
              </th>
            </tr>
          </thead>
          <tbody>
            {!items ? (
              Array.from({ length: 2 }, (_, r) => (
                <tr key={r} className="border-b border-divider" aria-hidden="true">
                  {[40, 30, 25].map((w, c) => (
                    <td key={c} className="px-3 py-3">
                      <span className="block h-3.5 animate-pulse rounded bg-divider" style={{ width: `${w + r * 10}%` }} />
                    </td>
                  ))}
                </tr>
              ))
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={3} className="px-3 py-4 text-center text-[13px] text-muted">
                  Not applied to anything yet (an advance or unused amount).
                </td>
              </tr>
            ) : (
              items.map((a, i) => (
                <tr key={`${a.number}-${i}`} className="border-b border-divider">
                  <td className="num px-3 py-2.5 text-text">{a.number}</td>
                  <td className="num px-3 py-2.5 text-text-2">{formatDate(a.date)}</td>
                  <td className="num px-3 py-2.5 text-right text-text">{formatMoney(a.amount, currency)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** The message the contact would get with this type's default template. */
function MessageTab({ type, doc }: { type: DocType; doc: DocumentRow }) {
  const ui = DOC_UI[type];
  const { status } = useCompany();
  const [template, setTemplate] = useState<MessageTemplate | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    api<{ templates: MessageTemplate[] }>(`/app/templates?docType=${type}`)
      .then((t) => alive && setTemplate(t.templates.find((x) => x.isDefault) ?? t.templates[0] ?? null))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [type]);

  if (failed) return <Alert tone="bad">Couldn&apos;t load your message templates.</Alert>;
  if (template === undefined) return <div className="mx-auto h-72 max-w-[340px] animate-pulse rounded-[22px] bg-divider" aria-label="Loading" />;
  const text = template ? renderTemplate(template.body, docValues(doc, status.org.senderName)) : "";
  return (
    <div className="flex flex-col items-center gap-3">
      <p className="text-center text-[13px] text-muted">
        {template ? (
          <>
            Using your default {ui.noun} message, <span className="font-medium text-text-2">{template.name}</span>. You can change it in the send window.
          </>
        ) : (
          <>
            No saved message yet. Add one in{" "}
            <Link className="text-accent underline" href={`/app/settings/templates?type=${type}`}>
              Templates
            </Link>
            .
          </>
        )}
      </p>
      <WhatsAppPreview sender={status.org.senderName} text={text} filename={`${ui.filePrefix}-${doc.number}.pdf`} />
    </div>
  );
}

function History({ detail, party }: { detail: DocumentDetail; party: string }) {
  const EVENT: Record<EventStatus, { label: string; Icon: typeof Clock; cls: string }> = {
    queued: { label: "Queued to send", Icon: Clock, cls: "bg-draft-bg text-draft" },
    sent: { label: "Sent on WhatsApp", Icon: Send, cls: "bg-info-bg text-info" },
    delivered: { label: `Delivered to the ${party}'s phone`, Icon: CheckCheck, cls: "bg-ok-bg text-ok" },
    read: { label: `Read by the ${party}`, Icon: CheckCheck, cls: "bg-ok-bg text-ok" },
    failed: { label: "Failed", Icon: XCircle, cls: "bg-bad-bg text-bad" },
  };
  if (!detail.events.length) {
    return <p className="py-10 text-center text-sm text-muted">Not sent on WhatsApp yet. Each send, delivery and read shows up here.</p>;
  }
  return (
    <ol className="mx-auto max-w-[640px]">
      {detail.events.map((e, i) => {
        const { label, Icon, cls } = EVENT[e.status];
        return (
          <li key={`${e.status}-${e.at}-${i}`} className="relative flex gap-3 pb-5 last:pb-0">
            {i < detail.events.length - 1 && <span className="absolute top-8 bottom-0 left-[15px] w-px bg-border-strong" aria-hidden="true" />}
            <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-full", cls)}>
              <Icon className="size-4" strokeWidth={1.8} aria-hidden="true" />
            </span>
            <div className="min-w-0 pt-1">
              <p className="text-sm font-medium text-ink">{label}</p>
              {e.error && <p className="text-[13px] text-bad">{e.error}</p>}
              <p className="num text-xs text-muted">
                <time dateTime={e.at}>{formatDateTime(e.at)}</time>
              </p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function DetailSkeleton({ noun }: { noun: string }) {
  return (
    <div className="flex flex-col gap-4 p-5" aria-busy="true" aria-label={`Loading ${noun}`}>
      <div className="flex items-center justify-between">
        <div className="space-y-2">
          <span className="block h-4 w-32 animate-pulse rounded bg-divider" />
          <span className="block h-3 w-48 animate-pulse rounded bg-divider" />
        </div>
        <span className="block h-8 w-24 animate-pulse rounded bg-divider" />
      </div>
      <span className="block h-9 w-72 animate-pulse rounded bg-divider" />
      <span className="block h-[420px] w-full animate-pulse rounded-card bg-divider" />
    </div>
  );
}
