"use client";

import {
  Building2,
  ChevronDown,
  ChevronsLeft,
  ChevronsRight,
  FilePen,
  FileText,
  HandCoins,
  Home,
  LayoutGrid,
  LogOut,
  Menu as MenuIcon,
  MessageSquareText,
  PackageOpen,
  Search,
  Settings,
  ShoppingCart,
  Wallet,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { browser } from "react-dom";
import { ApiError, api, forgetEarly, onSessionExpiry, preload } from "@/lib/api";
import { clearPageCache } from "@/lib/pageCache";
import { chooseOrg, chooserHref, forgetOrg, resolveOrg } from "@/lib/org";
import { cn } from "@/lib/cn";
import { APP_NAME } from "@/lib/config";
import { DOC_ORDER, DOC_UI, docHref } from "@/lib/docTypes";
import { docListApiPath, invoiceListApiPath, readDocQuery, readInvoiceQuery } from "@/lib/listQuery";
import type { AppStatus, DocType } from "@/lib/types";
import { BrandMark } from "@/components/ui/BrandMark";
import { Button, IconButton } from "@/components/ui/Button";
import { Menu } from "@/components/ui/Menu";
import { Spinner } from "@/components/ui/Spinner";
import { ToastProvider, useToast } from "@/components/ui/Toast";
import { CompanyContext } from "./CompanyContext";
import { SyncBanner, SyncButton, useSync } from "./SyncControl";
import { WhatsAppStatusDot } from "./WhatsAppStatusDot";

interface NavEntry {
  href: string;
  label: string;
  icon: typeof Home;
  /** Paths that make this item active (prefix match), and paths that never do. */
  match: (pathname: string) => boolean;
}
const under = (base: string) => (p: string) => p === base || p.startsWith(`${base}/`);

/** Main modules; the document types follow them (DocNav). */
const NAV: NavEntry[] = [
  { href: "/app", label: "Home", icon: Home, match: (p) => p === "/app" },
  { href: "/app/invoices", label: "Invoices", icon: FileText, match: under("/app/invoices") },
];
/**
 * Pinned at the bottom. Templates opens its Settings page (one settings area, no copies).
 * WhatsApp has no item of its own: it is in Settings, and the top bar shows its state.
 */
const BOTTOM_NAV: NavEntry[] = [
  { href: "/app/settings/templates", label: "Templates", icon: MessageSquareText, match: under("/app/settings/templates") },
  {
    href: "/app/settings",
    label: "Settings",
    icon: Settings,
    match: (p) => under("/app/settings")(p) && !under("/app/settings/templates")(p),
  },
];

type Mode = "full" | "rail" | "auto";
/** Hide labels: always in rail mode, below xl in auto mode. */
const labelCls = (m: Mode) => (m === "rail" ? "sr-only" : m === "auto" ? "sr-only xl:not-sr-only" : "");
const centerCls = (m: Mode) => (m === "rail" ? "justify-center px-0" : m === "auto" ? "justify-center px-0 xl:justify-start xl:px-3" : "");

type NavBadge = { n: number; cls: string; what: string } | null;

/** Failed ones in red, else the unsent count; nothing when both are 0. */
const navBadge = (failed: number, unsent: number): NavBadge =>
  failed > 0 ? { n: failed, cls: "bg-bad text-white", what: "failed" } : unsent > 0 ? { n: unsent, cls: "text-pane-dark-text/70", what: "unsent" } : null;

function NavItem({ item: { href, label, icon: Icon, match }, mode, pathname, badge = null }: { item: NavEntry; mode: Mode; pathname: string; badge?: NavBadge }) {
  const active = match(pathname);
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      title={mode === "full" ? undefined : `${label}${badge ? ` (${badge.n} ${badge.what})` : ""}`}
      className={cn(
        "relative flex h-10 items-center gap-3 rounded-md px-3 text-sm font-medium transition-colors",
        active ? "bg-white/12 text-white" : "text-pane-dark-text/85 hover:bg-pane-dark-2 hover:text-white",
        centerCls(mode),
      )}
    >
      {active && <span className="absolute top-2 bottom-2 left-0 w-[3px] rounded-full bg-accent" aria-hidden="true" />}
      <Icon className="size-[18px] shrink-0" strokeWidth={1.8} aria-hidden="true" />
      <span className={cn("min-w-0 flex-1 truncate", labelCls(mode))}>{label}</span>
      {badge && (
        <span className={cn("num rounded-full px-1.5 text-xs", badge.cls, labelCls(mode))}>
          {badge.n}
          <span className="sr-only"> {badge.what}</span>
        </span>
      )}
    </Link>
  );
}

