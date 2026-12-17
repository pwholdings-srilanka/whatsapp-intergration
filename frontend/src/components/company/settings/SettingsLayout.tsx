"use client";

import { BookOpen, FileText, MessageCircle, RefreshCw, Search } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import type { AppStatus } from "@/lib/types";
import { useCompany } from "../CompanyContext";

type Category = {
  slug: string;
  label: string;
  hint: string;
  icon: typeof Search;
  keywords: string;
  state: (s: AppStatus) => "ok" | "attention" | null;
};

const CATEGORIES: Category[] = [
  {
    slug: "whatsapp",
    label: "WhatsApp",
    hint: "Link your phone with a QR code",
    icon: MessageCircle,
    keywords: "whatsapp qr code scan phone linked devices connect reconnect log out logout test message number offline",
    state: (s) => (s.whatsapp.state === "connected" ? "ok" : "attention"),
  },
  {
    slug: "templates",
    label: "Message templates",
    hint: "Text sent with each document",
    icon: FileText,
    keywords: "message templates text caption default reminder overdue fields placeholders customer name amount due date preview",
    state: () => null,
  },
  {
    slug: "zoho",
    label: "Zoho Books",
    hint: "Connection and invoice PDF template",
    icon: BookOpen,
    keywords: "zoho books organization connect oauth invoices accounting disconnect pdf invoice template layout",
    state: (s) => (s.zoho.connected ? "ok" : "attention"),
  },
  {
    slug: "sync",
    label: "Sync",
    hint: "Invoices, documents, automatic sync",
    icon: RefreshCw,
    keywords:
      "sync automatic auto invoices statuses overdue unpaid partially paid country phone numbers documents quotations estimates sales orders purchase orders payments received receipts payments made vendor credit notes reconnect",
    state: (s) => (s.zoho.connected && s.zoho.missingDocScopes ? "attention" : null),
  },
];

/** Zoho-style two-level settings: categories (with search) on the left, the form on the right. */
export function SettingsLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { status } = useCompany();
  const [q, setQ] = useState("");
  const query = q.trim().toLowerCase();
  const shown = query ? CATEGORIES.filter((c) => `${c.label} ${c.hint} ${c.keywords}`.toLowerCase().includes(query)) : CATEGORIES;

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <aside className="shrink-0 border-b border-border bg-surface md:w-[260px] md:border-r md:border-b-0">
        <div className="px-4 pt-5 pb-3 md:px-5">
          <h1 className="text-page font-semibold text-ink">Settings</h1>
          <div className="relative mt-3">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" strokeWidth={1.8} aria-hidden="true" />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search settings"
              aria-label="Search settings"
              className="h-9 w-full rounded-md border border-border bg-bg pr-3 pl-9 text-sm placeholder:text-muted focus:border-accent focus:bg-surface focus:ring-2 focus:ring-accent/20 focus:outline-none"
            />
          </div>
        </div>
        <nav aria-label="Settings categories" className="flex gap-1 overflow-x-auto px-2 pb-3 md:flex-col md:overflow-visible">
          {shown.map((c) => {
            const href = `/app/settings/${c.slug}`;
            const active = pathname === href;
            const st = c.state(status);
            return (
              <Link
                key={c.slug}
                href={href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "relative flex shrink-0 items-center gap-3 rounded-md px-3 py-2 transition-colors md:py-2.5",
                  active ? "bg-accent-soft text-accent" : "text-text-2 hover:bg-bg",
                )}
              >
                {active && <span className="absolute top-2 bottom-2 left-0 hidden w-[3px] rounded-full bg-accent md:block" aria-hidden="true" />}
                <c.icon className="size-[18px] shrink-0" strokeWidth={1.8} aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium whitespace-nowrap">{c.label}</span>
                  <span className="hidden truncate text-[12px] text-muted md:block">{c.hint}</span>
                </span>
                {st && (
                  <span className={cn("size-2 shrink-0 rounded-full", st === "ok" ? "bg-ok" : "bg-warn")} title={st === "ok" ? "Connected" : "Needs setup"}>
                    <span className="sr-only">{st === "ok" ? "Connected" : "Needs setup"}</span>
                  </span>
                )}
              </Link>
            );
          })}
          {shown.length === 0 && <p className="px-3 py-2 text-sm text-muted">No settings match &ldquo;{q}&rdquo;.</p>}
        </nav>
      </aside>
      <div className="min-w-0 flex-1">
        <div className="mx-auto w-full max-w-[880px] p-4 md:p-6">{children}</div>
      </div>
    </div>
  );
}

/** Section heading used by every settings page. */
export function SettingsHeader({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 className="text-page font-semibold text-ink">{title}</h2>
        <p className="mt-1 max-w-prose text-sm text-muted">{description}</p>
      </div>
      {action}
    </div>
  );
}

export function SettingsCard({ title, children, footer, className }: { title?: string; children: ReactNode; footer?: ReactNode; className?: string }) {
  return (
    <section className={cn("rounded-card border border-border bg-surface shadow-card", className)}>
      {title && <h3 className="border-b border-divider px-5 py-3.5 text-section font-semibold text-ink">{title}</h3>}
      <div className="p-5">{children}</div>
      {footer && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-divider bg-bg/60 px-5 py-3">{footer}</div>}
    </section>
  );
}
