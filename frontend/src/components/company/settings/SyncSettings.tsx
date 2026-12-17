"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ApiError, api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/format";
import type { DocType, DocumentSettings, DocumentTypeSettings, InvoiceStatusFilter, SyncSettings as Sync } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { useToast } from "@/components/ui/Toast";
import { handleCompanyAuthError, useCompany } from "../CompanyContext";
import { ReconnectZohoBanner } from "../ReconnectZohoBanner";
import { SettingsCard, SettingsHeader } from "./SettingsLayout";
import { SettingsSkeleton } from "./WhatsAppSettings";

const INVOICE_STATUSES: { value: InvoiceStatusFilter; label: string }[] = [
  { value: "sent", label: "Sent" },
  { value: "overdue", label: "Overdue" },
  { value: "partially_paid", label: "Partially paid" },
  { value: "unpaid", label: "Unpaid" },
  { value: "paid", label: "Paid" },
  { value: "draft", label: "Draft" },
];

/** Countries offered for local phone numbers; LK first. The server validates any ISO code. */
const COUNTRIES = ["LK", "IN", "MV", "AE", "SA", "QA", "KW", "OM", "BH", "SG", "MY", "AU", "NZ", "GB", "US", "CA", "PK", "BD", "NP"];

type DocForm = Record<DocType, { enabled: boolean; statuses: string[] }>;
type Form = { auto: boolean; defaultCountry: string; invoiceStatuses: InvoiceStatusFilter[]; docs: DocForm };
/** Where a validation message belongs: the invoices card, a document card, or the page. */
type FormError = { at?: "invoice" | DocType; text: string };

const toDocForm = (s: DocumentSettings): DocForm =>
  Object.fromEntries(s.types.map((t) => [t.type, { enabled: t.enabled, statuses: t.statuses }])) as DocForm;

/**
 * Settings → Sync: everything that comes in from Zoho Books for this organization, in one place.
 * When (automatic sync, phone country), then what: invoices and every document type with its statuses.
 */
