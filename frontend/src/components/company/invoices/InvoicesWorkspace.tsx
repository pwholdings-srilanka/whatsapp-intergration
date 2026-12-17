"use client";

import { ArrowDown, ArrowUp, ArrowUpDown, CalendarRange, ChevronLeft, RefreshCw, Search, Send, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { ApiError, api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatDate, formatDateTime, formatMoney } from "@/lib/format";
// Everything the list shows comes from the URL, so views can be bookmarked and shared.
import { cachePage, cachedPage } from "@/lib/pageCache";
import { invoiceListApiPath, LIST_PAGE_SIZE, readInvoiceQuery as readQuery, writeInvoiceQuery as writeQuery, type InvoiceQuery as Query } from "@/lib/listQuery";
import type { InvoiceFilter, InvoiceList, InvoiceRow, InvoiceSort, InvoiceView } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button, IconButton } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { FilterChips } from "@/components/ui/FilterChips";
import { handleCompanyAuthError, useCompany } from "../CompanyContext";
import { InvoiceDetailPane } from "./InvoiceDetailPane";
import { isOverdue, PhoneCell, SendStatusBadge } from "./InvoiceBits";
import { canSend, INVOICES_CHANGED, isSent, sendLabel, useSendFlow } from "./useSendFlow";

const VIEWS: { value: InvoiceView; label: string }[] = [
  { value: "all", label: "All" },
  { value: "unsent", label: "Unsent" },
  { value: "sending", label: "Sending" },
  { value: "sent", label: "Sent" },
  { value: "delivered", label: "Delivered" },
  { value: "read", label: "Read" },
  { value: "failed", label: "Failed" },
];
const FILTERS: { value: InvoiceFilter; label: string }[] = [
  { value: "overdue", label: "Overdue" },
  { value: "dueWeek", label: "Due this week" },
  { value: "noNumber", label: "No WhatsApp number" },
];
const PAGE_SIZE = LIST_PAGE_SIZE;
const POLL_MS = 15_000;

const typingIn = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
};

/**
 * Invoices synced from Zoho Books. List view with views, filters and sorting; selecting an invoice
 * opens the split view (/app/invoices/[id]): the list narrows to the left and the invoice opens on the right.
 */
