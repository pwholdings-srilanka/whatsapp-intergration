"use client";

import { Building2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { clearPageCache } from "@/lib/pageCache";
import type { CompanyOrg, RelatedZohoOrg } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { handleCompanyAuthError, useCompany } from "../CompanyContext";
import { SettingsCard } from "./SettingsLayout";

type Related = { orgs: RelatedZohoOrg[]; room: number };

/**
 * The other organizations of the Zoho account this organization is connected with. The company
 * ticks the ones it wants and they are added already connected (same authorization): no
 * Organization ID to type and no second sign-in to Zoho. Hidden when there are none.
 */
export function RelatedOrgsCard() {
  const router = useRouter();
  const toast = useToast();
  const { status, refreshStatus } = useCompany();
  const headingId = useId();
  const [data, setData] = useState<Related | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const ctrl = new AbortController();
    api<Related>("/app/settings/zoho/related", { signal: ctrl.signal })
      .then(setData)
      .catch((err) => {
        // Optional extra: on any other error the card simply stays hidden.
        if ((err as Error).name !== "AbortError") handleCompanyAuthError(err, router);
      });
    return () => ctrl.abort();
  }, [router, status.org.id]);

  if (!data || data.orgs.length === 0) return null;

  const full = picked.size >= data.room;
  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else if (n.size < data.room) n.add(id);
      return n;
    });
  const allPicked = picked.size === Math.min(data.orgs.length, data.room);

  const add = async () => {
    setBusy(true);
    try {
      const r = await api<{ added: number; orgs: CompanyOrg[] }>("/app/settings/zoho/related", { body: { zohoOrgIds: [...picked] } });
      setData({ orgs: data.orgs.filter((o) => !picked.has(o.zohoOrgId)), room: Math.max(0, data.room - r.added) });
      setPicked(new Set());
      clearPageCache();
      refreshStatus();
      toast.show(
        `${r.added} organization${r.added === 1 ? "" : "s"} added and syncing. Switch to ${r.added === 1 ? "it" : "them"} from the organization menu at the top.`,
        { tone: "success" },
      );
    } catch (err) {
      if (!handleCompanyAuthError(err, router)) toast.show(err instanceof ApiError ? err.message : "Couldn't add the organizations.", { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsCard
      title="More organizations in this Zoho account"
      footer={
        <>
          {picked.size > 0 && (
            <span className="mr-auto text-[13px] text-muted">
              {picked.size} selected
            </span>
          )}
          <Button variant="primary" onClick={add} loading={busy} disabled={picked.size === 0 || data.room === 0}>
            {picked.size > 1 ? `Add ${picked.size} organizations` : "Add organization"}
          </Button>
        </>
      }
    >
      <p className="mb-4 max-w-prose text-sm text-text-2">
        Your Zoho Books account also has these organizations. Add the ones you want: they connect with the same sign-in, sync on their own, and get their own
        invoices, documents and message templates. WhatsApp stays shared.
      </p>
      {data.room === 0 ? (
        <p className="mb-3 text-[13px] text-bad">You have the most organizations allowed. Ask your administrator to remove one first.</p>
      ) : (
        data.orgs.length > data.room && (
          <p className="mb-3 text-[13px] text-muted">
            You can add {data.room} more organization{data.room === 1 ? "" : "s"}.
          </p>
        )
      )}
      <fieldset aria-labelledby={headingId}>
        <legend id={headingId} className="sr-only">
          Organizations to add
        </legend>
        {data.orgs.length > 1 && data.room > 0 && (
          <label className="mb-2 flex w-fit cursor-pointer items-center gap-2 text-[13px] font-medium text-accent">
            <input
              type="checkbox"
              checked={allPicked}
              onChange={() => setPicked(allPicked ? new Set() : new Set(data.orgs.slice(0, data.room).map((o) => o.zohoOrgId)))}
              className="size-4 accent-[var(--accent)]"
            />
            Select all
          </label>
        )}
        <ul className="divide-y divide-divider rounded border border-border">
          {data.orgs.map((o) => {
            const on = picked.has(o.zohoOrgId);
            const disabled = data.room === 0 || (!on && full);
            return (
              <li key={o.zohoOrgId}>
                <label className={`flex items-center gap-3 px-4 py-3 ${disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-bg"}`}>
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={disabled}
                    onChange={() => toggle(o.zohoOrgId)}
                    className="size-4 shrink-0 accent-[var(--accent)]"
                  />
                  <span className="flex size-8 shrink-0 items-center justify-center rounded bg-accent/10 text-accent" aria-hidden="true">
                    <Building2 className="size-4" strokeWidth={1.8} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-ink">{o.name}</span>
                    <span className="num block text-[13px] text-muted">
                      ID {o.zohoOrgId}
                      {o.currencyCode && <> · {o.currencyCode}</>}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      </fieldset>
    </SettingsCard>
  );
}
