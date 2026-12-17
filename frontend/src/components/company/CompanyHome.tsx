"use client";

import {
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  Clock,
  FileText,
  Minus,
  MessageCircle,
  RefreshCw,
  Send,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { cachePage, cachedPage } from "@/lib/pageCache";
import { cn } from "@/lib/cn";
import { formatDate, formatMoney, formatRelative } from "@/lib/format";
import { DOC_ORDER, DOC_UI, docHref } from "@/lib/docTypes";
import type { Dashboard, EventStatus } from "@/lib/types";
import { useNow } from "@/lib/useNow";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { PatternBackground } from "@/components/ui/PatternBackground";
import { handleCompanyAuthError, useCompany } from "./CompanyContext";
import { MessagesChart } from "./home/MessagesChart";
import { isOverdue, PhoneCell } from "./invoices/InvoiceBits";
import { INVOICES_CHANGED, useSendFlow } from "./invoices/useSendFlow";

/** Company home: setup steps until everything is connected, then the dashboard. */
export function CompanyHome() {
  const router = useRouter();
  const { status } = useCompany();
  // Coming back to Home shows the last dashboard at once, while fresh data loads.
  const cid = status.company.id;
  const [data, setData] = useState<Dashboard | null>(() => cachedPage<Dashboard>(cid, "dashboard"));
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const bump = useCallback(() => setReload((n) => n + 1), []);
  const flow = useSendFlow();

  useEffect(() => {
    let alive = true;
    api<Dashboard>("/app/dashboard")
      .then((d) => {
        if (!alive) return;
        cachePage(cid, "dashboard", d);
        setData(d);
        setError(null);
      })
      .catch((err) => {
        if (alive && !handleCompanyAuthError(err, router)) setError(err instanceof ApiError ? err.message : "Couldn't load your dashboard.");
      });
    return () => {
      alive = false;
    };
  }, [reload, router, cid]);

  // Reload after a sync, a send/undo, or a change in WhatsApp/Zoho state.
  const stamp = `${status.sync.lastSyncedAt}|${status.whatsapp.state}|${status.zoho.connected}|${status.counts.unsent}|${status.counts.sent}|${status.counts.failed}`;
  const [seen, setSeen] = useState(stamp);
  if (seen !== stamp) {
    setSeen(stamp);
    setReload((n) => n + 1);
  }
  useEffect(() => {
    window.addEventListener(INVOICES_CHANGED, bump);
    return () => window.removeEventListener(INVOICES_CHANGED, bump);
  }, [bump]);

  if (error && !data) {
    return (
      <Page>
        <Alert tone="bad" action={<Button size="sm" onClick={bump}>Retry</Button>}>
          {error}
        </Alert>
      </Page>
    );
  }
  if (!data) return <HomeSkeleton />;

  return (
    <Page>
      {data.setup.done ? <Live d={data} onSend={flow.open} /> : <Setup d={data} />}
      {flow.element}
    </Page>
  );
}

function Page({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-5 p-4 md:p-6">{children}</div>;
}

// ── setup ────────────────────────────────────────────────────────────────────

function Setup({ d }: { d: Dashboard }) {
  const { status } = useCompany();
  const steps = [
    {
      title: "Connect Zoho Books",
      text: d.setup.zohoConnected
        ? "Your organization is connected."
        : status.zoho.configured
          ? "Sign in to Zoho Books and approve access to your invoices."
          : "Waiting for your administrator to add the Zoho details.",
      done: d.setup.zohoConnected,
      href: status.zoho.configured ? "/app/settings/zoho" : null,
      icon: BookOpen,
    },
    {
      title: "Connect WhatsApp",
      text: d.setup.whatsappLinked
        ? status.whatsapp.state === "connected"
          ? `Sending from ${status.whatsapp.phone ?? "your number"}.`
          : "Linked. It reconnects on its own when your phone is online."
        : "Scan a QR code with WhatsApp on your phone.",
      done: d.setup.whatsappLinked,
      href: "/app/settings/whatsapp",
      icon: MessageCircle,
    },
    {
      title: "Run your first sync",
      text: d.setup.synced
        ? "Your invoices are here."
        : d.setup.zohoConnected
          ? "Select Sync now at the top to bring in your Zoho Books invoices."
          : "Available once Zoho Books is connected.",
      done: d.setup.synced,
      href: d.setup.zohoConnected ? "/app/settings/sync" : null,
      icon: RefreshCw,
    },
  ];
  const left = steps.filter((s) => !s.done).length;

  return (
    <>
      <Banner title={`Welcome, ${status.company.name}`}>
        {left} step{left === 1 ? "" : "s"} left before you can send invoices on WhatsApp.
      </Banner>
      <section aria-labelledby="setup-title" className="rounded-card border border-border bg-surface shadow-card">
        <div className="flex items-center justify-between border-b border-divider px-5 py-3.5">
          <h2 id="setup-title" className="text-section font-semibold text-ink">
            Finish setting up
          </h2>
          <span className="num text-[13px] text-muted">
            {3 - left} of 3 done
          </span>
        </div>
        <ol className="divide-y divide-divider">
          {steps.map((s, i) => {
            const body = (
              <>
                <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-full", s.done ? "bg-ok-bg text-ok" : "bg-accent-soft text-accent")}>
                  <s.icon className="size-[18px]" strokeWidth={1.8} aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-ink">
                    {i + 1}. {s.title}
                  </span>
                  <span className="block text-[13px] text-muted">{s.text}</span>
                </span>
                {s.done ? (
                  <span className="inline-flex items-center gap-1 text-[13px] font-medium text-ok">
                    <CheckCircle2 className="size-4" strokeWidth={1.8} aria-hidden="true" /> Done
                  </span>
                ) : s.href ? (
                  <span className="inline-flex items-center gap-1 text-[13px] font-medium text-accent">
                    Set up <ChevronRight className="size-4" strokeWidth={1.8} aria-hidden="true" />
                  </span>
                ) : (
                  <span className="text-[13px] text-muted">Not yet</span>
                )}
              </>
            );
            return (
              <li key={s.title}>
                {s.href && !s.done ? (
                  <Link href={s.href} className="flex items-center gap-4 px-5 py-4 transition-colors hover:bg-bg">
                    {body}
                  </Link>
                ) : (
                  <div className="flex items-center gap-4 px-5 py-4">{body}</div>
                )}
              </li>
            );
          })}
        </ol>
      </section>
    </>
  );
}

function Banner({ title, children, actions }: { title: string; children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <section className="relative overflow-hidden rounded-card border border-border bg-[#fafafe] px-6 py-6 shadow-card">
      <PatternBackground opacity={0.12} />
      <div className="relative flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-[24px] font-semibold text-ink">{title}</h1>
          <p className="mt-1 text-sm text-text-2">{children}</p>
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
    </section>
  );
}

// ── live dashboard ───────────────────────────────────────────────────────────

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Arrow + words, never colour alone. `goodWhenUp` decides the colour of the words. */
function Trend({ current, previous, goodWhenUp, unit, percent }: { current: number; previous: number; goodWhenUp: boolean; unit?: string; percent?: boolean }) {
  const diff = current - previous;
  if (Math.abs(diff) < (percent ? 0.005 : 0.5)) {
    return (
      <p className="flex items-center gap-1 text-xs text-muted">
        <Minus className="size-3.5" strokeWidth={2} aria-hidden="true" /> Same as the 7 days before
      </p>
    );
  }
  const up = diff > 0;
  const good = up === goodWhenUp;
  const Icon = up ? ArrowUpRight : ArrowDownRight;
  const amount = percent ? `${Math.round(Math.abs(diff) * 100)} points` : `${Math.abs(diff)}${unit ? ` ${unit}` : ""}`;
  return (
    <p className={cn("flex items-center gap-1 text-xs font-medium", good ? "text-ok" : "text-bad")}>
      <Icon className="size-3.5" strokeWidth={2} aria-hidden="true" />
      {amount} {percent ? (up ? "higher" : "lower") : up ? "more" : "fewer"} than the 7 days before
    </p>
  );
}

function Kpi({ label, value, icon: Icon, tone, children, href }: { label: string; value: string; icon: LucideIcon; tone: string; children?: React.ReactNode; href?: string }) {
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] text-muted">{label}</p>
        <span className={cn("flex size-8 items-center justify-center rounded-lg", tone)}>
          <Icon className="size-4" strokeWidth={1.8} aria-hidden="true" />
        </span>
      </div>
      <p className="num mt-1 text-kpi leading-tight font-semibold text-ink">{value}</p>
      <div className="mt-1 min-h-4">{children}</div>
    </>
  );
  const cls = "block rounded-card border border-border bg-surface p-4 shadow-card sm:p-5";
  return href ? (
    <Link href={href} className={cn(cls, "transition-colors hover:border-accent/40")}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}

const ACTIVITY: Record<EventStatus, { verb: string; Icon: LucideIcon; cls: string }> = {
  queued: { verb: "queued for", Icon: Clock, cls: "bg-draft-bg text-draft" },
  sent: { verb: "sent to", Icon: Send, cls: "bg-info-bg text-info" },
  delivered: { verb: "delivered to", Icon: CheckCheck, cls: "bg-ok-bg text-ok" },
  read: { verb: "read by", Icon: CheckCheck, cls: "bg-ok-bg text-ok" },
  failed: { verb: "failed for", Icon: XCircle, cls: "bg-bad-bg text-bad" },
};

const pct = (r: number | null) => (r === null ? "—" : `${Math.round(r * 100)}%`);

function Live({ d, onSend }: { d: Dashboard; onSend: ReturnType<typeof useSendFlow>["open"] }) {
  const { status } = useCompany();
  const now = useNow(60_000);
  const summary =
    d.unsent === 0
      ? "Every invoice has been sent. Nice work."
      : [
          `${plural(d.unsent, "invoice")} waiting to be sent`,
          d.unsentOverdue ? `${d.unsentOverdue} overdue` : null,
          d.unsentDueWeek ? `${d.unsentDueWeek} due this week` : null,
        ]
          .filter(Boolean)
          .join(", ") + ".";

  return (
    <>
      <Banner
        title={`Welcome back, ${status.company.name}`}
        actions={
          <>
            <Link href="/app/invoices?view=unsent" className="inline-flex h-9 items-center gap-2 rounded bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover">
              <FileText className="size-4" strokeWidth={1.8} aria-hidden="true" /> Review unsent
            </Link>
            {status.counts.failed > 0 && (
              <Link href="/app/invoices?view=failed" className="inline-flex h-9 items-center rounded border border-border-strong bg-surface px-4 text-sm font-medium text-text hover:bg-bg">
                See {plural(status.counts.failed, "failed send")}
              </Link>
            )}
          </>
        }
      >
        {summary}
      </Banner>

      <section aria-label="Key figures" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Kpi label="Unsent invoices" value={String(d.unsent)} icon={FileText} tone="bg-accent-soft text-accent" href="/app/invoices?view=unsent">
          <p className="text-xs text-muted">{d.noNumber ? `${d.noNumber} without a WhatsApp number` : "All have a WhatsApp number"}</p>
        </Kpi>
        <Kpi label="Sent, last 7 days" value={String(d.sent.current)} icon={Send} tone="bg-info-bg text-info" href="/app/invoices?view=sent">
          <Trend current={d.sent.current} previous={d.sent.previous} goodWhenUp />
        </Kpi>
        <Kpi label="Delivered or read" value={pct(d.deliveredRate.current)} icon={CheckCheck} tone="bg-ok-bg text-ok">
          {d.deliveredRate.current !== null && d.deliveredRate.previous !== null ? (
            <Trend current={d.deliveredRate.current} previous={d.deliveredRate.previous} goodWhenUp percent />
          ) : (
            <p className="text-xs text-muted">{d.deliveredRate.current === null ? "Nothing sent in the last 7 days" : "Of messages sent in the last 7 days"}</p>
          )}
        </Kpi>
        <Kpi label="Failed, last 7 days" value={String(d.failed.current)} icon={XCircle} tone="bg-bad-bg text-bad" href="/app/invoices?view=failed">
          <Trend current={d.failed.current} previous={d.failed.previous} goodWhenUp={false} />
        </Kpi>
      </section>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section aria-labelledby="chart-title" className="rounded-card border border-border bg-surface p-5 shadow-card">
          <h2 id="chart-title" className="mb-3 text-section font-semibold text-ink">
            Messages, last 7 days
          </h2>
          <MessagesChart days={d.days} />
        </section>

        <section aria-labelledby="waiting-title" className="flex flex-col rounded-card border border-border bg-surface shadow-card">
          <div className="flex items-center justify-between border-b border-divider px-5 py-3.5">
            <h2 id="waiting-title" className="text-section font-semibold text-ink">
              Waiting to send
            </h2>
            <Link href="/app/invoices?view=unsent" className="inline-flex items-center gap-1 text-[13px] font-medium text-accent hover:underline">
              View all <ArrowRight className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
            </Link>
          </div>
          {d.waiting.length === 0 ? (
            <p className="flex-1 px-5 py-10 text-center text-sm text-muted">Nothing is waiting. New invoices appear here after a sync.</p>
          ) : (
            <ul className="divide-y divide-divider">
              {d.waiting.map((i) => (
                <li key={i.id} className="flex items-center gap-3 px-5 py-3">
                  <div className="min-w-0 flex-1">
                    <Link href={`/app/invoices/${i.id}`} className="block truncate text-sm font-medium text-ink hover:text-accent hover:underline">
                      {i.customer}
                    </Link>
                    <p className="num truncate text-xs text-muted">
                      {i.number} · {formatMoney(i.balance, i.currency)} · due {formatDate(i.dueDate)}
                      {isOverdue(i) && <span className="font-medium text-bad"> · Overdue</span>}
                    </p>
                  </div>
                  <span className="hidden sm:block">
                    <PhoneCell inv={i} />
                  </span>
                  <Button size="sm" onClick={() => onSend([i], false)} aria-label={`Send ${i.number} to ${i.customer}`}>
                    Send
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {d.documents.length > 0 && <OtherDocuments docs={d.documents} />}

      <section aria-labelledby="activity-title" className="rounded-card border border-border bg-surface shadow-card">
        <h2 id="activity-title" className="border-b border-divider px-5 py-3.5 text-section font-semibold text-ink">
          Recent activity
        </h2>
        {d.activity.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-muted">No messages yet. Sends, deliveries and reads show up here.</p>
        ) : (
          <ul className="divide-y divide-divider">
            {d.activity.map((a, n) => {
              const { verb, Icon, cls } = ACTIVITY[a.status];
              return (
                <li key={`${a.at}-${n}`} className="flex items-start gap-3 px-5 py-3">
                  <span className={cn("mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full", cls)}>
                    <Icon className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1 text-sm">
                    <p className="text-text">
                      {a.documentId && a.docType && a.number ? (
                        <Link href={docHref(a.docType, a.documentId)} className="font-medium text-accent hover:underline">
                          {DOC_UI[a.docType].label} {a.number}
                        </Link>
                      ) : a.invoiceId && a.number ? (
                        <Link href={`/app/invoices/${a.invoiceId}`} className="font-medium text-accent hover:underline">
                          {a.number}
                        </Link>
                      ) : (
                        <span className="font-medium">{a.docType ? `A ${DOC_UI[a.docType].noun}` : "An invoice"}</span>
                      )}{" "}
                      {verb} {a.customer ?? (a.docType && DOC_UI[a.docType].partyLabel === "Vendor" ? "a vendor" : "a customer")}
                    </p>
                    {a.error && <p className="text-[13px] text-bad">{a.error}</p>}
                  </div>
                  <time dateTime={a.at} className="num shrink-0 text-xs text-muted" title={new Date(a.at).toLocaleString()}>
                    {formatRelative(a.at, now)}
                  </time>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}

/** The document types turned on in Settings → Sync, with what is waiting in each. */
function OtherDocuments({ docs }: { docs: Dashboard["documents"] }) {
  const byType = new Map(docs.map((x) => [x.type, x]));
  const types = DOC_ORDER.filter((t) => byType.has(t));
  return (
    <section aria-labelledby="docs-title" className="rounded-card border border-border bg-surface shadow-card">
      <h2 id="docs-title" className="border-b border-divider px-5 py-3.5 text-section font-semibold text-ink">
        Other documents
      </h2>
      <ul className="grid divide-y divide-divider sm:grid-cols-2 sm:divide-y-0 xl:grid-flow-col xl:auto-cols-fr xl:grid-cols-none">
        {types.map((t) => {
          const s = byType.get(t)!;
          const ui = DOC_UI[t];
          return (
            <li key={t} className="sm:border-b sm:border-divider xl:border-r xl:border-b-0 xl:last:border-r-0">
              <Link href={`${docHref(t)}?view=unsent`} className="flex h-full flex-col gap-1 px-5 py-4 transition-colors hover:bg-bg">
                <span className="text-[13px] font-medium text-text-2">{ui.plural}</span>
                <span className="num text-[22px] leading-tight font-semibold text-ink">
                  {s.unsent}
                  <span className="ml-1.5 text-[13px] font-normal text-muted">unsent</span>
                </span>
                <span className="flex flex-wrap gap-x-3 text-xs text-muted">
                  {s.failed > 0 && <span className="font-medium text-bad">{s.failed} failed</span>}
                  {s.noNumber > 0 && <span className="text-warn">{s.noNumber} without a number</span>}
                  {s.failed === 0 && s.noNumber === 0 && <span>All set</span>}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function HomeSkeleton() {
  return (
    <Page>
      <div className="h-[104px] animate-pulse rounded-card bg-divider" aria-label="Loading your dashboard" role="status" />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4" aria-hidden="true">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="h-[118px] animate-pulse rounded-card bg-divider" />
        ))}
      </div>
      <div className="grid gap-5 lg:grid-cols-[3fr_2fr]" aria-hidden="true">
        <div className="h-[300px] animate-pulse rounded-card bg-divider" />
        <div className="h-[300px] animate-pulse rounded-card bg-divider" />
      </div>
    </Page>
  );
}
