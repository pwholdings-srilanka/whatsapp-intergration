"use client";

import { Plus, Star, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatRelative } from "@/lib/format";
import { MAX_BODY, renderTemplate, samplePreview, unknownPlaceholders, type TemplateKind } from "@/lib/messageTemplate";
import type { DocumentSettings, MessageTemplate } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { FilterChips } from "@/components/ui/FilterChips";
import { Field, Input } from "@/components/ui/Field";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { useToast } from "@/components/ui/Toast";
import { handleCompanyAuthError, useCompany } from "../CompanyContext";
import { MessageEditor } from "../MessageEditor";
import { WhatsAppPreview } from "../WhatsAppPreview";
import { SettingsCard, SettingsHeader } from "./SettingsLayout";
import { SettingsSkeleton } from "./WhatsAppSettings";

type Form = { name: string; body: string; isDefault: boolean };
type Sel = string | "new";
const MAX_TEMPLATES = 20;

const empty: Form = { name: "", body: "", isDefault: false };
const toForm = (t: MessageTemplate): Form => ({ name: t.name, body: t.body, isDefault: t.isDefault });
const same = (a: Form, b: Form) => a.name === b.name && a.body === b.body && a.isDefault === b.isDefault;

/** How each kind is named in sentences. */
const NOUN: Record<TemplateKind, string> = {
  invoice: "invoice",
  estimate: "quotation",
  salesorder: "sales order",
  purchaseorder: "purchase order",
  customerpayment: "receipt",
  vendorpayment: "payment advice",
};
const KINDS: readonly TemplateKind[] = ["invoice", "estimate", "salesorder", "purchaseorder", "customerpayment", "vendorpayment"];
const isKind = (v: string | null): v is TemplateKind => !!v && (KINDS as readonly string[]).includes(v);
const article = (noun: string) => (/^[aeiou]/.test(noun) ? "an" : "a");

/**
 * Settings → Message templates: one set of templates per document type. Invoices are always
 * there; other types appear once they are turned on in Settings → Sync. ?type=estimate
 * opens a type directly.
 */
export function MessageTemplates() {
  const router = useRouter();
  const params = useSearchParams();
  const asked = params.get("type");
  const [docs, setDocs] = useState<DocumentSettings | null>(null);
  const [kind, setKind] = useState<TemplateKind>(isKind(asked) ? asked : "invoice");
  const [dirty, setDirty] = useState(false);
  const [pendingKind, setPendingKind] = useState<TemplateKind | null>(null);

  useEffect(() => {
    api<DocumentSettings>("/app/settings/documents")
      .then(setDocs)
      .catch((err) => {
        // Invoices still work without this list.
        if (!handleCompanyAuthError(err, router)) setDocs(null);
      });
  }, [router]);

  const chips = [
    { value: "invoice" as TemplateKind, label: "Invoices" },
    ...(docs?.types ?? []).filter((t) => t.enabled || t.type === kind).map((t) => ({ value: t.type as TemplateKind, label: t.plural })),
  ];
  const anyOff = (docs?.types ?? []).some((t) => !t.enabled);

  const switchTo = (next: TemplateKind) => {
    setKind(next);
    setDirty(false);
    router.replace(next === "invoice" ? "/app/settings/templates" : `/app/settings/templates?type=${next}`, { scroll: false });
  };

  const tabs = (
    <div className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-2">
      <FilterChips chips={chips} value={kind} onChange={(v) => (v === kind ? null : dirty ? setPendingKind(v) : switchTo(v))} label="Document type" />
      {anyOff && (
        <p className="text-[13px] text-muted">
          More types:{" "}
          <Link href="/app/settings/sync" className="font-medium text-accent hover:underline">
            Settings → Sync
          </Link>
        </p>
      )}
    </div>
  );

  return (
    <>
      <TemplateEditor key={kind} kind={kind} tabs={tabs} onDirtyChange={setDirty} />
      <ConfirmDialog
        open={pendingKind !== null}
        title="Discard your changes?"
        confirmLabel="Discard"
        danger
        onCancel={() => setPendingKind(null)}
        onConfirm={() => {
          const next = pendingKind!;
          setPendingKind(null);
          switchTo(next);
        }}
      >
        Your changes to this template haven&apos;t been saved.
      </ConfirmDialog>
    </>
  );
}

