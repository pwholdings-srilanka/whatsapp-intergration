"use client";

import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { ApiError, api } from "@/lib/api";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";

/**
 * Shown when Zoho Books was connected before the portal asked for quotations, sales orders,
 * purchase orders and payments. Reconnecting opens Zoho's consent page with the full scope list;
 * invoices keep working until then.
 */
export function ReconnectZohoBanner({ className }: { className?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api<{ url: string }>("/app/settings/zoho/connect", { body: {} });
      window.location.assign(url);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't start the connection.");
      setBusy(false);
    }
  };

  return (
    <Alert tone="warn" className={className}>
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 basis-64">
          <strong className="font-semibold">Reconnect Zoho Books</strong> to enable quotations, sales orders, purchase orders and payments. Invoices keep
          working until then.
        </p>
        <Button size="sm" variant="primary" loading={busy} icon={<RefreshCw className="size-4" strokeWidth={1.8} />} onClick={reconnect}>
          Reconnect
        </Button>
      </div>
      {error && <p className="mt-2 text-[13px] text-bad">{error}</p>}
    </Alert>
  );
}
