"use client";

import { FileText } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ApiError, api } from "@/lib/api";
import type { ZohoTemplateChoice } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { useToast } from "@/components/ui/Toast";
import { handleCompanyAuthError, useCompany } from "../CompanyContext";
import { ZohoConnectCard } from "../ZohoConnectCard";
import { RelatedOrgsCard } from "./RelatedOrgsCard";
import { SettingsCard, SettingsHeader } from "./SettingsLayout";

/** Zoho Books connection. The API details come from the administrator; the company connects with one click. */
export function ZohoSettings() {
  const router = useRouter();
  const outcome = useSearchParams().get("zoho");
  const { status, refreshStatus } = useCompany();
  return (
    <>
      <SettingsHeader
        title="Zoho Books"
        description={`Connect ${status.org.name} so the portal can read its invoices and customers' mobile numbers, and choose how its invoice PDF looks. Each organization connects on its own.`}
      />
      <div className="flex flex-col gap-5">
        <ZohoConnectCard
          outcome={outcome}
          onDismissOutcome={() => router.replace("/app/settings/zoho", { scroll: false })}
          onChange={refreshStatus}
        />
        {status.zoho.connected && !status.zoho.needsReconnect && <RelatedOrgsCard key={status.org.id} />}
        {status.zoho.connected && <InvoiceTemplateCard />}
      </div>
    </>
  );
}

const KEEP = "";
const selectCls =
  "h-9 w-full rounded-md border border-border bg-surface px-3 text-sm text-ink focus:border-accent focus:ring-2 focus:ring-accent/20 focus:outline-none sm:max-w-sm";

/** Which Zoho Books invoice template (PDF layout) is attached to WhatsApp messages by default. */
function InvoiceTemplateCard() {
  const router = useRouter();
  const toast = useToast();
  const [data, setData] = useState<ZohoTemplateChoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [choice, setChoice] = useState(KEEP);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<ZohoTemplateChoice>("/app/settings/zoho/templates")
      .then((r) => {
        setError(null);
        setData(r);
        setChoice(r.selectedId ?? KEEP);
      })
      .catch((err) => {
        if (!handleCompanyAuthError(err, router)) setError(err instanceof ApiError ? err.message : "Couldn't load your Zoho Books invoice templates.");
      });
  }, [router, reload]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api<ZohoTemplateChoice>("/app/settings/zoho/template", { method: "PUT", body: { templateId: choice || null } });
      setData(r);
      setChoice(r.selectedId ?? KEEP);
      toast.show(r.selectedName ? `Invoices will use “${r.selectedName}”.` : "Invoices will use the template set in Zoho Books.", { tone: "success" });
    } catch (err) {
      if (!handleCompanyAuthError(err, router)) toast.show(err instanceof ApiError ? err.message : "Couldn't save the invoice template.", { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const dirty = data !== null && (data.selectedId ?? KEEP) !== choice;

  return (
    <SettingsCard
      title="Invoice PDF template"
      footer={
        data && (
          <Button variant="primary" type="submit" form="zoho-tpl-form" loading={busy} disabled={!dirty}>
            Save
          </Button>
        )
      }
    >
      {error ? (
        <Alert tone="bad" action={<Button size="sm" onClick={() => setReload((n) => n + 1)}>Retry</Button>}>
          {error}
        </Alert>
      ) : !data ? (
        <div className="space-y-2" aria-busy="true" aria-label="Loading invoice templates">
          <span className="block h-4 w-1/3 animate-pulse rounded bg-divider" />
          <span className="block h-9 w-full max-w-sm animate-pulse rounded bg-divider" />
        </div>
      ) : (
        <form id="zoho-tpl-form" onSubmit={save} className="flex flex-col gap-3">
          <Field
            label="Default template"
            hint="The layout of the PDF attached to WhatsApp messages. You can pick a different one when you send."
          >
            {({ id, describedBy }) => (
              <select id={id} aria-describedby={describedBy} value={choice} onChange={(e) => setChoice(e.target.value)} className={selectCls}>
                <option value={KEEP}>Use the template set on each invoice in Zoho Books</option>
                {data.templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {data.templates.length === 0 && <p className="text-[13px] text-muted">Your Zoho Books organization has no invoice templates yet.</p>}
          <p className="flex items-start gap-2 text-[13px] text-muted">
            <FileText className="mt-0.5 size-4 shrink-0" strokeWidth={1.8} aria-hidden="true" />
            <span>
              To use a template, the portal sets it on the invoice in Zoho Books just before downloading the PDF. Manage templates in Zoho Books → Settings →
              Templates.
            </span>
          </p>
        </form>
      )}
    </SettingsCard>
  );
}
