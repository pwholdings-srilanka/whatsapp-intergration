"use client";

import { CheckCheck, Clock, Download, ExternalLink, FileText, MoreHorizontal, Send, X, XCircle } from "lucide-react";
import { withOrg } from "@/lib/org";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ApiError, api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatDate, formatDateTime, formatMoney } from "@/lib/format";
import { invoiceValues, renderTemplate } from "@/lib/messageTemplate";
import type { EventStatus, InvoiceDetail, InvoiceRow, MessageTemplate } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button, IconButton } from "@/components/ui/Button";
import { Menu } from "@/components/ui/Menu";
import { useToast } from "@/components/ui/Toast";
import { handleCompanyAuthError, useCompany } from "../CompanyContext";
import { WhatsAppPreview } from "../WhatsAppPreview";
import { isOverdue, PhoneCell, SendStatusBadge, todayYmd } from "./InvoiceBits";
import { canSendOne, INVOICES_CHANGED, sendLabel } from "./useSendFlow";

type Tab = "invoice" | "message" | "history";
const TABS: { value: Tab; label: string }[] = [
  { value: "invoice", label: "Invoice" },
  { value: "message", label: "WhatsApp message" },
  { value: "history", label: "History" },
];

const pdfUrl = (id: string, download = false) => withOrg(`/api/app/invoices/${id}/pdf${download ? "?download=1" : ""}`);

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/**
 * The right side of the split view: sticky actions, alerts, then three tabs
 * (document preview, the WhatsApp message, and its delivery history).
 */