function validate(f: Form, kind: TemplateKind): Partial<Record<"name" | "body", string>> {
  const e: Partial<Record<"name" | "body", string>> = {};
  if (!f.name.trim()) e.name = "Enter a name.";
  else if (f.name.trim().length > 60) e.name = "Use 60 characters or fewer.";
  const bad = unknownPlaceholders(f.body, kind);
  if (!f.body.trim()) e.body = "Enter the message text.";
  else if (f.body.length > MAX_BODY) e.body = `Use ${MAX_BODY.toLocaleString("en")} characters or fewer.`;
  else if (bad.length) e.body = `Unknown field ${bad.map((b) => `{${b}}`).join(", ")}. Use the Insert field buttons.`;
  return e;
}

function TemplateEditor({ kind, tabs, onDirtyChange }: { kind: TemplateKind; tabs: React.ReactNode; onDirtyChange: (dirty: boolean) => void }) {
  const router = useRouter();
  const toast = useToast();
  const noun = NOUN[kind];
  const { status } = useCompany();
  const [templates, setTemplates] = useState<MessageTemplate[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [sel, setSel] = useState<Sel | null>(null);
  const [form, setForm] = useState<Form>(empty);
  const [submitted, setSubmitted] = useState(false);
  const [serverError, setServerError] = useState<{ field: "name" | "body" | null; message: string } | null>(null);
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [pending, setPending] = useState<Sel | null>(null); // switch waiting for "discard changes?"
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    api<{ templates: MessageTemplate[] }>(`/app/templates?docType=${kind}`)
      .then((r) => {
        setLoadError(null);
        setTemplates(r.templates);
        const first = r.templates.find((t) => t.isDefault) ?? r.templates[0];
        if (first) {
          setSel(first.id);
          setForm(toForm(first));
        }
      })
      .catch((err) => {
        if (!handleCompanyAuthError(err, router)) setLoadError(err instanceof ApiError ? err.message : "Couldn't load your message templates.");
      });
  }, [router, reload, kind]);

  const current = templates?.find((t) => t.id === sel) ?? null;
  const saved = sel === "new" ? empty : current ? toForm(current) : empty;
  const dirty = !same(form, saved);
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  const sample = useMemo(() => samplePreview(kind, status.org.senderName, status.company.currency), [kind, status.org.senderName, status.company.currency]);

  const open = (next: Sel) => {
    const t = templates?.find((x) => x.id === next);
    setSel(next);
    setForm(next === "new" ? { ...empty, isDefault: false } : t ? toForm(t) : empty);
    setSubmitted(false);
    setServerError(null);
  };
  const choose = (next: Sel) => {
    if (next === sel) return;
    if (dirty) setPending(next);
    else open(next);
  };

  const fail = (err: unknown, fallback: string) => {
    if (handleCompanyAuthError(err, router)) return;
    if (err instanceof ApiError && (err.field === "name" || err.field === "body" || err.status === 409 || err.status === 400)) {
      setServerError({ field: err.field === "name" || err.field === "body" ? err.field : null, message: err.message });
    } else toast.show(err instanceof ApiError ? err.message : fallback, { tone: "error" });
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    setServerError(null);
    if (Object.keys(validate(form, kind)).length) return;
    setBusy("save");
    try {
      const body = { name: form.name.trim(), body: form.body.trim(), isDefault: form.isDefault };
      const r =
        sel === "new"
          ? await api<{ template: MessageTemplate; templates: MessageTemplate[] }>("/app/templates", { body: { ...body, docType: kind } })
          : await api<{ template: MessageTemplate; templates: MessageTemplate[] }>(`/app/templates/${sel}`, { method: "PUT", body });
      setTemplates(r.templates);
      setSel(r.template.id);
      setForm(toForm(r.template));
      setSubmitted(false);
      toast.show(sel === "new" ? `Template “${r.template.name}” created.` : "Template saved.", { tone: "success" });
    } catch (err) {
      fail(err, "Couldn't save the template.");
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!current) return;
    setBusy("delete");
    try {
      const r = await api<{ templates: MessageTemplate[] }>(`/app/templates/${current.id}`, { method: "DELETE", body: {} });
      setTemplates(r.templates);
      const next = r.templates.find((t) => t.isDefault) ?? r.templates[0];
      if (next) open(next.id);
      toast.show(`Template “${current.name}” deleted.`);
    } catch (err) {
      if (!handleCompanyAuthError(err, router)) toast.show(err instanceof ApiError ? err.message : "Couldn't delete the template.", { tone: "error" });
    } finally {
      setBusy(null);
      setConfirmDelete(false);
    }
  };


  if (loadError) {
    return (
      <Alert tone="bad" action={<Button size="sm" onClick={() => setReload((n) => n + 1)}>Retry</Button>}>
        {loadError}
      </Alert>
    );
  }
  if (!templates || sel === null) return <SettingsSkeleton />;

  const errors = submitted ? validate(form, kind) : {};
  const fieldError = (f: "name" | "body") => errors[f] ?? (serverError?.field === f ? serverError.message : null);
  const full = templates.length >= MAX_TEMPLATES;
  const rendered = renderTemplate(form.body, sample.values);

  return (
    <>
      <SettingsHeader
        title="Message templates"
        description={`The text sent with each document's PDF from ${status.org.name}. Each organization and document type has its own templates. When you send, you pick a template and can still change the text for that send.`}
        action={
          <Button
            variant="primary"
            icon={<Plus className="size-4" strokeWidth={2} />}
            onClick={() => choose("new")}
            disabled={full || sel === "new"}
            title={full ? `You can keep up to ${MAX_TEMPLATES} templates` : undefined}
          >
            New template
          </Button>
        }
      />
      {tabs}

      <div className="grid gap-5 lg:grid-cols-[1fr_340px]">
        <div className="flex min-w-0 flex-col gap-5">
          {/* List */}
          <section className="overflow-hidden rounded-card border border-border bg-surface shadow-card" aria-label="Your templates">
            <ul className="divide-y divide-divider">
              {templates.map((t) => {
                const active = t.id === sel;
                return (
                  <li key={t.id}>
                    <button
                      type="button"
                      onClick={() => choose(t.id)}
                      aria-current={active ? "true" : undefined}
                      className={cn("relative flex w-full items-start gap-3 px-5 py-3 text-left transition-colors", active ? "bg-accent-soft/60" : "hover:bg-bg")}
                    >
                      {active && <span className="absolute inset-y-0 left-0 w-[3px] bg-accent" aria-hidden="true" />}
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span className={cn("truncate text-sm font-semibold", active ? "text-accent" : "text-ink")}>{t.name}</span>
                          {t.isDefault && <StatusBadge tone="info">Default</StatusBadge>}
                        </span>
                        <span className="mt-0.5 block truncate text-[13px] text-muted">{t.body.replace(/\s+/g, " ")}</span>
                      </span>
                      <span className="shrink-0 pt-0.5 text-[12px] text-muted">{formatRelative(t.updatedAt)}</span>
                    </button>
                  </li>
                );
              })}
              {sel === "new" && (
                <li className="relative flex items-center gap-3 bg-accent-soft/60 px-5 py-3">
                  <span className="absolute inset-y-0 left-0 w-[3px] bg-accent" aria-hidden="true" />
                  <span className="text-sm font-semibold text-accent">{form.name.trim() || "New template"}</span>
                  <StatusBadge tone="draft">Not saved</StatusBadge>
                </li>
              )}
            </ul>
          </section>

          {/* Editor */}
          <SettingsCard
            title={sel === "new" ? "New template" : "Edit template"}
            footer={
              <>
                {sel !== "new" && (
                  <Button
                    variant="dangerGhost"
                    className="mr-auto"
                    icon={<Trash2 className="size-4" strokeWidth={1.8} />}
                    onClick={() => setConfirmDelete(true)}
                    disabled={templates.length <= 1}
                    title={templates.length <= 1 ? "Keep at least one template" : undefined}
                  >
                    Delete
                  </Button>
                )}
                <Button
                  variant="ghost"
                  onClick={() => (sel === "new" ? open((templates.find((t) => t.isDefault) ?? templates[0])!.id) : open(sel))}
                  disabled={!dirty && sel !== "new"}
                >
                  {sel === "new" ? "Cancel" : "Discard changes"}
                </Button>
                <Button variant="primary" type="submit" form="tpl-form" loading={busy === "save"} disabled={!dirty && sel !== "new"}>
                  {sel === "new" ? "Create template" : "Save"}
                </Button>
              </>
            }
          >
            {serverError && !serverError.field && (
              <Alert tone="bad" className="mb-4">
                {serverError.message}
              </Alert>
            )}
            <form id="tpl-form" onSubmit={save} noValidate className="flex flex-col gap-4">
              <Field label="Template name" required error={fieldError("name")}>
                {({ id, describedBy, invalid }) => (
                  <Input
                    id={id}
                    aria-describedby={describedBy}
                    invalid={invalid}
                    value={form.name}
                    maxLength={60}
                    onChange={(e) => {
                      setForm((f) => ({ ...f, name: e.target.value }));
                      if (serverError?.field === "name") setServerError(null);
                    }}
                    placeholder="e.g. Overdue reminder"
                  />
                )}
              </Field>

              <Field label="Message" required error={fieldError("body")} hint={`Fields in {braces} are filled from each ${noun}. *bold* and _italic_ work like in WhatsApp.`}>
                {({ id, describedBy, invalid }) => (
                  <MessageEditor
                    kind={kind}
                    id={id}
                    describedBy={describedBy}
                    invalid={invalid}
                    value={form.body}
                    onChange={(body) => {
                      setForm((f) => ({ ...f, body }));
                      if (serverError?.field === "body") setServerError(null);
                    }}
                  />
                )}
              </Field>

              <label className={cn("flex items-start gap-3 text-sm", saved.isDefault && sel !== "new" ? "text-muted" : "text-text-2")}>
                <input
                  type="checkbox"
                  checked={form.isDefault}
                  disabled={saved.isDefault && sel !== "new"}
                  onChange={(e) => setForm((f) => ({ ...f, isDefault: e.target.checked }))}
                  className="mt-0.5 size-4 accent-[var(--accent)]"
                />
                <span>
                  <span className="flex items-center gap-1.5 font-medium text-ink">
                    <Star className="size-3.5" strokeWidth={1.8} aria-hidden="true" /> Use as the default for {kind === "invoice" ? "invoices" : `${noun}s`}
                  </span>
                  <span className="text-[13px] text-muted">
                    {saved.isDefault && sel !== "new" ? "This is the default. Make another template the default to change it." : `Selected first when you send ${article(noun)} ${noun}.`}
                  </span>
                </span>
              </label>
            </form>
          </SettingsCard>
        </div>

        <div className="lg:sticky lg:top-24 lg:self-start">
          <p className="mb-2 text-[13px] font-medium text-muted">Preview with a sample {noun}</p>
          <WhatsAppPreview sender={status.org.senderName} text={rendered} filename={sample.fileName} />
          <p className="mt-3 text-center text-[12px] text-muted">The {noun} PDF from Zoho Books is attached to every message.</p>
        </div>
      </div>

      <ConfirmDialog
        open={pending !== null}
        title="Discard your changes?"
        confirmLabel="Discard"
        danger
        onCancel={() => setPending(null)}
        onConfirm={() => {
          const next = pending!;
          setPending(null);
          open(next);
        }}
      >
        Your changes to this template haven&apos;t been saved.
      </ConfirmDialog>
      <ConfirmDialog open={confirmDelete} title={`Delete “${current?.name ?? ""}”?`} confirmLabel="Delete" danger loading={busy === "delete"} onCancel={() => setConfirmDelete(false)} onConfirm={remove}>
        {current?.isDefault ? "This is your default template; another template becomes the default. " : ""}This can&apos;t be undone.
      </ConfirmDialog>
    </>
  );
}
