"use client";

import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Building2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  CircleSlash,
  Download,
  MoreHorizontal,
  RefreshCw,
  Workflow,
} from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useDeferredValue, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ApiError, api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatDate, formatDateTime, formatRelative } from "@/lib/format";
import type { CompanyList, CompanySummary, ListFilter, SortKey } from "@/lib/types";
import { useNow } from "@/lib/useNow";
import { Alert } from "@/components/ui/Alert";
import { Button, IconButton } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { FilterChips } from "@/components/ui/FilterChips";
import { KpiCard } from "@/components/ui/KpiCard";
import { Menu } from "@/components/ui/Menu";
import { useToast } from "@/components/ui/Toast";
import { useAdmin } from "./AdminContext";
import { handleAuthError } from "./AdminShell";
import { CompanyStatusBadge, SetupPills } from "./CompanyBits";
import { CompanyDetailPane } from "./CompanyDetailPane";

const PAGE_SIZE = 25;
const FILTER_LABELS: Record<ListFilter, string> = {
  all: "All companies",
  active: "Active",
  disabled: "Disabled",
  needs_setup: "Needs setup",
};

export function CompaniesWorkspace() {
  const params = useParams<{ id?: string }>();
  // useParams() can be undefined while Next validates instant navigation.
  const selectedId = params?.id ?? null;
  const router = useRouter();
  const toast = useToast();
  const { search, dataVersion, bumpData, openNewCompany } = useAdmin();
  const q = useDeferredValue(search.trim());

  const [filter, setFilter] = useState<ListFilter>("all");
  const [sort, setSort] = useState<SortKey>("created_at");
  const [dir, setDir] = useState<"asc" | "desc">("desc");
  // Page resets to 1 whenever the query changes (derived, not synced in an effect).
  const queryKey = `${q}|${filter}|${sort}|${dir}`;
  const [pageState, setPageState] = useState({ key: queryKey, page: 1 });
  const page = pageState.key === queryKey ? pageState.page : 1;
  const setPage = (p: number) => setPageState({ key: queryKey, page: p });

  // Last response, tagged with the request it answers; loading = no answer for the current request yet.
  const [res, setRes] = useState<{ key: string; data: CompanyList | null; error: string | null }>({
    key: "",
    data: null,
    error: null,
  });
  const [checkedAll, setChecked] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState<"active" | "disabled" | null>(null);
  const [bulkSaving, setBulkSaving] = useState(false);
  const [reload, setReload] = useState(0);

  const reqKey = `${queryKey}|${page}|${dataVersion}|${reload}`;
  const loading = res.key !== reqKey;
  const data = res.data;
  const error = res.key === reqKey ? res.error : null;

  useEffect(() => {
    const ctrl = new AbortController();
    const qs = new URLSearchParams({ filter, sort, dir, page: String(page), pageSize: String(PAGE_SIZE) });
    if (q) qs.set("q", q);
    api<CompanyList>(`/admin/companies?${qs}`, { signal: ctrl.signal })
      .then((d) => setRes({ key: reqKey, data: d, error: null }))
      .catch((err) => {
        if ((err as Error).name === "AbortError") return;
        if (handleAuthError(err, router)) return;
        setRes((r) => ({ key: reqKey, data: r.data, error: err instanceof ApiError ? err.message : "Couldn't load companies." }));
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reqKey encodes every input
  }, [reqKey, router]);

  // Only rows visible on this page count as selected.
  const visibleIds = new Set((data?.items ?? []).map((c) => c.id));
  const checked = new Set([...checkedAll].filter((id) => visibleIds.has(id)));

  const open = useCallback((id: string) => router.push(`/admin/companies/${id}`), [router]);
  const close = useCallback(() => router.push("/admin/companies"), [router]);

  const onSort = (key: SortKey) => {
    if (sort === key) setDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSort(key);
      setDir(key === "name" || key === "status" ? "asc" : "desc");
    }
  };

  const items = data?.items ?? [];
  const selectedItems = items.filter((c) => checked.has(c.id));

  const runBulk = async () => {
    if (!bulk) return;
    setBulkSaving(true);
    try {
      const { changed } = await api<{ changed: string[] }>("/admin/companies/status", {
        body: { ids: selectedItems.map((c) => c.id), status: bulk },
      });
      toast.show(`${changed.length} ${changed.length === 1 ? "company" : "companies"} ${bulk === "active" ? "enabled" : "disabled"}.`);
      setChecked(new Set());
      bumpData();
    } catch (err) {
      if (!handleAuthError(err, router)) toast.show(err instanceof ApiError ? err.message : "Couldn't update companies.", { tone: "error" });
    } finally {
      setBulkSaving(false);
      setBulk(null);
    }
  };

  const exportCsv = async () => {
    try {
      const rows: CompanySummary[] = [];
      for (let p = 1; ; p++) {
        const qs = new URLSearchParams({ filter, sort, dir, page: String(p), pageSize: "100" });
        if (q) qs.set("q", q);
        const d = await api<CompanyList>(`/admin/companies?${qs}`);
        rows.push(...d.items);
        if (rows.length >= d.total || d.items.length === 0) break;
      }
      const esc = (v: string | null) => `"${(v ?? "").replace(/"/g, '""')}"`;
      const csv = [
        "Company,Contact name,Contact phone,Status,Zoho organizations,Zoho connected,WhatsApp connected,Last login,Created",
        ...rows.map((c) =>
          [
            esc(c.name),
            esc(c.contactName),
            esc(c.contactPhone),
            c.status,
            String(c.orgCount),
            `${c.orgsConnected} of ${c.orgCount}`,
            c.waConnectedAt ? "yes" : "no",
            c.lastLoginAt ?? "",
            c.createdAt,
          ].join(","),
        ),
      ].join("\r\n");
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const a = Object.assign(document.createElement("a"), { href: url, download: "companies.csv" });
      a.click();
      URL.revokeObjectURL(url);
      toast.show(`Exported ${rows.length} companies.`);
    } catch {
      toast.show("Export failed. Please try again.", { tone: "error" });
    }
  };

  const counts = data?.counts;
  const isEmptyDb = !loading && counts?.total === 0;

  // ── Split view: compact list on the left, record on the right ──
  if (selectedId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <CompactList
          items={items}
          loading={loading}
          selectedId={selectedId}
          onOpen={open}
          filter={filter}
          onFilter={setFilter}
          page={page}
          total={data?.total ?? 0}
          onPage={setPage}
        />
        <CompanyDetailPane key={selectedId} id={selectedId} onClose={close} />
      </div>
    );
  }

  // ── Full list ──
  return (
    <div className="mx-auto flex w-full max-w-[1400px] flex-col gap-5 p-4 md:p-6">
      <div className="flex flex-wrap items-center gap-3">
        <Menu
          align="left"
          trigger={(p) => (
            <button type="button" {...p} className="flex items-center gap-1.5 rounded-md text-page font-semibold text-ink hover:text-accent">
              <h1>{FILTER_LABELS[filter]}</h1>
              <ChevronDown className="size-5" strokeWidth={1.8} aria-hidden="true" />
              <span className="sr-only">Change view</span>
            </button>
          )}
          items={(Object.keys(FILTER_LABELS) as ListFilter[]).map((f) => ({ label: FILTER_LABELS[f], onSelect: () => setFilter(f) }))}
        />
        <div className="ml-auto flex items-center gap-2">
          <IconButton label="Refresh" onClick={() => setReload((r) => r + 1)}>
            <RefreshCw className={cn("size-4", loading && "animate-spin")} strokeWidth={1.8} />
          </IconButton>
          <Menu
            trigger={(p) => (
              <IconButton label="More actions" {...p} className="border border-border-strong bg-surface">
                <MoreHorizontal className="size-4" strokeWidth={1.8} />
              </IconButton>
            )}
            items={[{ label: "Export CSV", icon: <Download className="size-4 text-muted" strokeWidth={1.8} />, onSelect: exportCsv }]}
          />
        </div>
      </div>

      <section aria-label="Summary" className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <KpiCard label="Total companies" value={counts?.total ?? 0} icon={Building2} loading={!counts} />
        <KpiCard label="Active" value={counts?.active ?? 0} icon={CircleCheck} tone="ok" loading={!counts} />
        <KpiCard label="Disabled" value={counts?.disabled ?? 0} icon={CircleSlash} tone="draft" loading={!counts} />
        <KpiCard
          label="Fully set up"
          value={counts?.fullySetUp ?? 0}
          icon={Workflow}
          tone="info"
          hint="Zoho + WhatsApp connected"
          loading={!counts}
        />
      </section>

      {isEmptyDb ? (
        <EmptyState
          title="No companies yet"
          description="Create a company and share its 6-digit passcode so it can sign in and connect Zoho Books and WhatsApp."
          action={
            <Button variant="primary" onClick={openNewCompany}>
              Create your first company
            </Button>
          }
        />
      ) : (
        <div className="rounded-card border border-border bg-surface shadow-card">
          <div className="flex flex-wrap items-center gap-3 border-b border-divider px-4 py-3">
            {checked.size > 0 ? (
              <div className="flex w-full flex-wrap items-center gap-2" role="region" aria-label="Bulk actions">
                <span className="text-sm font-medium text-ink">{checked.size} selected</span>
                <Button size="sm" onClick={() => setBulk("disabled")}>
                  Disable
                </Button>
                <Button size="sm" onClick={() => setBulk("active")}>
                  Enable
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setChecked(new Set())}>
                  Clear selection
                </Button>
              </div>
            ) : (
              <FilterChips
                label="Filter companies"
                value={filter}
                onChange={setFilter}
                chips={[
                  { value: "all", label: "All", count: counts?.total },
                  { value: "active", label: "Active", count: counts?.active },
                  { value: "disabled", label: "Disabled", count: counts?.disabled },
                  { value: "needs_setup", label: "Needs setup", count: counts ? counts.total - counts.fullySetUp : undefined },
                ]}
              />
            )}
          </div>

          {error ? (
            <div className="p-4">
              <Alert
                tone="bad"
                action={
                  <Button size="sm" onClick={() => setReload((r) => r + 1)}>
                    Retry
                  </Button>
                }
              >
                {error}
              </Alert>
            </div>
          ) : (
            <CompaniesTable
              items={items}
              loading={loading}
              sort={sort}
              dir={dir}
              onSort={onSort}
              checked={checked}
              onCheck={setChecked}
              onOpen={open}
              query={q}
              filter={filter}
            />
          )}

          <Pagination page={page} total={data?.total ?? 0} onPage={setPage} />
        </div>
      )}

      <ConfirmDialog
        open={bulk !== null}
        title={bulk === "disabled" ? `Disable ${selectedItems.length} companies?` : `Enable ${selectedItems.length} companies?`}
        confirmLabel={bulk === "disabled" ? "Disable" : "Enable"}
        danger={bulk === "disabled"}
        loading={bulkSaving}
        onCancel={() => setBulk(null)}
        onConfirm={runBulk}
      >
        <p>
          {bulk === "disabled"
            ? "Their users are signed out and can't sign in until you enable them again."
            : "Their users will be able to sign in again with their current passcodes."}
        </p>
        <ul className="mt-3 max-h-40 list-disc overflow-y-auto pl-5 text-text">
          {selectedItems.map((c) => (
            <li key={c.id}>{c.name}</li>
          ))}
        </ul>
      </ConfirmDialog>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────

function SortHeader({
  label,
  k,
  sort,
  dir,
  onSort,
  className,
}: {
  label: string;
  k: SortKey;
  sort: SortKey;
  dir: "asc" | "desc";
  onSort: (k: SortKey) => void;
  className?: string;
}) {
  const active = sort === k;
  const Icon = !active ? ArrowUpDown : dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <th scope="col" aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"} className={className}>
      <button type="button" onClick={() => onSort(k)} className="inline-flex items-center gap-1 font-semibold tracking-wide uppercase hover:text-ink">
        {label}
        <Icon className={cn("size-3.5", !active && "opacity-40")} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </th>
  );
}