const DOC_ICON: Record<DocType, typeof Home> = {
  estimate: FilePen,
  salesorder: ShoppingCart,
  customerpayment: HandCoins,
  purchaseorder: PackageOpen,
  vendorpayment: Wallet,
};

/**
 * Sales and Purchases groups: the document types turned on in Settings → Sync, each with its
 * unsent count (failed ones in red). Group names hide when the sidebar shows icons only.
 */
function DocNav({ mode, pathname, documents }: { mode: Mode; pathname: string; documents: AppStatus["documents"] }) {
  const on = new Map((documents ?? []).map((d) => [d.type, d]));
  const groups = (["sales", "purchases"] as const)
    .map((g) => ({ g, types: DOC_ORDER.filter((t) => DOC_UI[t].group === g && on.has(t)) }))
    .filter((x) => x.types.length);
  if (!groups.length) return null;
  return (
    <>
      {groups.map(({ g, types }) => (
        <div key={g} className="mt-2 flex flex-col gap-1" role="group" aria-label={g === "sales" ? "Sales" : "Purchases"}>
          <p
            className={cn(
              "px-3 pt-1 pb-0.5 text-[11px] font-semibold tracking-wider text-pane-dark-text/60 uppercase",
              mode === "rail" ? "hidden" : mode === "auto" ? "hidden xl:block" : "",
            )}
            aria-hidden="true"
          >
            {g === "sales" ? "Sales" : "Purchases"}
          </p>
          <span className={cn("mx-3 border-t border-white/8", mode === "rail" ? "" : mode === "auto" ? "xl:hidden" : "hidden")} aria-hidden="true" />
          {types.map((t) => {
            const ui = DOC_UI[t];
            const s = on.get(t)!;
            const href = docHref(t);
            const active = pathname === href || pathname.startsWith(`${href}/`);
            const Icon = DOC_ICON[t];
            const badge = navBadge(s.failed, s.unsent);
            return (
              <Link
                key={t}
                href={href}
                aria-current={active ? "page" : undefined}
                title={mode === "full" ? undefined : `${ui.plural}${badge ? ` (${badge.n} ${badge.what})` : ""}`}
                className={cn(
                  "relative flex h-10 items-center gap-3 rounded-md px-3 text-sm font-medium transition-colors",
                  active ? "bg-white/12 text-white" : "text-pane-dark-text/85 hover:bg-pane-dark-2 hover:text-white",
                  centerCls(mode),
                )}
              >
                {active && <span className="absolute top-2 bottom-2 left-0 w-[3px] rounded-full bg-accent" aria-hidden="true" />}
                <Icon className="size-[18px] shrink-0" strokeWidth={1.8} aria-hidden="true" />
                <span className={cn("min-w-0 flex-1 truncate", labelCls(mode))}>{ui.plural}</span>
                {badge && (
                  <span className={cn("num rounded-full px-1.5 text-xs", badge.cls, labelCls(mode))}>
                    {badge.n}
                    <span className="sr-only"> {badge.what}</span>
                  </span>
                )}
              </Link>
            );
          })}
        </div>
      ))}
    </>
  );
}

/** Top-bar search: "/" focuses it; Enter opens the invoice list filtered by the text. */
function TopSearch() {
  const router = useRouter();
  const ref = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState("");
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName) || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      ref.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return (
    <form
      role="search"
      className="relative hidden w-full max-w-sm md:block"
      onSubmit={(e) => {
        e.preventDefault();
        const text = q.trim();
        router.push(text ? `/app/invoices?view=all&q=${encodeURIComponent(text)}` : "/app/invoices");
        ref.current?.blur();
      }}
    >
      <label htmlFor="top-search" className="sr-only">
        Search invoices
      </label>
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" strokeWidth={1.8} aria-hidden="true" />
      <input
        id="top-search"
        ref={ref}
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && (setQ(""), ref.current?.blur())}
        placeholder="Search invoices or customers"
        className="h-9 w-full rounded border border-border-strong bg-bg pr-9 pl-9 text-sm focus:border-accent focus:bg-surface focus:ring-2 focus:ring-accent/25 focus:outline-none"
      />
      <kbd className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 rounded border border-border bg-surface px-1.5 text-[11px] text-muted" aria-hidden="true">
        /
      </kbd>
    </form>
  );
}