export function InvoicesWorkspace() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { status, refreshStatus } = useCompany();
  const query = useMemo(() => readQuery(new URLSearchParams(params.toString())), [params]);
  const qs = writeQuery(query);
  const selectedId = /^\/app\/invoices\/([^/]+)$/.exec(pathname)?.[1] ?? null;
  const split = !!selectedId;

  const [text, setText] = useState(query.q);
  // Coming back to a list shows what it showed last time at once, while fresh data loads.
  const cid = status.company.id;
  const [data, setData] = useState<InvoiceList | null>(() => cachedPage<InvoiceList>(cid, invoiceListApiPath(query)));
  const [loading, setLoading] = useState(() => !cachedPage(cid, invoiceListApiPath(query)));
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [showDates, setShowDates] = useState(!!(query.dueFrom || query.dueTo));
  const since = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const bump = useCallback(() => setReload((n) => n + 1), []);
  const flow = useSendFlow();

  const go = useCallback(
    (next: Partial<Query>, opts: { keepPage?: boolean } = {}) => {
      const q = { ...query, ...next, page: opts.keepPage ? (next.page ?? query.page) : (next.page ?? 1) };
      const base = selectedId ? `/app/invoices/${selectedId}` : "/app/invoices";
      router.replace(`${base}${writeQuery(q)}`, { scroll: false });
    },
    [query, router, selectedId],
  );

  // The search box follows the URL (top-bar search, back button)…
  const [seenQ, setSeenQ] = useState(query.q);
  if (seenQ !== query.q) {
    setSeenQ(query.q);
    setText(query.q);
  }
  // …and typing updates the URL after a pause.
  useEffect(() => {
    if (text.trim() === query.q) return;
    const t = setTimeout(() => go({ q: text.trim() }), 300);
    return () => clearTimeout(t);
  }, [text, query.q, go]);

  // A different list: show the skeleton and clear the selection.
  const listKey = `${query.view}|${query.q}|${[...query.filters].join()}|${query.dueFrom}|${query.dueTo}|${query.sort}|${query.dir}|${query.page}`;
  const [seenKey, setSeenKey] = useState(listKey);
  if (seenKey !== listKey) {
    setSeenKey(listKey);
    const cached = cachedPage<InvoiceList>(cid, invoiceListApiPath(query));
    if (cached) setData(cached);
    setLoading(!cached);
    setChecked(new Set());
  }

  // Load the page
  useEffect(() => {
    let alive = true;
    const path = invoiceListApiPath(query);
    api<InvoiceList>(path)
      .then((d) => {
        if (!alive) return;
        cachePage(cid, path, d);
        setData(d);
        setError(null);
        since.current = d.serverTime;
      })
      .catch((err) => {
        if (alive && !handleCompanyAuthError(err, router)) setError(err instanceof ApiError ? err.message : "Couldn't load the invoices.");
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
    // listKey covers every field of query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listKey, reload, router, cid]);

  // A finished sync changes the list.
  const lastSynced = status.sync.lastSyncedAt;
  const [seenSync, setSeenSync] = useState(lastSynced);
  if (seenSync !== lastSynced) {
    setSeenSync(lastSynced);
    setReload((n) => n + 1);
  }

  // Sends and undos from anywhere (top bar, detail pane).
  useEffect(() => {
    window.addEventListener(INVOICES_CHANGED, bump);
    return () => window.removeEventListener(INVOICES_CHANGED, bump);
  }, [bump]);

  // Live updates: every 15 s while the tab is visible, ask what changed; reload if anything did.
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState !== "visible" || !since.current) return;
      api<{ invoices: InvoiceRow[]; serverTime: string }>(`/app/invoices/changes?since=${encodeURIComponent(since.current)}`)
        .then((c) => {
          since.current = c.serverTime;
          if (c.invoices.length) {
            setReload((n) => n + 1);
            refreshStatus();
          }
        })
        .catch(() => {});
    };
    const t = setInterval(tick, POLL_MS);
    const onVisible = () => document.visibilityState === "visible" && tick();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshStatus]);

  const items = useMemo(() => data?.invoices ?? [], [data]);
  const selected = items.filter((i) => checked.has(i.id));
  const selectedSendable = selected.filter(canSend);

  const open = useCallback((id: string) => router.push(`/app/invoices/${id}${qs}`, { scroll: false }), [router, qs]);
  const close = useCallback(() => router.push(`/app/invoices${qs}`, { scroll: false }), [router, qs]);

  // Split view keys: ↑/↓ move between invoices, Esc closes.
  useEffect(() => {
    if (!split) return;
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]") || typingIn(e.target) || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      if ((e.target as HTMLElement).closest?.("[role=tablist],[role=menu]")) return;
      const at = items.findIndex((i) => i.id === selectedId);
      const next = items[at + (e.key === "ArrowDown" ? 1 : -1)];
      if (!next) return;
      e.preventDefault();
      router.replace(`/app/invoices/${next.id}${qs}`, { scroll: false });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [split, items, selectedId, close, router, qs]);

  // Keep the selected row in sight in the narrow list.
  useEffect(() => {
    if (!selectedId) return;
    listRef.current?.querySelector(`[data-id="${CSS.escape(selectedId)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selectedId, items]);

  const counts = data?.counts;
  const chips = VIEWS.map((v) => ({ ...v, count: counts?.[v.value] }));
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const activeSort = data?.sort ?? query.sort ?? "due";
  const activeDir = data?.dir ?? query.dir ?? "asc";
  const filtering = query.q || query.filters.size > 0 || query.dueFrom || query.dueTo;

  const toggle = (id: string) =>
    setChecked((c) => {
      const s = new Set(c);
      if (s.has(id)) s.delete(id);
      else s.add(id);
      return s;
    });
  const allChecked = items.length > 0 && items.every((i) => checked.has(i.id));

  const toggleFilter = (f: InvoiceFilter) => {
    const s = new Set(query.filters);
    if (s.has(f)) s.delete(f);
    else s.add(f);
    go({ filters: s });
  };

  const sortBy = (col: InvoiceSort) => {
    const dir = activeSort === col ? (activeDir === "asc" ? "desc" : "asc") : col === "sent" || col === "balance" ? "desc" : "asc";
    go({ sort: col, dir });
  };

  const rowAction = (i: InvoiceRow) => {
    if (!canSend(i)) return null;
    const label = sendLabel(i);
    return (
      <Button size="sm" variant={label === "Send" ? "secondary" : "ghost"} onClick={() => flow.open([i])}>
        {label}
      </Button>
    );
  };

  const statusNote = (i: InvoiceRow) => {
    if (i.sendStatus === "queued" && i.sendAt) return `Planned ${formatDateTime(i.sendAt)}`;
    if (isSent(i) && i.sentAt) return `Sent ${formatDateTime(i.sentAt)}`;
    return null;
  };

  /** Clicking anywhere on a row opens it, except on its own controls. */
  const rowClick = (e: MouseEvent, id: string) => {
    if ((e.target as HTMLElement).closest("a,button,input,label")) return;
    open(id);
  };

  const sortHeader = (col: InvoiceSort, label: string, cls = "") => {
    const on = activeSort === col;
    const Icon = on ? (activeDir === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown;
    return (
      <th scope="col" className={cls} aria-sort={on ? (activeDir === "asc" ? "ascending" : "descending") : "none"}>
        <button
          type="button"
          onClick={() => sortBy(col)}
          className={cn("inline-flex items-center gap-1 rounded uppercase hover:text-ink", on && "text-ink", cls.includes("text-right") && "flex-row-reverse")}
        >
          {label}
          <Icon className={cn("size-3.5", !on && "opacity-50")} strokeWidth={2} aria-hidden="true" />
        </button>
      </th>
    );
  };

  const empty = (
    <EmptyState
      title={filtering ? "No invoices match" : query.view === "unsent" ? "No invoices waiting to be sent" : "Nothing here yet"}
      description={
        filtering
          ? "Try another search, or clear the filters."
          : status.zoho.connected
            ? "Select Sync now at the top to bring in your latest Zoho Books invoices."
            : "Connect Zoho Books in Settings, then sync your invoices."
      }
      action={
        filtering ? (
          <Button onClick={() => go({ q: "", filters: new Set(), dueFrom: "", dueTo: "" })}>Clear filters</Button>
        ) : !status.zoho.connected ? (
          <Link href="/app/settings/zoho" className="inline-flex h-9 items-center rounded bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover">
            Connect Zoho Books
          </Link>
        ) : undefined
      }
    />
  );

  const skeletonRows = (cols: number) =>
    Array.from({ length: 6 }, (_, r) => (
      <tr key={r} className="border-b border-divider" aria-hidden="true">
        {Array.from({ length: cols }, (_, c) => (
          <td key={c} className="px-4 py-3.5">
            <span className="block h-3.5 animate-pulse rounded bg-divider" style={{ width: c === 0 ? 16 : `${45 + ((r + c) % 4) * 12}%` }} />
          </td>
        ))}
      </tr>
    ));

  const pager = total > PAGE_SIZE && (
    <div className="flex items-center justify-between border-t border-divider px-4 py-2.5 text-[13px] text-muted">
      <span className="num">
        {(query.page - 1) * PAGE_SIZE + 1}–{Math.min(query.page * PAGE_SIZE, total)} of {total}
      </span>
      <span className="flex gap-2">
        <Button size="sm" disabled={query.page <= 1} onClick={() => go({ page: query.page - 1 }, { keepPage: true })}>
          Previous
        </Button>
        <Button size="sm" disabled={query.page >= pages} onClick={() => go({ page: query.page + 1 }, { keepPage: true })}>
          Next
        </Button>
      </span>
    </div>
  );

  const viewSelect = (
    <label className="flex items-center gap-2">
      <span className="sr-only">Invoice view</span>
      <select
        value={query.view}
        onChange={(e) => go({ view: e.target.value as InvoiceView })}
        className="h-9 rounded border border-border-strong bg-surface px-2 text-sm font-semibold text-ink focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none"
      >
        {VIEWS.map((v) => (
          <option key={v.value} value={v.value}>
            {v.label} invoices{counts ? ` (${counts[v.value]})` : ""}
          </option>
        ))}
      </select>
    </label>
  );

  const searchBox = (cls: string) => (
    <label className={cn("relative", cls)}>
      <span className="sr-only">Search invoices</span>
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" strokeWidth={1.8} aria-hidden="true" />
      <input
        type="search"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Invoice number or customer"
        className="h-9 w-full rounded border border-border-strong bg-surface pr-3 pl-9 text-sm focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none"
      />
    </label>
  );

  // ── split view: narrow list + invoice ──
  if (split) {
    return (
      <div className="flex min-h-0 flex-1">
        <aside className="hidden w-[370px] shrink-0 flex-col border-r border-border bg-surface lg:flex" aria-label="Invoice list">
          <div className="flex flex-col gap-2 border-b border-border p-3">
            <div className="flex items-center justify-between gap-2">
              {viewSelect}
              <IconButton label="Refresh" onClick={bump}>
                <RefreshCw className="size-4" strokeWidth={1.8} />
              </IconButton>
            </div>
            {searchBox("w-full")}
          </div>
          <div ref={listRef} className="sticky top-16 max-h-[calc(100vh-4rem-110px)] flex-1 overflow-y-auto">
            {error && !data ? (
              <div className="p-3">
                <Alert tone="bad" action={<Button size="sm" onClick={bump}>Retry</Button>}>
                  {error}
                </Alert>
              </div>
            ) : loading && !data ? (
              <ul aria-hidden="true">
                {Array.from({ length: 8 }, (_, r) => (
                  <li key={r} className="space-y-2 border-b border-divider px-4 py-3">
                    <span className="block h-3.5 w-2/3 animate-pulse rounded bg-divider" />
                    <span className="block h-3 w-1/3 animate-pulse rounded bg-divider" />
                  </li>
                ))}
              </ul>
            ) : items.length === 0 ? (
              <p className="p-6 text-center text-sm text-muted">No invoices in this view.</p>
            ) : (
              <ul>
                {items.map((i) => {
                  const on = i.id === selectedId;
                  return (
                    <li key={i.id} data-id={i.id}>
                      <Link
                        href={`/app/invoices/${i.id}${qs}`}
                        replace
                        scroll={false}
                        aria-current={on ? "true" : undefined}
                        className={cn(
                          "flex gap-3 border-b border-l-[3px] border-b-divider px-4 py-3 transition-colors",
                          on ? "border-l-accent bg-accent-soft" : "border-l-transparent hover:bg-bg",
                        )}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-semibold text-ink">{i.customer}</span>
                          <span className="num block truncate text-xs text-muted">
                            {i.number} · due {formatDate(i.dueDate)}
                            {isOverdue(i) && <span className="font-medium text-bad"> · Overdue</span>}
                          </span>
                        </span>
                        <span className="flex shrink-0 flex-col items-end gap-1">
                          <span className="num text-sm text-text">{formatMoney(i.balance, i.currency)}</span>
                          <SendStatusBadge status={i.sendStatus} />
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
            {pager}
          </div>
        </aside>
        <section className="flex min-w-0 flex-1 flex-col bg-surface" aria-label="Invoice">
          <div className="border-b border-border px-4 py-2 lg:hidden">
            <Button size="sm" variant="ghost" icon={<ChevronLeft className="size-4" strokeWidth={1.8} />} onClick={close}>
              All invoices
            </Button>
          </div>
          <InvoiceDetailPane id={selectedId} version={reload} onClose={close} onSend={(inv) => flow.open([inv])} />
          <p className="sr-only" aria-live="polite">
            Use the up and down arrow keys to move between invoices, and Escape to close.
          </p>
        </section>
        {flow.element}
      </div>
    );
  }

  // ── full list ──
  return (
    <div className="mx-auto flex w-full max-w-[1400px] flex-col gap-4 px-4 py-6 md:px-7">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-page font-semibold text-ink">Invoices</h1>
          <p className="mt-0.5 text-sm text-muted">From Zoho Books. Choose invoices and send them to your customers on WhatsApp.</p>
        </div>
        <IconButton label="Refresh" onClick={bump}>
          <RefreshCw className="size-4" strokeWidth={1.8} />
        </IconButton>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <FilterChips label="Invoice views" chips={chips} value={query.view} onChange={(v) => go({ view: v })} />
        {searchBox("w-full sm:w-72")}
      </div>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filters">
        <span className="text-[13px] text-muted">Filter:</span>
        {FILTERS.map((f) => {
          const on = query.filters.has(f.value);
          return (
            <button
              key={f.value}
              type="button"
              aria-pressed={on}
              onClick={() => toggleFilter(f.value)}
              className={cn(
                "inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors",
                on ? "border-accent bg-accent text-white" : "border-dashed border-border-strong bg-surface text-text-2 hover:bg-bg",
              )}
            >
              {f.label}
              {on && <X className="size-3" strokeWidth={2} aria-hidden="true" />}
            </button>
          );
        })}
        <button
          type="button"
          aria-expanded={showDates}
          onClick={() => setShowDates((s) => !s)}
          className={cn(
            "inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors",
            query.dueFrom || query.dueTo ? "border-accent bg-accent-soft text-accent" : "border-dashed border-border-strong bg-surface text-text-2 hover:bg-bg",
          )}
        >
          <CalendarRange className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
          Due date
          {(query.dueFrom || query.dueTo) && `: ${query.dueFrom ? formatDate(query.dueFrom) : "…"} – ${query.dueTo ? formatDate(query.dueTo) : "…"}`}
        </button>
        {showDates && (
          <span className="flex flex-wrap items-center gap-2 text-[13px] text-text-2">
            <label className="flex items-center gap-1.5">
              From
              <input
                type="date"
                value={query.dueFrom}
                max={query.dueTo || undefined}
                onChange={(e) => go({ dueFrom: e.target.value })}
                className="h-8 rounded border border-border-strong bg-surface px-2 text-[13px] focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none"
              />
            </label>
            <label className="flex items-center gap-1.5">
              to
              <input
                type="date"
                value={query.dueTo}
                min={query.dueFrom || undefined}
                onChange={(e) => go({ dueTo: e.target.value })}
                className="h-8 rounded border border-border-strong bg-surface px-2 text-[13px] focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none"
              />
            </label>
          </span>
        )}
        {filtering && (
          <Button size="sm" variant="ghost" onClick={() => go({ q: "", filters: new Set(), dueFrom: "", dueTo: "" })}>
            Clear all
          </Button>
        )}
      </div>

      {error && (
        <Alert tone="bad" action={<Button size="sm" onClick={bump}>Retry</Button>}>
          {error}
        </Alert>
      )}

      {selected.length > 0 && (
        <div className="sticky top-16 z-20 flex flex-wrap items-center gap-3 rounded-card border border-accent/30 bg-accent-soft px-4 py-2.5" role="region" aria-label="Selected invoices">
          <span className="text-sm font-medium text-ink">{selected.length} selected</span>
          {selectedSendable.length < selected.length && (
            <span className="text-[13px] text-text-2">{selected.length - selectedSendable.length} can&apos;t be sent</span>
          )}
          <div className="ml-auto flex items-center gap-2">
            <Button size="sm" variant="ghost" icon={<X className="size-4" strokeWidth={1.8} />} onClick={() => setChecked(new Set())}>
              Clear
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!selectedSendable.length}
              icon={<Send className="size-4" strokeWidth={1.8} />}
              onClick={() => flow.open(selected)}
            >
              Send on WhatsApp ({selectedSendable.length})
            </Button>
          </div>
        </div>
      )}

      <section className="overflow-hidden rounded-card border border-border bg-surface shadow-card" aria-label="Invoice list">
        {error && !data ? null : !loading && items.length === 0 ? (
          <div className="p-4">{empty}</div>
        ) : (
          <>
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-sm">
                <caption className="sr-only">
                  Invoices, {VIEWS.find((v) => v.value === query.view)?.label}. Select an invoice to open it.
                </caption>
                <thead>
                  <tr className="border-b border-divider bg-bg/60 text-left text-xs font-semibold tracking-wide text-muted uppercase [&>th]:px-4 [&>th]:py-2.5">
                    <th scope="col" className="w-10">
                      <input
                        type="checkbox"
                        aria-label="Select all invoices on this page"
                        checked={allChecked}
                        onChange={() => setChecked(allChecked ? new Set() : new Set(items.map((i) => i.id)))}
                        className="size-4 accent-[var(--accent)]"
                      />
                    </th>
                    {sortHeader("number", "Invoice")}
                    {sortHeader("customer", "Customer")}
                    <th scope="col">WhatsApp</th>
                    {sortHeader("due", "Due date")}
                    {sortHeader("balance", "Balance", "text-right")}
                    {sortHeader(query.view === "unsent" ? "status" : "sent", query.view === "unsent" ? "Status" : "Status / sent")}
                    <th scope="col">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {loading
                    ? skeletonRows(8)
                    : items.map((i) => {
                        const overdue = isOverdue(i);
                        const note = statusNote(i);
                        return (
                          <tr
                            key={i.id}
                            onClick={(e) => rowClick(e, i.id)}
                            className={cn("cursor-pointer border-b border-divider last:border-0 hover:bg-bg", checked.has(i.id) && "bg-accent-soft/40")}
                          >
                            <td className="px-4 py-3">
                              <input
                                type="checkbox"
                                aria-label={`Select ${i.number}`}
                                checked={checked.has(i.id)}
                                onChange={() => toggle(i.id)}
                                className="size-4 accent-[var(--accent)]"
                              />
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap">
                              <Link href={`/app/invoices/${i.id}${qs}`} scroll={false} className="font-medium text-accent hover:underline">
                                {i.number}
                              </Link>
                              <span className="num block text-xs text-muted">{formatDate(i.invoiceDate)}</span>
                            </td>
                            <td className="max-w-[240px] px-4 py-3">
                              <span className="block truncate text-text" title={i.customer}>
                                {i.customer}
                              </span>
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap">
                              <PhoneCell inv={i} />
                            </td>
                            <td className={cn("num px-4 py-3 whitespace-nowrap", overdue ? "text-bad" : "text-text-2")}>
                              {formatDate(i.dueDate)}
                              {overdue && <span className="block text-xs font-medium">Overdue</span>}
                            </td>
                            <td className="num px-4 py-3 text-right whitespace-nowrap text-text">{formatMoney(i.balance, i.currency)}</td>
                            <td className="max-w-[260px] px-4 py-3">
                              <SendStatusBadge status={i.sendStatus} />
                              {i.lastError && (i.sendStatus === "failed" || i.sendStatus === "queued") ? (
                                <span className={cn("mt-1 block text-xs", i.sendStatus === "failed" ? "text-bad" : "text-warn")} title={i.lastError}>
                                  {i.lastError}
                                </span>
                              ) : (
                                note && <span className="num mt-1 block text-xs text-muted">{note}</span>
                              )}
                            </td>
                            <td className="px-4 py-3 text-right">{rowAction(i)}</td>
                          </tr>
                        );
                      })}
                </tbody>
              </table>
            </div>

            {/* Cards below md */}
            <div className="flex items-center gap-2 border-b border-divider px-4 py-2 md:hidden">
              <label className="flex items-center gap-2 text-[13px] text-text-2">
                Sort by
                <select
                  value={`${activeSort}:${activeDir}`}
                  onChange={(e) => {
                    const [s, d] = e.target.value.split(":") as [InvoiceSort, "asc" | "desc"];
                    go({ sort: s, dir: d });
                  }}
                  className="h-8 rounded border border-border-strong bg-surface px-2 text-[13px]"
                >
                  <option value="due:asc">Due date, soonest</option>
                  <option value="due:desc">Due date, latest</option>
                  <option value="balance:desc">Balance, highest</option>
                  <option value="customer:asc">Customer, A–Z</option>
                  <option value="number:asc">Invoice number</option>
                  <option value="sent:desc">Recently sent</option>
                </select>
              </label>
            </div>
            <ul className="divide-y divide-divider md:hidden">
              {loading
                ? Array.from({ length: 5 }, (_, r) => (
                    <li key={r} className="space-y-2 p-4" aria-hidden="true">
                      <span className="block h-4 w-2/3 animate-pulse rounded bg-divider" />
                      <span className="block h-3 w-1/2 animate-pulse rounded bg-divider" />
                    </li>
                  ))
                : items.map((i) => (
                    <li key={i.id} className="flex items-start gap-3 p-4">
                      <input
                        type="checkbox"
                        aria-label={`Select ${i.number}`}
                        checked={checked.has(i.id)}
                        onChange={() => toggle(i.id)}
                        className="mt-1 size-4 accent-[var(--accent)]"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-start justify-between gap-2">
                          <Link href={`/app/invoices/${i.id}${qs}`} className="truncate font-medium text-ink hover:underline">
                            {i.customer}
                          </Link>
                          <span className="num shrink-0 text-sm text-text">{formatMoney(i.balance, i.currency)}</span>
                        </div>
                        <p className="num mt-0.5 text-xs text-muted">
                          {i.number} · due {formatDate(i.dueDate)}
                          {isOverdue(i) && <span className="font-medium text-bad"> · Overdue</span>}
                        </p>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <SendStatusBadge status={i.sendStatus} />
                          <PhoneCell inv={i} />
                          <span className="ml-auto">{rowAction(i)}</span>
                        </div>
                        {i.lastError && i.sendStatus === "failed" && <p className="mt-1 text-xs text-bad">{i.lastError}</p>}
                      </div>
                    </li>
                  ))}
            </ul>

            {pager}
          </>
        )}
      </section>

      {flow.element}
    </div>
  );
}