/** Arrow keys move between rows; Enter opens. */
function rowKeys(e: KeyboardEvent<HTMLElement>, open: () => void) {
  if (e.target !== e.currentTarget) return;
  if (e.key === "Enter") {
    e.preventDefault();
    open();
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const sib = e.key === "ArrowDown" ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
    (sib as HTMLElement | null)?.focus();
  }
}

function CompaniesTable({
  items,
  loading,
  sort,
  dir,
  onSort,
  checked,
  onCheck,
  onOpen,
  query,
  filter,
}: {
  items: CompanySummary[];
  loading: boolean;
  sort: SortKey;
  dir: "asc" | "desc";
  onSort: (k: SortKey) => void;
  checked: Set<string>;
  onCheck: (s: Set<string>) => void;
  onOpen: (id: string) => void;
  query: string;
  filter: ListFilter;
}) {
  const allChecked = items.length > 0 && items.every((c) => checked.has(c.id));
  const someChecked = !allChecked && items.some((c) => checked.has(c.id));
  const headRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (headRef.current) headRef.current.indeterminate = someChecked;
  }, [someChecked]);

  const toggle = (id: string) => {
    const s = new Set(checked);
    if (s.has(id)) s.delete(id);
    else s.add(id);
    onCheck(s);
  };

  const now = useNow();

  if (!loading && items.length === 0) {
    return (
      <div className="px-6 py-14 text-center">
        <p className="font-medium text-ink">No companies match</p>
        <p className="mt-1 text-sm text-muted">
          {query ? `Nothing found for “${query}”` : `No companies in “${FILTER_LABELS[filter]}”`}. Try another search or filter.
        </p>
      </div>
    );
  }

  return (
    <>
      {/* Table: md and up */}
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-sm">
          <caption className="sr-only">Companies. Use arrow keys to move between rows and Enter to open one.</caption>
          <thead>
            <tr className="border-b border-divider bg-bg/60 text-left text-xs font-semibold tracking-wide text-muted uppercase [&>th]:px-4 [&>th]:py-2.5">
              <th scope="col" className="w-10">
                <input
                  ref={headRef}
                  type="checkbox"
                  aria-label="Select all companies on this page"
                  checked={allChecked}
                  onChange={() => onCheck(allChecked ? new Set() : new Set(items.map((c) => c.id)))}
                  className="size-4 accent-[var(--accent)]"
                />
              </th>
              <SortHeader label="Company name" k="name" sort={sort} dir={dir} onSort={onSort} />
              <th scope="col">Contact</th>
              <SortHeader label="Status" k="status" sort={sort} dir={dir} onSort={onSort} />
              <th scope="col">Setup</th>
              <SortHeader label="Last login" k="last_login_at" sort={sort} dir={dir} onSort={onSort} />
              <SortHeader label="Created" k="created_at" sort={sort} dir={dir} onSort={onSort} />
            </tr>
          </thead>
          <tbody>
            {loading
              ? Array.from({ length: 6 }, (_, i) => (
                  <tr key={i} className="border-b border-divider" aria-hidden="true">
                    {Array.from({ length: 7 }, (_, j) => (
                      <td key={j} className="px-4 py-3.5">
                        <span className="block h-3.5 animate-pulse rounded bg-divider" style={{ width: j === 0 ? 16 : `${50 + ((i + j) % 4) * 12}%` }} />
                      </td>
                    ))}
                  </tr>
                ))
              : items.map((c) => (
                  <tr
                    key={c.id}
                    tabIndex={0}
                    onKeyDown={(e) => rowKeys(e, () => onOpen(c.id))}
                    onClick={() => onOpen(c.id)}
                    className={cn(
                      "cursor-pointer border-b border-divider last:border-0 hover:bg-bg focus:bg-accent-soft/50 focus:outline-none",
                      checked.has(c.id) && "bg-accent-soft/40",
                    )}
                  >
                    <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`Select ${c.name}`}
                        checked={checked.has(c.id)}
                        onChange={() => toggle(c.id)}
                        className="size-4 accent-[var(--accent)]"
                      />
                    </td>
                    <td className="max-w-[260px] px-4 py-3">
                      <span className="block truncate font-medium text-accent" title={c.name}>
                        {c.name}
                      </span>
                    </td>
                    <td className="max-w-[220px] px-4 py-3">
                      <span className="block truncate text-text" title={c.contactName ?? undefined}>
                        {c.contactName ?? <span className="text-muted">—</span>}
                      </span>
                      {c.contactPhone && <span className="num block truncate text-xs text-muted">{c.contactPhone}</span>}
                    </td>
                    <td className="px-4 py-3">
                      <CompanyStatusBadge status={c.status} />
                    </td>
                    <td className="px-4 py-3">
                      <SetupPills c={c} />
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-text-2">
                      <span title={c.lastLoginAt ? formatDateTime(c.lastLoginAt) : "Never signed in"}>{formatRelative(c.lastLoginAt, now)}</span>
                    </td>
                    <td className="num px-4 py-3 whitespace-nowrap text-text-2">{formatDate(c.createdAt)}</td>
                  </tr>
                ))}
          </tbody>
        </table>
      </div>

      {/* Cards: below md */}
      <ul className="divide-y divide-divider md:hidden">
        {loading
          ? Array.from({ length: 4 }, (_, i) => (
              <li key={i} className="space-y-2 p-4" aria-hidden="true">
                <span className="block h-4 w-1/2 animate-pulse rounded bg-divider" />
                <span className="block h-3 w-1/3 animate-pulse rounded bg-divider" />
              </li>
            ))
          : items.map((c) => (
              <li key={c.id} className="flex items-start gap-3 p-4">
                <input
                  type="checkbox"
                  aria-label={`Select ${c.name}`}
                  checked={checked.has(c.id)}
                  onChange={() => toggle(c.id)}
                  className="mt-1 size-4 accent-[var(--accent)]"
                />
                <button type="button" onClick={() => onOpen(c.id)} className="min-w-0 flex-1 text-left">
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-accent">{c.name}</span>
                    <CompanyStatusBadge status={c.status} />
                  </span>
                  <span className="mt-0.5 block truncate text-[13px] text-muted">
                    {[c.contactName, c.contactPhone].filter(Boolean).join(" · ") || "No contact"}
                  </span>
                  <span className="mt-2 flex items-center justify-between gap-2">
                    <SetupPills c={c} />
                    <span className="text-xs text-muted">{formatRelative(c.lastLoginAt, now)}</span>
                  </span>
                </button>
              </li>
            ))}
      </ul>
    </>
  );
}