/** The section to open in the other organization: the same list, never a record of this one. */
function sectionRoot(pathname: string): string {
  if (pathname.startsWith("/app/settings")) return pathname;
  for (const type of DOC_ORDER) if (pathname.startsWith(docHref(type))) return docHref(type);
  if (pathname.startsWith("/app/invoices")) return "/app/invoices";
  return "/app";
}

/** Shown once after the page reloads in the other organization. */
const SWITCHED_KEY = "app.switchedTo";

/**
 * The organization in use, and the others of the company (Zoho Books-style switcher). Switching
 * keeps the session: it remembers the choice for this tab and reloads the portal in that
 * organization, at the same section.
 */
function OrgSwitcher({ status, pathname }: { status: AppStatus; pathname: string }) {
  const router = useRouter();
  const many = status.orgs.length > 1;
  const button = (p: Record<string, unknown>) => (
    <button
      type="button"
      {...p}
      disabled={!many}
      title={many ? "Switch organization" : status.org.name}
      className={cn(
        "flex h-9 max-w-[9rem] min-w-0 items-center sm:max-w-[14rem] gap-2 rounded border border-border px-2.5 text-sm text-ink",
        many ? "hover:border-border-strong hover:bg-bg" : "cursor-default",
      )}
    >
      <Building2 className="size-4 shrink-0 text-muted" strokeWidth={1.8} aria-hidden="true" />
      <span className="sr-only">Organization: </span>
      <span className="truncate font-medium">{status.org.name}</span>
      {many && <ChevronDown className="size-4 shrink-0 text-muted" strokeWidth={1.8} aria-hidden="true" />}
    </button>
  );
  if (!many) return button({});
  const state = (o: AppStatus["orgs"][number]) =>
    !o.configured ? "Waiting for your administrator" : o.needsReconnect ? "Reconnect needed" : o.connected ? (o.zohoOrgId ? `ID ${o.zohoOrgId}` : "Connected") : "Not connected yet";
  return (
    <Menu
      label="Organizations"
      // Many organizations: the list scrolls inside the menu instead of running off the screen.
      className="max-h-[min(70vh,28rem)] w-72 overflow-y-auto overscroll-contain"
      trigger={(p) => button(p)}
      items={[
        ...status.orgs.map((o) => ({
          key: o.id,
          label: o.name,
          description: state(o),
          checked: o.id === status.org.id,
          onSelect: () => {
            if (o.id === status.org.id) return;
            chooseOrg(o.id);
            clearPageCache();
            forgetEarly();
            try {
              sessionStorage.setItem(SWITCHED_KEY, o.name);
            } catch {
              // no toast then
            }
            window.location.assign(sectionRoot(pathname));
          },
        })),
        {
          key: "all",
          label: "All organizations",
          icon: <LayoutGrid className="size-4 text-muted" strokeWidth={1.8} />,
          divider: true,
          onSelect: () => {
            const href = chooserHref(sectionRoot(pathname));
            router.push(`${href}${href.includes("?") ? "&" : "?"}choose=1`);
          },
        },
      ]}
    />
  );
}

const COLLAPSE_KEY = "app.sidebarCollapsed";
const WARN_BEFORE_MS = 2 * 60 * 1000;

