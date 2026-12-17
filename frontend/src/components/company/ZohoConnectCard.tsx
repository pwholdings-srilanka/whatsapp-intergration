"use client";

import { CheckCircle2, Link2, Unplug } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { formatDate } from "@/lib/format";
import type { CompanyZohoStatus } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { ReconnectZohoBanner } from "./ReconnectZohoBanner";

/** Messages for the `?zoho=` result the OAuth callback sends the browser back with. */
const OUTCOMES: Record<string, { tone: "ok" | "bad" | "warn"; text: string }> = {
  connected: { tone: "ok", text: "Zoho Books is connected." },
  denied: { tone: "warn", text: "You didn't allow access in Zoho. Select Connect again and choose Accept." },
  expired: { tone: "warn", text: "The connection request expired or was opened in another browser. Select Connect to try again." },
  invalid_code: { tone: "warn", text: "The Zoho authorization expired. Select Connect to try again." },
  org_not_found: {
    tone: "bad",
    text: "The Zoho account you signed in with doesn't have the organization your administrator set up. Sign in to Zoho with the account that owns it, or ask your administrator to check the Organization ID.",
  },
  not_configured: { tone: "bad", text: "Your administrator hasn't added the Zoho Books details yet. Contact them to finish setup." },
  invalid_client: { tone: "bad", text: "Zoho didn't accept this portal's details. Ask your administrator to check the Client ID and data center." },
  invalid_client_secret: { tone: "bad", text: "Zoho didn't accept this portal's details. Ask your administrator to check the Client Secret." },
  invalid_redirect_uri: { tone: "bad", text: "Zoho didn't accept this portal's Redirect URI. Ask your administrator to check it in Zoho API Console." },
  no_access: { tone: "bad", text: "Zoho Books refused access. Select Connect again and allow all requested permissions." },
  failed: { tone: "bad", text: "Couldn't connect to Zoho Books. Try again in a moment." },
};

export function ZohoConnectCard({
  outcome,
  onDismissOutcome,
  onChange,
}: {
  outcome: string | null;
  onDismissOutcome: () => void;
  /** Called after a disconnect so the header status can refresh. */
  onChange?: () => void;
}) {
  const [zoho, setZoho] = useState<CompanyZohoStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"connect" | "disconnect" | null>(null);
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    api<{ zoho: CompanyZohoStatus }>("/app/settings/zoho")
      .then((r) => setZoho(r.zoho))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Couldn't load your Zoho Books connection."));
  }, []);

  const connect = async () => {
    setBusy("connect");
    setError(null);
    onDismissOutcome();
    try {
      const { url } = await api<{ url: string }>("/app/settings/zoho/connect", { body: {} });
      window.location.assign(url); // Zoho's consent page; Zoho sends the browser back here
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't start the connection.");
      setBusy(null);
    }
  };

  const disconnect = async () => {
    setBusy("disconnect");
    try {
      setZoho((await api<{ zoho: CompanyZohoStatus }>("/app/settings/zoho/disconnect", { body: {} })).zoho);
      onDismissOutcome();
      onChange?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't disconnect.");
    } finally {
      setBusy(null);
      setConfirm(false);
    }
  };

  const message = outcome ? (OUTCOMES[outcome] ?? OUTCOMES.failed!) : null;
  // A success message is only worth showing if the status agrees.
  const showMessage = message && !(outcome === "connected" && !zoho?.connected);

  return (
    <section aria-labelledby="zoho-title" className="rounded-card border border-border bg-surface p-5 shadow-card">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 id="zoho-title" className="text-section font-semibold text-ink">
          Zoho Books
        </h2>
        {zoho && (zoho.connected ? <StatusBadge tone="ok">Connected</StatusBadge> : <StatusBadge tone="draft">Not connected</StatusBadge>)}
      </div>

      {showMessage && message.tone !== "ok" && (
        <Alert tone={message.tone} className="mb-4">
          {message.text}
        </Alert>
      )}
      {error && (
        <Alert tone="bad" className="mb-4">
          {error}
        </Alert>
      )}

      {!zoho ? (
        !error && (
          <div className="space-y-2" aria-busy="true" aria-label="Loading Zoho Books connection">
            <span className="block h-4 w-2/3 animate-pulse rounded bg-divider" />
            <span className="block h-4 w-1/2 animate-pulse rounded bg-divider" />
          </div>
        )
      ) : zoho.connected ? (
        <>
        {zoho.missingDocScopes && <ReconnectZohoBanner className="mb-4" />}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <p className="flex items-start gap-2 text-sm text-text-2">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-ok" strokeWidth={1.8} aria-hidden="true" />
            <span>
              Connected to <strong className="text-ink">{zoho.orgName}</strong> <span className="num text-muted">({zoho.orgId})</span>
              {zoho.connectedAt && <span className="text-muted"> since {formatDate(zoho.connectedAt)}</span>}. The portal can read your invoices, customers
              and the other documents you turn on.
            </span>
          </p>
          <Button size="sm" variant="dangerGhost" icon={<Unplug className="size-4" strokeWidth={1.8} />} onClick={() => setConfirm(true)}>
            Disconnect
          </Button>
        </div>
        </>
      ) : !zoho.configured ? (
        <p className="text-sm text-text-2">Your administrator is setting up Zoho Books for your account. You can connect once they&apos;re done.</p>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-4">
          <p className="max-w-prose text-sm text-text-2">
            Connect your Zoho Books organization <span className="num text-muted">({zoho.orgId})</span>. You&apos;ll sign in to Zoho and approve access to read
            invoices, quotations, sales orders, purchase orders, payments, contacts and settings, and to set which PDF template an invoice uses.
          </p>
          <Button variant="primary" loading={busy === "connect"} icon={<Link2 className="size-4" strokeWidth={1.8} />} onClick={connect}>
            Connect Zoho Books
          </Button>
        </div>
      )}

      <ConfirmDialog
        open={confirm}
        title="Disconnect Zoho Books?"
        confirmLabel="Disconnect"
        danger
        loading={busy === "disconnect"}
        onCancel={() => setConfirm(false)}
        onConfirm={disconnect}
      >
        The portal stops reading invoices from Zoho Books until you connect again.
      </ConfirmDialog>
    </section>
  );
}
