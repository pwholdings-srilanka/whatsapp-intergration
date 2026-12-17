"use client";

import { Building2, ChevronsLeft, ChevronsRight, KeyRound, LogOut, Menu as MenuIcon, Plus, Search, Settings, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { browser } from "react-dom";
import { ApiError, api, onSessionExpiry } from "@/lib/api";
import { cn } from "@/lib/cn";
import { APP_NAME } from "@/lib/config";
import { BrandMark } from "@/components/ui/BrandMark";
import { Button, IconButton } from "@/components/ui/Button";
import { Menu } from "@/components/ui/Menu";
import { Spinner } from "@/components/ui/Spinner";
import { ToastProvider, useToast } from "@/components/ui/Toast";
import { AdminContext } from "./AdminContext";
import { NewCompanyModal } from "./NewCompanyModal";

const NAV = [
  { href: "/admin/companies", label: "Companies", icon: Building2 },
  { href: "/admin/settings", label: "Settings", icon: Settings },
];

const COLLAPSE_KEY = "admin.sidebarCollapsed";
const WARN_BEFORE_MS = 2 * 60 * 1000;

export function AdminShell({ children }: { children: ReactNode }) {
  use(browser("The admin area checks the session cookie in the browser."));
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
  const [ready, setReady] = useState(false);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSE_KEY) === "1");
  const [drawer, setDrawer] = useState(false);
  const [search, setSearch] = useState("");
  const [newOpen, setNewOpen] = useState(false);
  const [dataVersion, setDataVersion] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

  const signOut = useCallback(
    async (reason?: string) => {
      await api("/auth/logout", { body: { area: "admin" } }).catch(() => {});
      router.replace(reason ? `/admin/login?reason=${reason}` : "/admin/login");
    },
    [router],
  );

  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // Session check on load. Only a rejected session goes to sign-in; a server or network
  // problem shows Retry instead of sending a still-signed-in admin to the login page.
  useEffect(() => {
    let alive = true;
    api("/auth/session?area=admin")
      .then(() => {
        if (!alive) return;
        setReady(true);
        setLoadError(null);
      })
      .catch((err) => {
        if (!alive) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) router.replace("/admin/login");
        else setLoadError(err instanceof ApiError && err.status ? "The admin area is having trouble right now." : "Can't reach the server.");
      });
    return () => {
      alive = false;
    };
  }, [router, attempt]);

  useEffect(() => {
    if (!loadError || ready) return;
    const t = setTimeout(() => setAttempt((a) => a + 1), 10_000);
    return () => clearTimeout(t);
  }, [loadError, ready, attempt]);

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
            action: { label: "Stay signed in", onClick: () => void api("/auth/session?area=admin").catch(() => {}) },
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

  // Any API 401 elsewhere → back to login (handled per call); keyboard shortcuts here.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const typing = t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName);
      if (typing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector("dialog[open]")) return;
      if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "n") {
        e.preventDefault();
        setNewOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => setDrawer(false), [pathname]);

  const toggleCollapsed = () => {
    setCollapsed((c) => {
      localStorage.setItem(COLLAPSE_KEY, c ? "0" : "1");
      return !c;
    });
  };

  const ctx = useMemo(
    () => ({
      search,
      setSearch,
      openNewCompany: () => setNewOpen(true),
      dataVersion,
      bumpData: () => setDataVersion((v) => v + 1),
    }),
    [search, dataVersion],
  );

  if (!ready && loadError) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-6 text-center" role="alert">
        <p className="text-section font-semibold text-ink">Can&apos;t load the admin area</p>
        <p className="max-w-sm text-sm text-muted">{loadError} Trying again automatically…</p>
        <Button variant="primary" onClick={() => setAttempt((a) => a + 1)}>
          Retry now
        </Button>
      </div>
    );
  }

  if (!ready) {
    return (
      <div className="flex min-h-screen items-center justify-center text-muted" role="status">
        <Spinner className="mr-2 size-5" /> Checking your session…
      </div>
    );
  }

  type Mode = "full" | "rail" | "auto";
  /** Hide labels: always in rail mode, below xl in auto mode. */
  const labelCls = (m: Mode) => (m === "rail" ? "sr-only" : m === "auto" ? "sr-only xl:not-sr-only" : "");
  const centerCls = (m: Mode) => (m === "rail" ? "justify-center px-0" : m === "auto" ? "justify-center px-0 xl:justify-start xl:px-3" : "");

  const nav = (m: Mode) => (
    <nav aria-label="Admin" className="flex flex-1 flex-col gap-1 px-2 py-3">
      {NAV.map(({ href, label, icon: Icon }) => {
        const active = pathname === href || pathname.startsWith(`${href}/`);
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            title={m === "full" ? undefined : label}
            className={cn(
              "relative flex h-10 items-center gap-3 rounded-md px-3 text-sm font-medium transition-colors",
              active ? "bg-white/12 text-white" : "text-pane-dark-text/85 hover:bg-pane-dark-2 hover:text-white",
              centerCls(m),
            )}
          >
            {active && <span className="absolute top-2 bottom-2 left-0 w-[3px] rounded-full bg-accent" aria-hidden="true" />}
            <Icon className="size-[18px] shrink-0" strokeWidth={1.8} aria-hidden="true" />
            <span className={labelCls(m)}>{label}</span>
          </Link>
        );
      })}
    </nav>
  );

  const brand = (m: Mode) => (
    <div className={cn("flex h-16 items-center gap-2.5 border-b border-white/8 px-4", centerCls(m))}>
      <BrandMark />
      <div className={cn("min-w-0", m === "rail" ? "hidden" : m === "auto" ? "hidden xl:block" : "")}>
        <p className="truncate text-sm font-semibold text-white">{APP_NAME}</p>
        <span className="rounded bg-accent/25 px-1.5 py-px text-[11px] font-semibold tracking-wide text-[#b9cbff] uppercase">
          Admin
        </span>
      </div>
    </div>
  );

  const mode: Mode = collapsed ? "rail" : "auto";

  return (
    <AdminContext.Provider value={ctx}>
      <div className="flex min-h-screen">
        {/* Sidebar: icons at md-xl or when collapsed, full at xl+ */}
        <aside
          className={cn(
            "sticky top-0 hidden h-screen shrink-0 flex-col bg-pane-dark transition-[width] md:flex",
            collapsed ? "w-16" : "w-16 xl:w-[232px]",
          )}
        >
          {brand(mode)}
          {nav(mode)}
          <div className="hidden border-t border-white/8 p-2 xl:block">
            <IconButton
              dark
              label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
              onClick={toggleCollapsed}
              className="w-full"
            >
              {collapsed ? <ChevronsRight className="size-4" strokeWidth={1.8} /> : <ChevronsLeft className="size-4" strokeWidth={1.8} />}
            </IconButton>
          </div>
        </aside>

        {/* Mobile drawer */}
        {drawer && (
          <div className="fixed inset-0 z-40 md:hidden">
            <button className="absolute inset-0 bg-black/40" aria-label="Close menu" onClick={() => setDrawer(false)} />
            <aside className="relative flex h-full w-[260px] flex-col bg-pane-dark">
              <div className="flex items-center justify-between pr-2">
                <div className="flex-1">{brand("full")}</div>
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
            <div className="relative w-full max-w-md">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" strokeWidth={1.8} aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  if (!pathname.startsWith("/admin/companies")) router.push("/admin/companies");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setSearch("");
                    e.currentTarget.blur();
                  }
                }}
                placeholder="Search companies"
                aria-label="Search companies"
                className="h-9 w-full rounded-md border border-border bg-bg pr-10 pl-9 text-sm placeholder:text-muted focus:border-accent focus:bg-surface focus:ring-2 focus:ring-accent/20 focus:outline-none"
              />
              <kbd className="pointer-events-none absolute top-1/2 right-2.5 hidden -translate-y-1/2 rounded border border-border bg-surface px-1.5 text-[11px] text-muted sm:block">
                /
              </kbd>
            </div>
            <div className="ml-auto flex items-center gap-2">
              <Button variant="primary" onClick={() => setNewOpen(true)} icon={<Plus className="size-4" strokeWidth={2} />}>
                <span className="hidden sm:inline">New company</span>
                <span className="sm:hidden">New</span>
              </Button>
              <Menu
                trigger={(p) => (
                  <button
                    type="button"
                    {...p}
                    aria-label="Account menu"
                    title="Account"
                    className="flex size-9 items-center justify-center rounded-full bg-accent-soft text-sm font-semibold text-accent hover:ring-2 hover:ring-accent/20"
                  >
                    A
                  </button>
                )}
                items={[
                  {
                    label: "Change passcode",
                    icon: <KeyRound className="size-4 text-muted" strokeWidth={1.8} />,
                    onSelect: () => router.push("/admin/settings"),
                  },
                  {
                    label: "Log out",
                    icon: <LogOut className="size-4" strokeWidth={1.8} />,
                    danger: true,
                    onSelect: () => void signOut(),
                  },
                ]}
              />
            </div>
          </header>
          <main className="flex min-h-0 flex-1 flex-col">{children}</main>
        </div>
      </div>
      <NewCompanyModal
        open={newOpen}
        onClose={() => setNewOpen(false)}
        onCreated={(id) => {
          setDataVersion((v) => v + 1);
          router.push(`/admin/companies/${id}`);
        }}
      />
    </AdminContext.Provider>
  );
}

/** Maps an API error to a redirect when the session is gone. Returns true if handled. */
export function handleAuthError(err: unknown, router: { replace: (url: string) => void }): boolean {
  if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
    router.replace("/admin/login");
    return true;
  }
  return false;
}
