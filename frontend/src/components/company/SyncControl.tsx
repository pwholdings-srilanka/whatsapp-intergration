"use client";

import { RefreshCw } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatDateTime, formatRelative } from "@/lib/format";
import type { AppStatus, SyncCounts, SyncStatus } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";

const POLL_MS = 2000;
const NEVER: SyncStatus = {
  state: "never",
  jobId: null,
  startedAt: null,
  finishedAt: null,
  lastSyncedAt: null,
  lastError: null,
  counts: null,
  auto: true,
  needsReconnect: false,
};
const active = (s: SyncStatus) => s.state === "queued" || s.state === "running";

function summary(c: SyncCounts | null): string {
  if (!c) return "Sync finished.";
  const parts = [
    c.added && `${c.added} new`,
    c.updated && `${c.updated} updated`,
    c.removed && `${c.removed} removed`,
  ].filter(Boolean);
  const phones = c.phoneMissing + c.phoneInvalid;
  const base = parts.length ? `Sync finished: ${parts.join(", ")}.` : "Sync finished. No changes in Zoho Books.";
  return phones ? `${base} ${phones} invoice${phones === 1 ? "" : "s"} without a usable WhatsApp number.` : base;
}

/**
 * The company's sync state, shared by the top-bar button and the error banner.
 * Polls while a sync is queued or running; re-reads the shell status when it ends.
 */
export function useSync(status: AppStatus | null, refreshStatus: () => void) {
  const toast = useToast();
  const initial = status?.sync ?? NEVER;
  const [sync, setSync] = useState<SyncStatus>(initial);
  const [starting, setStarting] = useState(false);
  const watching = useRef(false);

  // The shell re-read the status (after a settings change, or a finished sync): adopt it.
  const [seen, setSeen] = useState(initial);
  if (seen !== initial) {
    setSeen(initial);
    setSync(initial);
  }

  const running = active(sync);
  useEffect(() => {
    if (!running) return;
    watching.current = true;
    const t = setInterval(() => {
      api<{ sync: SyncStatus }>("/app/sync/status")
        .then((r) => setSync(r.sync))
        .catch(() => {});
    }, POLL_MS);
    return () => clearInterval(t);
  }, [running]);

  // A sync this page watched has ended: say how it went.
  useEffect(() => {
    if (running || !watching.current) return;
    watching.current = false;
    if (sync.state === "error") toast.show(sync.lastError ?? "The sync failed.", { tone: "error" });
    else if (sync.state === "done") toast.show(summary(sync.counts), { tone: "success" });
    refreshStatus();
  }, [running, sync, toast, refreshStatus]);

  const start = useCallback(async () => {
    setStarting(true);
    try {
      const r = await api<{ sync: SyncStatus; alreadyRunning: boolean }>("/app/sync", { method: "POST", body: {} });
      setSync(r.sync);
      if (r.alreadyRunning) toast.show("A sync is already running.", { tone: "info" });
    } catch (err) {
      toast.show(err instanceof ApiError ? err.message : "Couldn't start the sync. Try again.", { tone: "error" });
    } finally {
      setStarting(false);
    }
  }, [toast]);

  return { sync, running: running || starting, start, connected: !!status?.zoho.connected, needsReconnect: !!status?.zoho.needsReconnect };
}

type SyncApi = ReturnType<typeof useSync>;

/** Re-renders every 30 s so "5 min ago" stays true. */
function useNow(ms = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Top bar: "Last synced 5 min ago" + Sync now. Hidden until Zoho Books is connected. */
export function SyncButton({ s }: { s: SyncApi }) {
  const now = useNow();
  if (!s.connected) return null;
  const last = s.sync.lastSyncedAt;
  const label = s.running
    ? s.sync.state === "queued"
      ? "Waiting to sync…"
      : "Syncing invoices…"
    : last
      ? `Last synced ${formatRelative(last, now).toLowerCase()}`
      : "Not synced yet";

  return (
    <div className="flex items-center gap-2.5">
      <span
        className={cn("hidden text-[13px] lg:inline", s.sync.state === "error" && !s.running ? "text-bad" : "text-muted")}
        title={last ? `Last synced ${formatDateTime(last)}` : undefined}
        aria-live="polite"
      >
        {!s.running && s.sync.state === "error" ? "Last sync failed" : label}
      </span>
      <Button
        size="sm"
        onClick={() => void s.start()}
        disabled={s.running || s.needsReconnect}
        title={s.needsReconnect ? "Connect Zoho Books again first" : "Bring in new and changed invoices from Zoho Books"}
        icon={<RefreshCw className={cn("size-4", s.running && "animate-spin motion-reduce:animate-none")} strokeWidth={1.8} aria-hidden="true" />}
      >
        <span className="hidden sm:inline">{s.running ? "Syncing…" : "Sync now"}</span>
        <span className="sr-only sm:hidden">{s.running ? "Syncing" : "Sync now"}</span>
      </Button>
    </div>
  );
}

/** Below the top bar when the last sync failed, with what to do about it. */
export function SyncBanner({ s }: { s: SyncApi }) {
  if (!s.connected || s.running) return null;
  if (s.needsReconnect) {
    return (
      <div className="px-4 pt-4 md:px-6">
        <Alert
          tone="bad"
          action={
            <Link href="/app/settings/zoho" className="shrink-0 text-sm font-medium text-accent hover:underline">
              Reconnect Zoho Books
            </Link>
          }
        >
          <strong className="font-semibold text-ink">Invoices can&apos;t sync.</strong> Zoho Books rejected the portal&apos;s
          connection (it was revoked or expired). Connect Zoho Books again to continue.
        </Alert>
      </div>
    );
  }
  if (s.sync.state !== "error") return null;
  return (
    <div className="px-4 pt-4 md:px-6">
      <Alert
        tone="bad"
        action={
          <button type="button" onClick={() => void s.start()} className="shrink-0 text-sm font-medium text-accent hover:underline">
            Try again
          </button>
        }
      >
        <strong className="font-semibold text-ink">The last sync failed.</strong> {s.sync.lastError}
        {s.sync.finishedAt && <span className="text-muted"> ({formatRelative(s.sync.finishedAt).toLowerCase()})</span>}
      </Alert>
    </div>
  );
}
