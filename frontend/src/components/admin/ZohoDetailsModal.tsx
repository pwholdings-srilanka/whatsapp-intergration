"use client";

import { ExternalLink, Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { ApiError, api } from "@/lib/api";
import { ZOHO_DCS, type AdminOrgList, type AdminZohoOrg, type CompanyDetail, type ZohoDc } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { CopyButton } from "@/components/ui/CopyButton";
import { Field, Input } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";

export type SaveResult = AdminOrgList & { company: CompanyDetail; org: AdminZohoOrg; reconnectNeeded?: boolean };

type Form = { dc: ZohoDc; clientId: string; clientSecret: string; orgId: string };
type FieldName = keyof Form;

const selectCls =
  "h-9 w-full rounded border border-border bg-surface px-3 text-sm text-text transition-colors " +
  "hover:border-border-strong focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20";

function validate(f: Form, hasSecret: boolean): Partial<Record<FieldName, string>> {
  const e: Partial<Record<FieldName, string>> = {};
  if (!f.clientId.trim()) e.clientId = "Enter the Client ID.";
  if (!hasSecret && !f.clientSecret.trim()) e.clientSecret = "Enter the Client Secret.";
  if (!/^\d{1,30}$/.test(f.orgId.trim())) e.orgId = "Enter the Organization ID (numbers only).";
  return e;
}

/**
 * Admin adds an organization (or edits one) with its Zoho API details.
 * The company connects it later from its own portal.
 */
export function ZohoDetailsModal({
  company,
  current,
  redirectUri,
  onClose,
  onSaved,
}: {
  company: CompanyDetail;
  /** The organization being edited; null to add a new one. */
  current: AdminZohoOrg | null;
  redirectUri: string;
  onClose: () => void;
  onSaved: (r: SaveResult) => void;
}) {
  const [form, setForm] = useState<Form>({
    dc: current?.dc ?? "com",
    clientId: current?.clientId ?? "",
    clientSecret: "",
    orgId: current?.orgId ?? "",
  });
  const hasSecret = Boolean(current?.clientSecret);
  const [showSecret, setShowSecret] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [serverField, setServerField] = useState<{ field: FieldName; message: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const errors = submitted ? validate(form, hasSecret) : {};
  const fieldError = (f: FieldName) => errors[f] ?? (serverField?.field === f ? serverField.message : null);
  const set = (f: FieldName) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    setForm((s) => ({ ...s, [f]: e.target.value }));
    if (serverField?.field === f) setServerField(null);
  };
  const dc = ZOHO_DCS.find((d) => d.value === form.dc)!;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    if (Object.keys(validate(form, hasSecret)).length) return;
    setBusy(true);
    setError(null);
    try {
      const base = `/admin/companies/${company.id}/orgs`;
      const r = await api<SaveResult>(current ? `${base}/${current.id}` : base, {
        method: current ? "PUT" : "POST",
        body: { dc: form.dc, clientId: form.clientId.trim(), clientSecret: form.clientSecret.trim(), orgId: form.orgId.trim() },
      });
      onSaved(r);
    } catch (err) {
      if (err instanceof ApiError && err.field && ["dc", "clientId", "clientSecret", "orgId"].includes(err.field)) {
        setServerField({ field: err.field as FieldName, message: err.message });
      } else {
        setError(err instanceof ApiError ? err.message : "Couldn't save the organization.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      locked={busy}
      size="lg"
      title={current ? `Edit ${current.name}` : "Add organization"}
      description={`${company.name} opens this organization after signing in and connects Zoho Books with these details.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="zoho-details-form" loading={busy}>
            {current ? "Save details" : "Add organization"}
          </Button>
        </>
      }
    >
      <details className="mb-5 rounded border border-border bg-bg/60 px-4 py-3 text-[13px] text-text-2" open={!current?.configured}>
        <summary className="cursor-pointer font-medium text-ink">Where to find these</summary>
        <ol className="mt-3 list-decimal space-y-2 pl-5">
          <li>
            Open{" "}
            <a href={dc.console} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-accent hover:underline">
              Zoho API Console <ExternalLink className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
              <span className="sr-only">(opens in a new tab)</span>
            </a>{" "}
            and choose <strong>Add Client → Server-based Applications</strong>.
          </li>
          <li>
            Enter any client name, use this portal&apos;s address as the Homepage URL, and set the <strong>Authorized Redirect URI</strong> to:
            <span className="mt-2 flex flex-wrap items-center gap-2">
              <code className="break-all rounded bg-surface px-2 py-1 text-[12px] text-ink ring-1 ring-border">{redirectUri}</code>
              <CopyButton value={redirectUri} label="Copy" size="sm" />
            </span>
          </li>
          <li>
            Select <strong>Create</strong>, then copy the <strong>Client ID</strong> and <strong>Client Secret</strong>.
          </li>
          <li>
            Find the <strong>Organization ID</strong> in Zoho Books → Settings → Organization Profile.
          </li>
        </ol>
      </details>

      {current?.connectedAt && (
        <Alert tone="warn" className="mb-4">
          This organization is connected. If you change these details, {company.name} has to connect it again.
        </Alert>
      )}
      {error && (
        <Alert tone="bad" className="mb-4">
          {error}
        </Alert>
      )}

      <form id="zoho-details-form" onSubmit={save} noValidate autoComplete="off" className="grid gap-4 sm:grid-cols-2">
        <Field label="Data center" required hint="Where the company's Zoho account lives, e.g. books.zoho.com → zoho.com." error={fieldError("dc")}>
          {({ id, describedBy, invalid }) => (
            <select id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} value={form.dc} onChange={set("dc")} className={selectCls}>
              {ZOHO_DCS.map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Organization ID" required error={fieldError("orgId")}>
          {({ id, describedBy, invalid }) => (
            <Input id={id} aria-describedby={describedBy} invalid={invalid} value={form.orgId} onChange={set("orgId")} inputMode="numeric" spellCheck={false} placeholder="e.g. 60012345678" className="num" />
          )}
        </Field>
        <Field label="Client ID" required error={fieldError("clientId")}>
          {({ id, describedBy, invalid }) => (
            <Input id={id} aria-describedby={describedBy} invalid={invalid} value={form.clientId} onChange={set("clientId")} spellCheck={false} placeholder="1000.XXXXXXXXXX" />
          )}
        </Field>
        <Field
          label="Client Secret"
          required={!hasSecret}
          hint={hasSecret ? `Saved (${current?.clientSecret}). Leave blank to keep it.` : "Stored encrypted. Never shown again."}
          error={fieldError("clientSecret")}
        >
          {({ id, describedBy, invalid }) => (
            <div className="relative">
              <Input
                id={id}
                aria-describedby={describedBy}
                invalid={invalid}
                type={showSecret ? "text" : "password"}
                value={form.clientSecret}
                onChange={set("clientSecret")}
                spellCheck={false}
                autoComplete="off"
                placeholder={hasSecret ? "Leave blank to keep" : undefined}
                className="pr-10"
              />
              <button
                type="button"
                onClick={() => setShowSecret((s) => !s)}
                aria-label={showSecret ? "Hide Client Secret" : "Show Client Secret"}
                title={showSecret ? "Hide" : "Show"}
                className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-muted hover:text-ink"
              >
                {showSecret ? <EyeOff className="size-4" strokeWidth={1.8} /> : <Eye className="size-4" strokeWidth={1.8} />}
              </button>
            </div>
          )}
        </Field>
      </form>
    </Modal>
  );
}