export function SyncSettings() {
  const router = useRouter();
  const toast = useToast();
  const { status, refreshStatus } = useCompany();
  const [sync, setSync] = useState<Sync | null>(null);
  const [docs, setDocs] = useState<DocumentSettings | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState<FormError | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [applyAll, setApplyAll] = useState(false);
  const names = useMemo(() => new Intl.DisplayNames(["en"], { type: "region" }), []);
  const others = status.orgs.length - 1;

  useEffect(() => {
    Promise.all([api<{ sync: Sync }>("/app/settings/sync"), api<DocumentSettings>("/app/settings/documents")])
      .then(([s, d]) => {
        setSync(s.sync);
        setDocs(d);
        setForm({ auto: s.sync.auto, defaultCountry: s.sync.defaultCountry, invoiceStatuses: s.sync.statuses, docs: toDocForm(d) });
      })
      .catch((err) => {
        if (!handleCompanyAuthError(err, router)) setLoadError(err instanceof ApiError ? err.message : "Couldn't load your sync settings.");
      });
  }, [router]);

  if (loadError) return <Alert tone="bad">{loadError}</Alert>;
  if (!sync || !docs || !form) return <SettingsSkeleton />;

  const setDoc = (t: DocType, patch: Partial<DocForm[DocType]>) =>
    setForm((f) => (f ? { ...f, docs: { ...f.docs, [t]: { ...f.docs[t], ...patch } } } : f));
  const toggleInvoice = (s: string) =>
    setForm((f) =>
      f ? { ...f, invoiceStatuses: f.invoiceStatuses.includes(s as InvoiceStatusFilter) ? f.invoiceStatuses.filter((x) => x !== s) : [...f.invoiceStatuses, s as InvoiceStatusFilter] } : f,
    );

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.invoiceStatuses.length) return setError({ at: "invoice", text: "Choose at least one invoice status." });
    const empty = docs.types.find((t) => form.docs[t.type].enabled && t.statusOptions.length && !form.docs[t.type].statuses.length);
    if (empty) return setError({ at: empty.type, text: `Choose at least one status for ${empty.plural.toLowerCase()}.` });
    setBusy(true);
    setError(null);
    try {
      const s = await api<{ sync: Sync }>("/app/settings/sync", {
        method: "PUT",
        body: { auto: form.auto, statuses: form.invoiceStatuses, defaultCountry: form.defaultCountry },
      });
      setSync(s.sync);
      const d = await api<DocumentSettings>("/app/settings/documents", { method: "PUT", body: form.docs });
      setDocs(d);
      setForm((f) => (f ? { ...f, docs: toDocForm(d) } : f));
      let updated = 0;
      if (applyAll && others > 0) {
        try {
          updated = (await api<{ updated: number }>("/app/settings/documents/apply-all", { body: {} })).updated;
          setApplyAll(false);
        } catch (err) {
          refreshStatus();
          if (!handleCompanyAuthError(err, router)) {
            toast.show(err instanceof ApiError ? err.message : "Saved here, but couldn't copy the settings to your other organizations. Try again.", {
              tone: "error",
            });
          }
          return;
        }
      }
      refreshStatus();
      toast.show(
        updated
          ? `Sync settings saved for this and ${updated} other organization${updated === 1 ? "" : "s"}. They sync on their own.`
          : "Sync settings saved.",
        { tone: "success" },
      );
    } catch (err) {
      if (!handleCompanyAuthError(err, router)) setError({ text: err instanceof ApiError ? err.message : "Couldn't save the sync settings." });
    } finally {
      setBusy(false);
    }
  };

  const countries = COUNTRIES.includes(form.defaultCountry) ? COUNTRIES : [form.defaultCountry, ...COUNTRIES];
  const invoiceSummary = sync.lastSyncedAt ? `Sent to customers · Last synced ${formatDateTime(sync.lastSyncedAt)}` : "Sent to customers · Syncs at the next sync";

  return (
    <>
      <SettingsHeader
        title="Sync"
        description="Choose what comes in from Zoho Books for this organization, and when. Only the documents you turn on appear in the sidebar."
      />
      {status.zoho.connected && status.zoho.missingDocScopes && <ReconnectZohoBanner className="mb-5" />}
      {!docs.zohoConnected && (
        <Alert tone="info" className="mb-5">
          Connect Zoho Books first. You can choose what to sync now; it comes in once Zoho Books is connected.
        </Alert>
      )}
      {sync.lastSyncError && (
        <Alert tone="bad" className="mb-5">
          The last invoice sync failed: {sync.lastSyncError}
        </Alert>
      )}
      {error && !error.at && (
        <Alert tone="bad" className="mb-5">
          {error.text}
        </Alert>
      )}

      <form onSubmit={save} noValidate className="flex flex-col gap-4">
        <SettingsCard title="When to sync">
          <div className="flex flex-col gap-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <p id="auto-label" className="text-sm font-medium text-ink">
                  Automatic sync
                </p>
                <p id="auto-hint" className="mt-0.5 text-[13px] text-muted">
                  {form.auto
                    ? "Bring in new and changed invoices and documents every 30 minutes. You can always select Sync now."
                    : "Off: this organization syncs only when you select Sync now at the top. Fewer Zoho Books API calls."}
                </p>
              </div>
              <Switch on={form.auto} labelledBy="auto-label" describedBy="auto-hint" onToggle={() => setForm({ ...form, auto: !form.auto })} />
            </div>

            <Field
              label="Default country for phone numbers"
              hint={`Numbers without a country code (e.g. 077 123 4567) are read as this country.${others > 0 ? " Applies to all your organizations." : ""}`}
              className="max-w-sm"
            >
              {({ id, describedBy }) => (
                <select
                  id={id}
                  aria-describedby={describedBy}
                  value={form.defaultCountry}
                  onChange={(e) => setForm({ ...form, defaultCountry: e.target.value })}
                  className="h-9 w-full rounded border border-border bg-surface px-3 text-sm text-text hover:border-border-strong focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
                >
                  {countries.map((c) => (
                    <option key={c} value={c}>
                      {names.of(c) ?? c} ({c})
                    </option>
                  ))}
                </select>
              )}
            </Field>
          </div>
        </SettingsCard>

        <div className="mt-2">
          <h3 className="text-section font-semibold text-ink">What to sync</h3>
          <p className="mt-0.5 text-[13px] text-muted">Each kind keeps its own statuses. Turning one off stops its sync and hides it from the sidebar.</p>
        </div>

        <SyncCard id="sync-invoice" title="Invoices" summary={invoiceSummary} control={<span className="rounded-full bg-bg px-2.5 py-1 text-[12px] font-medium text-text-2">Always on</span>}>
          <StatusChips
            legend="Sync invoices that are"
            options={INVOICE_STATUSES}
            selected={form.invoiceStatuses}
            onToggle={toggleInvoice}
            hint="Unpaid covers every open invoice. Paid is rarely needed."
            error={error?.at === "invoice" ? error.text : null}
          />
        </SyncCard>

        {docs.types.map((t) => (
          <DocumentCard key={t.type} t={t} value={form.docs[t.type]} onChange={(patch) => setDoc(t.type, patch)} error={error?.at === t.type ? error.text : null} />
        ))}

        <div className="flex flex-wrap items-center justify-end gap-x-5 gap-y-3">
          {others > 0 && (
            <label className="mr-auto flex cursor-pointer items-start gap-2.5 text-sm text-text-2">
              <input
                type="checkbox"
                checked={applyAll}
                onChange={(e) => setApplyAll(e.target.checked)}
                className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]"
                aria-describedby="sync-apply-all-hint"
              />
              <span>
                <span className="font-medium text-ink">
                  Also apply to my other {others} organization{others === 1 ? "" : "s"}
                </span>
                <span id="sync-apply-all-hint" className="block text-[13px] text-muted">
                  Same automatic sync, invoice statuses and documents. Each keeps its own data and sync.
                </span>
              </span>
            </label>
          )}
          <Button variant="primary" type="submit" loading={busy}>
            {applyAll && others > 0 ? "Save for all organizations" : "Save"}
          </Button>
        </div>
      </form>
    </>
  );
}

