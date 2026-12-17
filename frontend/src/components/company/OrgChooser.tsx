"use client";

import { Building2, Check, ChevronRight, LogOut, Search } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { use, useEffect, useMemo, useState } from "react";
import { browser } from "react-dom";
import { ApiError, api, forgetEarly } from "@/lib/api";
import { cn } from "@/lib/cn";
import { APP_NAME } from "@/lib/config";
import { formatRelative } from "@/lib/format";
import { chooseOrg, currentOrgId, forgetOrg, lastOrgId } from "@/lib/org";
import { clearPageCache } from "@/lib/pageCache";
import type { CompanyOrg } from "@/lib/types";
import { BrandMark } from "@/components/ui/BrandMark";
import { Button } from "@/components/ui/Button";
import { PatternBackground } from "@/components/ui/PatternBackground";
import { Spinner } from "@/components/ui/Spinner";

/** Only internal portal paths (never the chooser itself) as the page to open after choosing. */
function safeNext(v: string | null): string {
  return v && /^\/app(\/|$|\?)/.test(v) && !v.startsWith("/app/organizations") ? v : "/app";
}

function OrgState({ o }: { o: CompanyOrg }) {
  const [label, cls] = !o.configured
    ? ["Waiting for your administrator", "bg-draft-bg text-draft"]
    : o.needsReconnect
      ? ["Reconnect needed", "bg-warn-bg text-warn"]
      : o.connected
        ? ["Connected", "bg-ok-bg text-ok"]
        : ["Not connected yet", "bg-draft-bg text-draft"];
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium", cls)}>
      <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
      {label}
    </span>
  );
}

/**
 * After sign-in (and from "All organizations" in the switcher): the company's Zoho Books
 * organizations, to open one. A company with one organization goes straight in.
 */
export function OrgChooser() {
  use(browser("Reads the organizations and remembers the choice in this browser tab."));
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNext(params.get("next"));
  const asked = params.has("choose");
  const [data, setData] = useState<{ company: { name: string }; orgs: CompanyOrg[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let alive = true;
    api<{ company: { name: string }; orgs: CompanyOrg[] }>("/app/orgs")
      .then((d) => {
        if (!alive) return;
        // One organization: nothing to choose (unless the user came here to look).
        if (d.orgs.length === 1 && !asked) {
          chooseOrg(d.orgs[0]!.id);
          router.replace(next);
          return;
        }
        setData(d);
        setError(null);
      })
      .catch((err) => {
        if (!alive) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) router.replace("/login?reason=expired");
        else setError("Couldn't load your organizations.");
      });
    return () => {
      alive = false;
    };
  }, [router, next, asked, version]);

  const open = (o: CompanyOrg) => {
    setOpening(o.id);
    chooseOrg(o.id);
    forgetEarly();
    router.push(next);
  };

  const signOut = async () => {
    await api("/auth/logout", { body: { area: "company" } }).catch(() => {});
    clearPageCache();
    forgetEarly();
    forgetOrg();
    router.replace("/login");
  };

  const last = currentOrgId() ?? lastOrgId();
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    const all = data?.orgs ?? [];
    return t ? all.filter((o) => o.name.toLowerCase().includes(t) || (o.zohoOrgId ?? "").includes(t)) : all;
  }, [data, q]);

  return (
    <div className="relative flex min-h-screen flex-col bg-[#fafafe]">
      <PatternBackground opacity={0.08} />
      <header className="relative flex h-16 items-center gap-3 px-6">
        <BrandMark className="size-8" />
        <span className="font-semibold text-ink">{APP_NAME}</span>
        <Button variant="ghost" size="sm" className="ml-auto" onClick={() => void signOut()}>
          <LogOut className="size-4" strokeWidth={1.8} aria-hidden="true" /> Sign out
        </Button>
      </header>

      <main className="relative flex flex-1 items-start justify-center px-4 pt-6 pb-16 sm:pt-14">
        <section aria-labelledby="choose-title" className="w-full max-w-xl rounded-card border border-border bg-surface p-6 shadow-card sm:p-8">
          {!data && !error && (
            <p className="flex items-center justify-center py-12 text-muted" role="status">
              <Spinner className="mr-2 size-5" /> Loading your organizations…
            </p>
          )}

          {error && (
            <div className="py-10 text-center" role="alert">
              <p className="font-semibold text-ink">{error}</p>
              <p className="mt-1 text-sm text-muted">Check your connection and try again.</p>
              <Button variant="primary" className="mt-4" onClick={() => setVersion((v) => v + 1)}>
                Try again
              </Button>
            </div>
          )}

          {data && (
            <>
              <p className="text-sm text-muted">{data.company.name}</p>
              <h1 id="choose-title" className="mt-1 text-page font-semibold text-ink">
                {data.orgs.length ? "Choose an organization" : "No organizations yet"}
              </h1>
              <p className="mt-1 text-sm text-muted">
                {data.orgs.length
                  ? "Each Zoho Books organization has its own invoices, documents and message templates. WhatsApp is shared by all of them. You can switch at any time from the top bar."
                  : "Your administrator adds your Zoho Books organizations. Once one is added, it appears here."}
              </p>

              {data.orgs.length > 6 && (
                <div className="relative mt-5">
                  <label htmlFor="org-search" className="sr-only">
                    Search organizations
                  </label>
                  <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" strokeWidth={1.8} aria-hidden="true" />
                  <input
                    id="org-search"
                    type="search"
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    placeholder="Search by name or Organization ID"
                    className="h-10 w-full rounded border border-border-strong bg-bg pr-3 pl-9 text-sm focus:border-accent focus:bg-surface focus:ring-2 focus:ring-accent/25 focus:outline-none"
                  />
                </div>
              )}

              {data.orgs.length > 0 && (
                <ul className="mt-5 flex flex-col gap-2" aria-label="Organizations">
                  {shown.map((o) => {
                    const isLast = o.id === last;
                    return (
                      <li key={o.id}>
                        <button
                          type="button"
                          onClick={() => open(o)}
                          disabled={opening !== null}
                          aria-describedby={`org-${o.id}-meta`}
                          className={cn(
                            "group flex w-full items-center gap-3 rounded-lg border px-4 py-3 text-left transition-colors",
                            "hover:border-accent hover:bg-accent-soft/50 focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:outline-none disabled:opacity-60",
                            isLast ? "border-accent/50" : "border-border",
                          )}
                        >
                          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent" aria-hidden="true">
                            <Building2 className="size-5" strokeWidth={1.8} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-2">
                              <span className="truncate font-semibold text-ink">{o.name}</span>
                              {isLast && (
                                <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-accent">
                                  <Check className="size-3.5" strokeWidth={2} aria-hidden="true" /> Last used
                                </span>
                              )}
                            </span>
                            <span id={`org-${o.id}-meta`} className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                              {o.zohoOrgId && <span>Organization ID {o.zohoOrgId}</span>}
                              <OrgState o={o} />
                              {o.lastSyncedAt && <span>Synced {formatRelative(o.lastSyncedAt).toLowerCase()}</span>}
                            </span>
                          </span>
                          {opening === o.id ? (
                            <Spinner className="size-4 text-accent" />
                          ) : (
                            <ChevronRight className="size-4 shrink-0 text-muted group-hover:text-accent" strokeWidth={1.8} aria-hidden="true" />
                          )}
                        </button>
                      </li>
                    );
                  })}
                  {!shown.length && <li className="py-6 text-center text-sm text-muted">No organization matches “{q.trim()}”.</li>}
                </ul>
              )}
            </>
          )}
        </section>
      </main>
    </div>
  );
}