export function InvoiceDetailPane({
  id,
  version,
  onClose,
  onSend,
}: {
  id: string;
  /** Bumped by the list when invoices change, so this pane reloads too. */
  version: number;
  onClose: () => void;
  onSend: (inv: InvoiceRow) => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [data, setData] = useState<InvoiceDetail | null>(null);
  const [error, setError] = useState<{ message: string; missing: boolean } | null>(null);
  const [reload, setReload] = useState(0);
  const [tab, setTab] = useState<Tab>("invoice");
  const [seenId, setSeenId] = useState(id);
  const tabsId = useId();
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // A different invoice: start from the Invoice tab, without the old one's data.
  if (seenId !== id) {
    setSeenId(id);
    setData(null);
    setError(null);
    setTab("invoice");
  }

  useEffect(() => {
    let alive = true;
    api<InvoiceDetail>(`/app/invoices/${id}`)
      .then((d) => {
        if (!alive) return;
        setData(d);
        setError(null);
      })
      .catch((err) => {
        if (!alive || handleCompanyAuthError(err, router)) return;
        const missing = err instanceof ApiError && err.status === 404;
        setError({ message: missing ? "This invoice isn't in your list any more." : err instanceof ApiError ? err.message : "Couldn't load the invoice.", missing });
      });
    return () => {
      alive = false;
    };
  }, [id, version, reload, router]);

  useEffect(() => {
    const on = () => setReload((n) => n + 1);
    window.addEventListener(INVOICES_CHANGED, on);
    return () => window.removeEventListener(INVOICES_CHANGED, on);
  }, []);

  const onTabKey = (e: KeyboardEvent, i: number) => {
    const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    const n = (next + TABS.length) % TABS.length;
    setTab(TABS[n]!.value);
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

  if (!data) return <DetailSkeleton />;

  const inv = data.invoice;
  const overdue = isOverdue(inv);
  const label = sendLabel(inv);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Sticky action bar: one primary action, Zoho link, more. */}
      <div className="sticky top-16 z-10 flex flex-wrap items-center gap-2 border-b border-border bg-surface px-4 py-3 md:px-5">
        <div className="mr-auto min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-section font-semibold text-ink">{inv.number}</h2>
            <SendStatusBadge status={inv.sendStatus} />
          </div>
          <p className="truncate text-[13px] text-muted">{inv.customer}</p>
        </div>
        {canSendOne(inv) && (
          <Button variant="primary" size="sm" icon={<Send className="size-4" strokeWidth={1.8} />} onClick={() => onSend(inv)}>
            {label}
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
            { label: "View PDF", icon: <FileText className="size-4 text-muted" strokeWidth={1.8} />, onSelect: () => window.open(pdfUrl(inv.id), "_blank", "noopener") },
            { label: "Download PDF", icon: <Download className="size-4 text-muted" strokeWidth={1.8} />, onSelect: () => window.location.assign(pdfUrl(inv.id, true)) },
            {
              label: "Copy invoice number",
              icon: <CheckCheck className="size-4 text-muted" strokeWidth={1.8} />,
              onSelect: () =>
                void navigator.clipboard.writeText(inv.number).then(
                  () => toast.show("Invoice number copied.", { tone: "success" }),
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
        {inv.removed && <Alert tone="warn">This invoice was voided or deleted in Zoho Books, so it can&apos;t be sent.</Alert>}
        {inv.sendStatus === "failed" && (
          <Alert tone="bad">
            <strong className="font-semibold">Not sent.</strong> {inv.lastError ?? "WhatsApp didn't accept the message."}
          </Alert>
        )}
        {inv.phoneStatus !== "ok" && (
          <Alert tone="warn">
            {inv.phoneStatus === "missing" ? "This customer has no mobile number in Zoho Books." : "The customer's number in Zoho Books isn't a mobile number."} Fix it in
            Zoho Books, then sync{inv.removed ? "" : `, or select ${label} and type a number for this send only`}.
          </Alert>
        )}
        {overdue && !inv.removed && (
          <Alert tone="bad">
            Overdue by {daysBetween(inv.dueDate!, todayYmd())} day{daysBetween(inv.dueDate!, todayYmd()) === 1 ? "" : "s"} (due {formatDate(inv.dueDate)}).
          </Alert>
        )}
      </div>

      <div role="tablist" aria-label="Invoice details" className="mt-3 flex gap-1 border-b border-border px-4 md:px-5">
        {TABS.map((t, i) => (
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
              "-mb-px border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
              tab === t.value ? "border-accent text-accent" : "border-transparent text-text-2 hover:text-ink",
            )}
          >
            {t.label}
            {t.value === "history" && data.events.length > 0 && <span className="num ml-1.5 text-xs text-muted">{data.events.length}</span>}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`${tabsId}-${tab}-panel`} aria-labelledby={`${tabsId}-${tab}`} tabIndex={0} className="flex-1 bg-bg p-4 focus:outline-none md:p-6">
        {tab === "invoice" && <DocumentPreview inv={inv} />}
        {tab === "message" && <MessageTab inv={inv} />}
        {tab === "history" && <History detail={data} />}
      </div>
    </div>
  );
}

function ribbonFor(inv: InvoiceRow): { text: string; cls: string } {
  const z = inv.zohoStatus;
  if (z === "paid" || inv.balance <= 0) return { text: "Paid", cls: "bg-ok" };
  if (isOverdue(inv)) return { text: "Overdue", cls: "bg-bad" };
  if (z === "draft") return { text: "Draft", cls: "bg-draft" };
  if (z === "partially_paid") return { text: "Partly paid", cls: "bg-warn" };
  return { text: "Open", cls: "bg-info" };
}

/** Paper-style summary from the synced fields. Line items are in the PDF. */
function DocumentPreview({ inv }: { inv: InvoiceRow }) {
  const { status } = useCompany();
  const ribbon = ribbonFor(inv);
  const paid = inv.total - inv.balance;
  return (
    <div className="mx-auto max-w-[720px]">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] text-muted">Summary from Zoho Books. The PDF has the full invoice with every item.</p>
        <a
          href={pdfUrl(inv.id)}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex h-8 items-center gap-1.5 rounded border border-border-strong bg-surface px-3 text-[13px] font-medium text-text hover:bg-bg"
        >
          <FileText className="size-4" strokeWidth={1.8} aria-hidden="true" /> View PDF<span className="sr-only"> (opens in a new tab)</span>
        </a>
      </div>
      <article className="relative overflow-hidden rounded-card border border-border bg-surface px-6 py-8 shadow-card sm:px-10" aria-label={`Invoice ${inv.number}, ${ribbon.text}`}>
        <div className="pointer-events-none absolute top-0 left-0 size-32 overflow-hidden" aria-hidden="true">
          <span className={cn("absolute top-[26px] left-[-38px] w-[160px] -rotate-45 py-1 text-center text-[11px] font-semibold tracking-wider text-white uppercase shadow", ribbon.cls)}>
            {ribbon.text}
          </span>
        </div>
        <header className="flex flex-wrap items-start justify-between gap-6">
          <div className="pl-10 sm:pl-6">
            <p className="text-base font-semibold text-ink">{status.org.senderName}</p>
          </div>
          <div className="text-right">
            <p className="text-[26px] font-light tracking-wide text-ink uppercase">Invoice</p>
            <p className="num text-sm text-text-2"># {inv.number}</p>
            <p className="mt-3 text-xs text-muted">Balance due</p>
            <p className="num text-lg font-semibold text-ink">{formatMoney(inv.balance, inv.currency)}</p>
          </div>
        </header>

        <div className="mt-8 grid gap-6 sm:grid-cols-2">
          <div>
            <p className="text-xs text-muted">Bill to</p>
            <p className="mt-0.5 font-medium break-words text-accent">{inv.customer}</p>
            <p className="mt-1 text-[13px]">
              <PhoneCell inv={inv} />
            </p>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm sm:justify-self-end">
            <dt className="text-muted">Invoice date</dt>
            <dd className="num text-right text-text">{formatDate(inv.invoiceDate)}</dd>
            <dt className="text-muted">Due date</dt>
            <dd className={cn("num text-right", isOverdue(inv) ? "font-medium text-bad" : "text-text")}>{formatDate(inv.dueDate)}</dd>
          </dl>
        </div>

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
              <td className="num px-3 py-3 text-right text-text">{formatMoney(inv.total, inv.currency)}</td>
            </tr>
          </tbody>
        </table>

        <dl className="mt-4 ml-auto grid max-w-[300px] grid-cols-[1fr_auto] gap-x-6 gap-y-1.5 text-sm">
          <dt className="text-text-2">Total</dt>
          <dd className="num text-right font-medium text-ink">{formatMoney(inv.total, inv.currency)}</dd>
          {paid > 0 && (
            <>
              <dt className="text-text-2">Paid</dt>
              <dd className="num text-right text-ok">({formatMoney(paid, inv.currency)})</dd>
            </>
          )}
          <dt className="border-t border-divider pt-1.5 font-semibold text-ink">Balance due</dt>
          <dd className="num border-t border-divider pt-1.5 text-right font-semibold text-ink">{formatMoney(inv.balance, inv.currency)}</dd>
        </dl>
      </article>
    </div>
  );
}

/** The message the customer would get with the default template. */
function MessageTab({ inv }: { inv: InvoiceRow }) {
  const { status } = useCompany();
  const [template, setTemplate] = useState<MessageTemplate | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    api<{ templates: MessageTemplate[] }>("/app/templates")
      .then((t) => alive && setTemplate(t.templates.find((x) => x.isDefault) ?? t.templates[0] ?? null))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, []);

  if (failed) return <Alert tone="bad">Couldn&apos;t load your message templates.</Alert>;
  if (template === undefined) return <div className="mx-auto h-72 max-w-[340px] animate-pulse rounded-[22px] bg-divider" aria-label="Loading" />;
  const text = template ? renderTemplate(template.body, invoiceValues(inv, status.org.senderName)) : "";
  return (
    <div className="flex flex-col items-center gap-3">
      <p className="text-center text-[13px] text-muted">
        {template ? (
          <>
            Using your default message, <span className="font-medium text-text-2">{template.name}</span>. You can change it in the send window.
          </>
        ) : (
          <>
            No saved message yet. Add one in <Link className="text-accent underline" href="/app/settings/templates">
              Templates
            </Link>.
          </>
        )}
      </p>
      <WhatsAppPreview sender={status.org.senderName} text={text} filename={`Invoice-${inv.number}.pdf`} />
    </div>
  );
}

const EVENT: Record<EventStatus, { label: string; Icon: typeof Clock; cls: string }> = {
  queued: { label: "Queued to send", Icon: Clock, cls: "bg-draft-bg text-draft" },
  sent: { label: "Sent on WhatsApp", Icon: Send, cls: "bg-info-bg text-info" },
  delivered: { label: "Delivered to the customer's phone", Icon: CheckCheck, cls: "bg-ok-bg text-ok" },
  read: { label: "Read by the customer", Icon: CheckCheck, cls: "bg-ok-bg text-ok" },
  failed: { label: "Failed", Icon: XCircle, cls: "bg-bad-bg text-bad" },
};

function History({ detail }: { detail: InvoiceDetail }) {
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

function DetailSkeleton() {
  return (
    <div className="flex flex-col gap-4 p-5" aria-busy="true" aria-label="Loading invoice">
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