function Switch({ on, labelledBy, describedBy, onToggle }: { on: boolean; labelledBy: string; describedBy: string; onToggle: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      onClick={onToggle}
      className={cn("relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors", on ? "bg-accent" : "bg-border-strong")}
    >
      <span className={cn("inline-block size-5 rounded-full bg-white shadow transition-transform motion-reduce:transition-none", on ? "translate-x-[22px]" : "translate-x-0.5")} />
    </button>
  );
}

/** One kind of Zoho record: title, a one-line summary, its control (switch or badge) and its options. */
function SyncCard({ id, title, summary, control, children }: { id: string; title: string; summary: string; control: ReactNode; children?: ReactNode }) {
  return (
    <section aria-labelledby={`${id}-title`} className="rounded-card border border-border bg-surface p-5 shadow-card">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 basis-60">
          <h3 id={`${id}-title`} className="text-section font-semibold text-ink">
            {title}
          </h3>
          <p id={`${id}-hint`} className="mt-0.5 text-[13px] text-muted">
            {summary}
          </p>
        </div>
        {control}
      </div>
      {children}
    </section>
  );
}

function StatusChips({
  legend,
  options,
  selected,
  onToggle,
  hint,
  error,
}: {
  legend: string;
  options: { value: string; label: string }[];
  selected: string[];
  onToggle: (value: string) => void;
  hint?: string;
  error: string | null;
}) {
  return (
    <fieldset className="mt-4">
      <legend className="text-sm font-medium text-ink">{legend}</legend>
      <div className="mt-2 flex flex-wrap gap-2">
        {options.map((s) => {
          const on = selected.includes(s.value);
          return (
            <label
              key={s.value}
              className={cn(
                "flex min-h-9 cursor-pointer items-center gap-2 rounded border px-3 py-1.5 text-sm transition-colors",
                on ? "border-accent bg-accent-soft/50 text-ink" : "border-border text-text-2 hover:bg-bg",
              )}
            >
              <input type="checkbox" checked={on} onChange={() => onToggle(s.value)} className="size-4 accent-[var(--accent)]" />
              {s.label}
            </label>
          );
        })}
      </div>
      {hint && <p className="mt-2 text-[12.5px] text-muted">{hint}</p>}
      {error && <p className="mt-2 text-[13px] text-bad">{error}</p>}
    </fieldset>
  );
}

function DocumentCard({
  t,
  value,
  onChange,
  error,
}: {
  t: DocumentTypeSettings;
  value: { enabled: boolean; statuses: string[] };
  onChange: (patch: Partial<{ enabled: boolean; statuses: string[] }>) => void;
  error: string | null;
}) {
  const id = `doc-${t.type}`;
  const toggle = (s: string) => onChange({ statuses: value.statuses.includes(s) ? value.statuses.filter((x) => x !== s) : [...value.statuses, s] });
  const sentTo = t.partyType === "vendor" ? "Sent to vendors" : "Sent to customers";
  const summary = !value.enabled
    ? `${sentTo} · Off: not synced`
    : t.lastSyncedAt
      ? `${sentTo} · Last synced ${formatDateTime(t.lastSyncedAt)} · ${t.count.toLocaleString("en")} ${t.count === 1 ? t.label.toLowerCase() : t.plural.toLowerCase()}`
      : `${sentTo} · Syncs at the next sync`;

  return (
    <SyncCard
      id={id}
      title={t.plural}
      summary={summary}
      control={<Switch on={value.enabled} labelledBy={`${id}-title`} describedBy={`${id}-hint`} onToggle={() => onChange({ enabled: !value.enabled })} />}
    >
      {value.enabled && t.enabled && t.needsReconnect && <p className="mt-3 text-[13px] text-warn">Needs Zoho Books to be reconnected before it can sync.</p>}
      {value.enabled && t.lastError && !t.needsReconnect && (
        <p className="mt-3 text-[13px] text-bad" role="status">
          The last sync failed: {t.lastError}
        </p>
      )}
      {value.enabled &&
        (t.statusOptions.length ? (
          <StatusChips legend={`Sync ${t.plural.toLowerCase()} that are`} options={t.statusOptions} selected={value.statuses} onToggle={toggle} error={error} />
        ) : (
          <p className="mt-3 text-[13px] text-muted">Every {t.label.toLowerCase()} is synced (payments have no draft state).</p>
        ))}
    </SyncCard>
  );
}