function Pagination({ page, total, onPage }: { page: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const from = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const to = Math.min(total, page * PAGE_SIZE);
  return (
    <nav aria-label="Pagination" className="flex items-center justify-between border-t border-divider px-4 py-2.5 text-[13px] text-muted">
      <span className="num">
        {from}–{to} of {total}
      </span>
      <span className="flex items-center gap-1">
        <IconButton label="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)} className="disabled:opacity-40">
          <ChevronLeft className="size-4" strokeWidth={1.8} />
        </IconButton>
        <span className="num px-1">
          {page} / {pages}
        </span>
        <IconButton label="Next page" disabled={page >= pages} onClick={() => onPage(page + 1)} className="disabled:opacity-40">
          <ChevronRight className="size-4" strokeWidth={1.8} />
        </IconButton>
      </span>
    </nav>
  );
}

/** Left pane of the split view (~370px): name bold, contact muted, status text on the right. */
function CompactList({
  items,
  loading,
  selectedId,
  onOpen,
  filter,
  onFilter,
  page,
  total,
  onPage,
}: {
  items: CompanySummary[];
  loading: boolean;
  selectedId: string;
  onOpen: (id: string) => void;
  filter: ListFilter;
  onFilter: (f: ListFilter) => void;
  page: number;
  total: number;
  onPage: (p: number) => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const idx = items.findIndex((c) => c.id === selectedId);

  // Keep the selected row in view
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selectedId, items]);

  return (
    <aside
      aria-label="Companies"
      className="flex max-h-[40vh] shrink-0 flex-col border-b border-border bg-surface lg:sticky lg:top-16 lg:h-[calc(100vh-4rem)] lg:max-h-none lg:w-[370px] lg:border-r lg:border-b-0"
    >
      <div className="flex items-center gap-2 border-b border-divider px-4 py-3">
        <Menu
          align="left"
          trigger={(p) => (
            <button type="button" {...p} className="flex items-center gap-1 text-section font-semibold text-ink hover:text-accent">
              {FILTER_LABELS[filter]}
              <ChevronDown className="size-4" strokeWidth={1.8} aria-hidden="true" />
              <span className="sr-only">Change view</span>
            </button>
          )}
          items={(Object.keys(FILTER_LABELS) as ListFilter[]).map((f) => ({ label: FILTER_LABELS[f], onSelect: () => onFilter(f) }))}
        />
      </div>
      <ul
        ref={listRef}
        className="flex-1 overflow-y-auto"
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          const next = items[idx + (e.key === "ArrowDown" ? 1 : -1)];
          if (next) onOpen(next.id);
        }}
      >
        {loading && items.length === 0
          ? Array.from({ length: 8 }, (_, i) => (
              <li key={i} className="space-y-2 border-b border-divider px-4 py-3" aria-hidden="true">
                <span className="block h-3.5 w-2/3 animate-pulse rounded bg-divider" />
                <span className="block h-3 w-1/3 animate-pulse rounded bg-divider" />
              </li>
            ))
          : items.map((c) => {
              const sel = c.id === selectedId;
              return (
                <li key={c.id}>
                  <button
                    type="button"
                    aria-current={sel ? "true" : undefined}
                    onClick={() => onOpen(c.id)}
                    className={cn(
                      "flex w-full items-start gap-3 border-b border-l-[3px] border-b-divider px-4 py-3 text-left hover:bg-bg",
                      sel ? "border-l-accent bg-accent-soft/60" : "border-l-transparent",
                    )}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-semibold text-ink" title={c.name}>
                        {c.name}
                      </span>
                      <span className="block truncate text-[13px] text-muted">{c.contactName ?? c.contactPhone ?? "No contact"}</span>
                    </span>
                    <span className={cn("text-xs font-medium", c.status === "active" ? "text-ok" : "text-muted")}>
                      {c.status === "active" ? "Active" : "Disabled"}
                    </span>
                  </button>
                </li>
              );
            })}
      </ul>
      {total > PAGE_SIZE && <Pagination page={page} total={total} onPage={onPage} />}
    </aside>
  );
}