export function CompanyShell({ children }: { children: ReactNode }) {
  use(browser("The company portal checks the session cookie in the browser."));
  return (
    <ToastProvider>
      <Shell>{children}</Shell>
    </ToastProvider>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const toast = useToast();
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [version, setVersion] = useState(0);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSE_KEY) === "1");
  const [drawer, setDrawer] = useState(false);
  // The organization this tab works in (from the address, this tab, or the last one used).
  const [orgId] = useState(() => resolveOrg(window.location.search));

  const signOut = useCallback(
    async (reason?: string) => {
      await api("/auth/logout", { body: { area: "company" } }).catch(() => {});
      clearPageCache();
      forgetEarly();
      forgetOrg();
      router.replace(reason ? `/login?reason=${reason}` : "/login");
    },
    [router],
  );

  // No organization chosen yet in this browser: choose one first, then come back here.
  useEffect(() => {
    if (!orgId) router.replace(chooserHref(window.location.pathname + window.location.search));
  }, [orgId, router]);

  const [loadError, setLoadError] = useState<string | null>(null);

  // First load only: start this page's data request now, alongside the status, instead of after it.
  useEffect(() => {
    if (orgId) preloadPage(window.location.pathname, new URLSearchParams(window.location.search));
  }, [orgId]);

  // Session + header status (also re-read after settings changes).
  // Only a rejected session goes back to sign-in; a server or network problem shows Retry
  // (sign-in would see the still-valid session and send the browser straight back here).
  useEffect(() => {
    if (!orgId) return;
    let alive = true;
    api<AppStatus>("/app/status")
      .then((s) => {
        if (!alive) return;
        setStatus(s);
        setLoadError(null);
      })
      .catch((err) => {
        if (!alive) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) router.replace("/login?reason=expired");
        else if (err instanceof ApiError && err.data.reason === "org_required") return; // the API client opens the chooser
        else setLoadError(err instanceof ApiError && err.status ? "The portal is having trouble right now." : "Can't reach the server.");
      });
    return () => {
      alive = false;
    };
  }, [router, version, orgId]);

  // After switching organization: say where we are now (once).
  useEffect(() => {
    if (!status) return;
    let name: string | null = null;
    try {
      name = sessionStorage.getItem(SWITCHED_KEY);
      sessionStorage.removeItem(SWITCHED_KEY);
    } catch {
      // ignore
    }
    if (name) toast.show(`Switched to ${status.org.name}`, { tone: "info" });
  }, [status?.org.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // While the first load fails, try again every 10 seconds.
  useEffect(() => {
    if (!loadError || status) return;
    const t = setTimeout(() => setVersion((v) => v + 1), 10_000);
    return () => clearTimeout(t);
  }, [loadError, status, version]);

  // Session expiry warning 2 minutes before the (sliding) timeout
  useEffect(() => {
    let warnTimer: ReturnType<typeof setTimeout>;
    let endTimer: ReturnType<typeof setTimeout>;
    let toastId: number | undefined;
    const off = onSessionExpiry((expiresAt) => {
      clearTimeout(warnTimer);
      clearTimeout(endTimer);
      if (toastId) toast.dismiss(toastId);
      const left = expiresAt.getTime() - Date.now();
      warnTimer = setTimeout(
        () => {
          toastId = toast.show("Your session ends in 2 minutes.", {
            tone: "info",
            durationMs: WARN_BEFORE_MS,
            action: { label: "Stay signed in", onClick: () => void api("/auth/session?area=company").catch(() => {}) },
          });
        },
        Math.max(0, left - WARN_BEFORE_MS),
      );
      endTimer = setTimeout(() => void signOut("expired"), Math.max(0, left));
    });
    return () => {
      off();
      clearTimeout(warnTimer);
      clearTimeout(endTimer);
    };
  }, [toast, signOut]);

  useEffect(() => setDrawer(false), [pathname]);

  const refreshStatus = useCallback(() => setVersion((v) => v + 1), []);
  const ctx = useMemo(() => (status ? { status, refreshStatus } : null), [status, refreshStatus]);
  const sync = useSync(status, refreshStatus);

  if ((!ctx || !status) && loadError) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-6 text-center" role="alert">
        <p className="text-section font-semibold text-ink">Can&apos;t load your portal</p>
        <p className="max-w-sm text-sm text-muted">{loadError} Trying again automatically…</p>
        <div className="flex gap-2">
          <Button variant="primary" onClick={() => setVersion((v) => v + 1)}>
            Retry now
          </Button>
          <Button variant="ghost" onClick={() => void signOut()}>
            Sign out
          </Button>
        </div>
      </div>
    );
  }

  if (!ctx || !status) {
    return (
      <div className="flex min-h-screen items-center justify-center text-muted" role="status">
        <Spinner className="mr-2 size-5" /> Loading your portal…
      </div>
    );
  }

  const nav = (m: Mode) => (
    <nav aria-label="Portal" className="flex flex-1 flex-col px-2 py-3">
      <div className="flex flex-col gap-1">
        {NAV.map((n) => (
          <NavItem
            key={n.href}
            item={n}
            mode={m}
            pathname={pathname}
            badge={n.href === "/app/invoices" ? navBadge(status.counts.failed, status.counts.unsent) : null}
          />
        ))}
        <DocNav mode={m} pathname={pathname} documents={status.documents} />
      </div>
      <div className="mt-auto flex flex-col gap-1 border-t border-white/8 pt-3">
        {BOTTOM_NAV.map((n) => (
          <NavItem key={n.href} item={n} mode={m} pathname={pathname} />
        ))}
      </div>
    </nav>
  );

  const brand = (m: Mode) => (
    <div className={cn("flex h-16 items-center gap-2.5 border-b border-white/8 px-4", centerCls(m))}>
      <BrandMark />
      <div className={cn("min-w-0", m === "rail" ? "hidden" : m === "auto" ? "hidden xl:block" : "")}>
        <p className="truncate text-sm font-semibold text-white">{APP_NAME}</p>
        <p className="truncate text-[12px] text-pane-dark-text/75" title={`${status.org.name} · ${status.company.name}`}>
          {status.org.name}
        </p>
      </div>
    </div>
  );

  const mode: Mode = collapsed ? "rail" : "auto";
  const initial = status.company.name.trim().charAt(0).toUpperCase() || "C";

  return (
    <CompanyContext.Provider value={ctx}>
      <div className="flex min-h-screen">
        <aside className={cn("sticky top-0 hidden h-screen shrink-0 flex-col bg-pane-dark transition-[width] md:flex", collapsed ? "w-16" : "w-16 xl:w-[232px]")}>
          {brand(mode)}
          {nav(mode)}
          <div className="hidden border-t border-white/8 p-2 xl:block">
            <IconButton
              dark
              label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
              onClick={() =>
                setCollapsed((c) => {
                  localStorage.setItem(COLLAPSE_KEY, c ? "0" : "1");
                  return !c;
                })
              }
              className="w-full"
            >
              {collapsed ? <ChevronsRight className="size-4" strokeWidth={1.8} /> : <ChevronsLeft className="size-4" strokeWidth={1.8} />}
            </IconButton>
          </div>
        </aside>

        {drawer && (
          <div className="fixed inset-0 z-40 md:hidden">
            <button className="absolute inset-0 bg-black/40" aria-label="Close menu" onClick={() => setDrawer(false)} />
            <aside className="relative flex h-full w-[260px] flex-col bg-pane-dark">
              <div className="flex items-center justify-between pr-2">
                <div className="min-w-0 flex-1">{brand("full")}</div>
                <IconButton dark label="Close menu" onClick={() => setDrawer(false)}>
                  <X className="size-4" strokeWidth={1.8} />
                </IconButton>
              </div>
              {nav("full")}
            </aside>
          </div>
        )}

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-30 flex h-16 items-center gap-3 border-b border-border bg-surface px-4 md:px-6">
            <IconButton label="Open menu" className="md:hidden" onClick={() => setDrawer(true)}>
              <MenuIcon className="size-5" strokeWidth={1.8} />
            </IconButton>
            <TopSearch />
            <div className="ml-auto flex min-w-0 items-center gap-2 sm:gap-3">
              <OrgSwitcher status={status} pathname={pathname} />
              <SyncButton s={sync} />
              <WhatsAppStatusDot whatsapp={status.whatsapp} />
              <Menu
                trigger={(p) => (
                  <button
                    type="button"
                    {...p}
                    aria-label="Account menu"
                    title={status.company.name}
                    className="flex size-9 items-center justify-center rounded-full bg-accent-soft text-sm font-semibold text-accent hover:ring-2 hover:ring-accent/20"
                  >
                    {initial}
                  </button>
                )}
                items={[
                  { label: "Settings", icon: <Settings className="size-4 text-muted" strokeWidth={1.8} />, onSelect: () => router.push("/app/settings") },
                  { label: "Log out", icon: <LogOut className="size-4" strokeWidth={1.8} />, danger: true, onSelect: () => void signOut() },
                ]}
              />
            </div>
          </header>
          <SyncBanner s={sync} />
          <main className="flex min-h-0 flex-1 flex-col">{children}</main>
        </div>
      </div>
    </CompanyContext.Provider>
  );
}

/**
 * The data request the page at this address will make first (same URL, see lib/listQuery.ts), started
 * early. A page whose address isn't listed here simply loads as before.
 */
function preloadPage(pathname: string, params: URLSearchParams): void {
  if (pathname === "/app") return preload("/app/dashboard");
  const inv = /^\/app\/invoices(?:\/([^/]+))?$/.exec(pathname);
  if (inv) {
    preload(invoiceListApiPath(readInvoiceQuery(params)));
    if (inv[1]) preload(`/app/invoices/${inv[1]}`);
    return;
  }
  for (const type of DOC_ORDER) {
    const base = docHref(type);
    if (pathname !== base && !pathname.startsWith(`${base}/`)) continue;
    preload(docListApiPath(type, readDocQuery(params)));
    const id = pathname.slice(base.length + 1).split("/")[0];
    if (id) preload(`/app/documents/${id}`);
    return;
  }
}
