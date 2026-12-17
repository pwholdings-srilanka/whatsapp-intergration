"use client";

import { Copy, KeyRound, MoreHorizontal, Pencil, Power, PowerOff, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { ApiError, api } from "@/lib/api";
import { formatDate, formatDateTime, formatRelative } from "@/lib/format";
import { useNow } from "@/lib/useNow";
import type { CompanyDetail } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button, IconButton } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Menu } from "@/components/ui/Menu";
import { useToast } from "@/components/ui/Toast";
import { useAdmin } from "./AdminContext";
import { handleAuthError } from "./AdminShell";
import { CompanyStatusBadge, SetupPill } from "./CompanyBits";
import { EditCompanyModal } from "./EditCompanyModal";
import { ResetPasscodeModal } from "./ResetPasscodeModal";
import { ZohoCard } from "./ZohoCard";

export function CompanyDetailPane({ id, onClose }: { id: string; onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const { dataVersion, bumpData } = useAdmin();
  const [company, setCompany] = useState<CompanyDetail | null>(null);
  const [reload, setReload] = useState(0);
  const reqKey = `${id}|${dataVersion}|${reload}`;
  const [failed, setFailed] = useState<{ key: string; message: string } | null>(null);
  const error = failed?.key === reqKey ? failed.message : null;
  const [dialog, setDialog] = useState<"reset" | "edit" | "disable" | null>(null);
  const [saving, setSaving] = useState(false);
  const now = useNow();

  useEffect(() => {
    const ctrl = new AbortController();
    api<{ company: CompanyDetail }>(`/admin/companies/${id}`, { signal: ctrl.signal })
      .then((r) => setCompany(r.company))
      .catch((err) => {
        if ((err as Error).name === "AbortError" || handleAuthError(err, router)) return;
        setFailed({ key: reqKey, message: err instanceof ApiError ? err.message : "Couldn't load this company." });
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reqKey encodes id, dataVersion and reload
  }, [reqKey, router]);

  // Esc closes the detail (dialogs handle their own Esc first)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector("dialog[open]")) return;
      const t = e.target as HTMLElement;
      if (["INPUT", "TEXTAREA"].includes(t.tagName) || t.closest('[role="menu"]')) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const setStatus = async (status: "active" | "disabled", opts: { undo?: boolean } = {}) => {
    if (!company) return;
    setSaving(true);
    try {
      const r = await api<{ company: CompanyDetail }>(`/admin/companies/${company.id}/status`, { body: { status } });
      setCompany(r.company);
      bumpData();
      if (status === "active" && !opts.undo) {
        toast.show(`${r.company.name} enabled.`, {
          action: { label: "Undo", onClick: () => void setStatus("disabled", { undo: true }) },
        });
      } else if (!opts.undo) {
        toast.show(`${r.company.name} disabled. Its users were signed out.`);
      } else {
        toast.show("Change undone.", { tone: "info" });
      }
    } catch (err) {
      if (!handleAuthError(err, router)) toast.show(err instanceof ApiError ? err.message : "Couldn't update the company.", { tone: "error" });
    } finally {
      setSaving(false);
      setDialog(null);
    }
  };

  if (error) {
    return (
      <section className="flex-1 p-6">
        <Alert
          tone="bad"
          action={
            <span className="flex gap-2">
              <Button size="sm" onClick={() => setReload((r) => r + 1)}>
                Retry
              </Button>
              <Button size="sm" variant="ghost" onClick={onClose}>
                Close
              </Button>
            </span>
          }
        >
          {error}
        </Alert>
      </section>
    );
  }

  if (!company) {
    return (
      <section className="flex-1 space-y-4 p-6" aria-busy="true" aria-label="Loading company">
        <span className="block h-7 w-1/3 animate-pulse rounded bg-divider" />
        <span className="block h-24 animate-pulse rounded-card bg-divider" />
        <span className="block h-48 animate-pulse rounded-card bg-divider" />
      </section>
    );
  }

  const disabled = company.status === "disabled";
  const setUp = company.zohoConnectedAt && company.waConnectedAt;

  return (
    <section aria-labelledby="company-title" className="flex min-w-0 flex-1 flex-col">
      {/* Sticky action bar */}
      <div className="sticky top-16 z-20 flex flex-wrap items-center gap-2 border-b border-border bg-surface px-4 py-3 md:px-6">
        <div className="mr-auto min-w-0">
          <h1 id="company-title" className="truncate text-page font-semibold text-ink" title={company.name}>
            {company.name}
          </h1>
        </div>
        <Button variant="primary" icon={<KeyRound className="size-4" strokeWidth={1.8} />} onClick={() => setDialog("reset")}>
          Reset passcode
        </Button>
        <Button icon={<Pencil className="size-4" strokeWidth={1.8} />} onClick={() => setDialog("edit")}>
          Edit
        </Button>
        {disabled ? (
          <Button icon={<Power className="size-4" strokeWidth={1.8} />} loading={saving} onClick={() => setStatus("active")}>
            Enable
          </Button>
        ) : (
          <Button icon={<PowerOff className="size-4" strokeWidth={1.8} />} onClick={() => setDialog("disable")}>
            Disable
          </Button>
        )}
        <Menu
          trigger={(p) => (
            <IconButton label="More actions" {...p} className="border border-border-strong">
              <MoreHorizontal className="size-4" strokeWidth={1.8} />
            </IconButton>
          )}
          items={[
            {
              label: "Copy company ID",
              icon: <Copy className="size-4 text-muted" strokeWidth={1.8} />,
              onSelect: () => {
                void navigator.clipboard.writeText(company.id);
                toast.show("Company ID copied.");
              },
            },
          ]}
        />
        <IconButton label="Close (Esc)" onClick={onClose}>
          <X className="size-5" strokeWidth={1.8} />
        </IconButton>
      </div>

      <div className="flex flex-col gap-4 p-4 md:p-6">
        {disabled ? (
          <Alert tone="bad">This company is disabled. Its users can&apos;t sign in.</Alert>
        ) : !setUp ? (
          <Alert tone="warn">
            {company.zohoConnectedAt
              ? "Waiting for the company to connect WhatsApp."
              : company.waConnectedAt
                ? "Waiting for the company to connect Zoho Books."
                : "Waiting for the company to connect Zoho Books and WhatsApp."}
          </Alert>
        ) : null}

        <div className="grid gap-4 xl:grid-cols-[1fr_320px]">
          <Card title="Overview">
            <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
              <Item label="Company name">{company.name}</Item>
              <Item label="Status">
                <CompanyStatusBadge status={company.status} />
              </Item>
              <Item label="Contact name">{company.contactName ?? <Muted>Not set</Muted>}</Item>
              <Item label="Contact phone">
                {company.contactPhone ? <span className="num">{company.contactPhone}</span> : <Muted>Not set</Muted>}
              </Item>
              <Item label="Created">{formatDate(company.createdAt)}</Item>
              <Item label="Last login">
                <span title={company.lastLoginAt ? formatDateTime(company.lastLoginAt) : undefined}>
                  {company.lastLoginAt ? `${formatRelative(company.lastLoginAt, now)} · ${formatDate(company.lastLoginAt)}` : <Muted>Never</Muted>}
                </span>
              </Item>
              <Item label="Passcode">
                <span className="num tracking-widest text-muted" aria-hidden="true">
                  ••••••
                </span>{" "}
                <span className="sr-only">Hidden. </span>set on {formatDate(company.passcodeLastRotatedAt)}
              </Item>
              <Item label="Notes" wide>
                {company.notes ? <p className="whitespace-pre-wrap break-words">{company.notes}</p> : <Muted>No notes</Muted>}
              </Item>
            </dl>
          </Card>

          <Card title="Setup">
            <ul className="flex flex-col gap-4">
              <SetupRow
                name="Zoho Books"
                connectedAt={company.zohoConnectedAt}
                detail={company.orgCount ? `${company.orgsConnected} of ${company.orgCount} organization${company.orgCount === 1 ? "" : "s"} connected` : "No organizations added"}
                showDetail
              />
              <SetupRow name="WhatsApp" connectedAt={company.waConnectedAt} detail={company.waDisplayNumber} hint="Shared by all organizations" />
            </ul>
            <p className="mt-4 text-[13px] text-muted">The company connects these itself after signing in. For Zoho Books, add each organization below first.</p>
          </Card>
        </div>

        <ZohoCard
          company={company}
          onCompany={(c) => {
            setCompany(c);
            bumpData();
          }}
        />
      </div>

      {dialog === "reset" && (
      <ResetPasscodeModal
        company={company}
        open
        onClose={() => setDialog(null)}
        onReset={(c) => {
          setCompany(c);
          bumpData();
        }}
      />
      )}
      {dialog === "edit" && (
      <EditCompanyModal
        company={company}
        open
        onClose={() => setDialog(null)}
        onSaved={(c) => {
          setCompany(c);
          setDialog(null);
          bumpData();
          toast.show("Company updated.");
        }}
      />
      )}
      <ConfirmDialog
        open={dialog === "disable"}
        title={`Disable ${company.name}?`}
        confirmLabel="Disable"
        danger
        loading={saving}
        onCancel={() => setDialog(null)}
        onConfirm={() => setStatus("disabled")}
      >
        Its users are signed out and can&apos;t sign in until you enable it again.
      </ConfirmDialog>
    </section>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-card border border-border bg-surface p-5 shadow-card">
      <h2 className="mb-4 text-section font-semibold text-ink">{title}</h2>
      {children}
    </div>
  );
}

function Item({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? "sm:col-span-2" : undefined}>
      <dt className="text-[13px] text-muted">{label}</dt>
      <dd className="mt-0.5 text-sm text-text">{children}</dd>
    </div>
  );
}

const Muted = ({ children }: { children: ReactNode }) => <span className="text-muted">{children}</span>;

function SetupRow({
  name,
  connectedAt,
  detail,
  showDetail,
  hint,
}: {
  name: string;
  connectedAt: string | null;
  detail?: string | null;
  /** Show the detail line even when not connected. */
  showDetail?: boolean;
  hint?: string;
}) {
  return (
    <li className="flex items-center justify-between gap-3">
      <span>
        <span className="block text-sm font-medium text-ink">{name}</span>
        {(connectedAt || showDetail) && detail && <span className="num block text-[13px] text-text-2">{detail}</span>}
        <span className="block text-[13px] text-muted">{connectedAt ? `Connected ${formatDate(connectedAt)}` : "Not connected yet"}</span>
        {hint && <span className="block text-[12px] text-muted">{hint}</span>}
      </span>
      <SetupPill label={connectedAt ? "Connected" : "Pending"} connected={!!connectedAt} />
    </li>
  );
}
