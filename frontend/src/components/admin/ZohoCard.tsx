"use client";

import { Building2, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { formatDate } from "@/lib/format";
import { ZOHO_DCS, type AdminOrgList, type AdminZohoOrg, type CompanyDetail } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button, IconButton } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { CopyButton } from "@/components/ui/CopyButton";
import { Menu } from "@/components/ui/Menu";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { useToast } from "@/components/ui/Toast";
import { handleAuthError } from "./AdminShell";
import { ZohoDetailsModal, type SaveResult } from "./ZohoDetailsModal";

type Dialog = { kind: "add" } | { kind: "edit"; org: AdminZohoOrg } | { kind: "remove"; org: AdminZohoOrg } | null;

/**
 * Admin: the company's Zoho Books organizations, each with its own API details
 * (data center, Client ID, Client Secret, Organization ID). The company connects
 * each one itself from its portal.
 */
export function ZohoCard({ company, onCompany }: { company: CompanyDetail; onCompany: (c: CompanyDetail) => void }) {
  const router = useRouter();
  const toast = useToast();
  const [loaded, setLoaded] = useState<{ id: string; list: AdminOrgList } | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
  const [reload, setReload] = useState(0);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);

  const list = loaded?.id === company.id ? loaded.list : null;
  const error = failed?.id === company.id ? failed.message : null;

  useEffect(() => {
    const ctrl = new AbortController();
    api<AdminOrgList>(`/admin/companies/${company.id}/orgs`, { signal: ctrl.signal })
      .then((r) => setLoaded({ id: company.id, list: r }))
      .catch((err) => {
        if ((err as Error).name === "AbortError" || handleAuthError(err, router)) return;
        setFailed({ id: company.id, message: err instanceof ApiError ? err.message : "Couldn't load the organizations." });
      });
    return () => ctrl.abort();
  }, [company.id, reload, router]);

  const apply = (r: AdminOrgList & { company: CompanyDetail }) => {
    setLoaded({ id: company.id, list: { orgs: r.orgs, redirectUri: r.redirectUri, max: r.max } });
    onCompany(r.company);
  };

  const remove = async (org: AdminZohoOrg) => {
    setBusy(true);
    try {
      apply(await api<AdminOrgList & { company: CompanyDetail }>(`/admin/companies/${company.id}/orgs/${org.id}`, { method: "DELETE", body: {} }));
      toast.show(`${org.name} removed.`);
    } catch (err) {
      if (!handleAuthError(err, router)) toast.show(err instanceof ApiError ? err.message : "Couldn't remove the organization.", { tone: "error" });
    } finally {
      setBusy(false);
      setDialog(null);
    }
  };

  const atLimit = Boolean(list && list.orgs.length >= list.max);
  const connected = list?.orgs.filter((o) => o.connectedAt && !o.needsReconnect).length ?? 0;
  const addButton = (
    <Button
      size="sm"
      variant={list?.orgs.length ? "secondary" : "primary"}
      icon={<Plus className="size-4" strokeWidth={1.8} />}
      onClick={() => setDialog({ kind: "add" })}
      disabled={!list || atLimit}
      title={atLimit ? `A company can have up to ${list?.max} organizations.` : undefined}
    >
      Add organization
    </Button>
  );

  return (
    <div className="rounded-card border border-border bg-surface p-5 shadow-card">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-section font-semibold text-ink">Zoho Books organizations</h2>
          {list && list.orgs.length > 0 && (
            <p className="mt-0.5 text-[13px] text-muted">
              {connected} of {list.orgs.length} connected
            </p>
          )}
        </div>
        {list && list.orgs.length > 0 && addButton}
      </div>

      {error ? (
        <Alert
          tone="bad"
          action={
            <Button size="sm" onClick={() => setReload((n) => n + 1)}>
              Retry
            </Button>
          }
        >
          {error}
        </Alert>
      ) : !list ? (
        <div className="space-y-2" aria-busy="true" aria-label="Loading organizations">
          <span className="block h-4 w-2/3 animate-pulse rounded bg-divider" />
          <span className="block h-4 w-1/2 animate-pulse rounded bg-divider" />
        </div>
      ) : list.orgs.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-prose text-sm text-text-2">
            Add each Zoho Books organization with its data center, Client ID, Client Secret and Organization ID. After that, {company.name} signs in,
            opens the organization and connects Zoho Books with one click.
          </p>
          {addButton}
        </div>
      ) : (
        <>
          <ul className="divide-y divide-divider rounded border border-border">
            {list.orgs.map((org) => (
              <OrgRow key={org.id} org={org} onEdit={() => setDialog({ kind: "edit", org })} onRemove={() => setDialog({ kind: "remove", org })} />
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap items-center gap-2 text-[13px] text-muted">
            <span>Redirect URI for Zoho API Console (same for every organization):</span>
            <code className="break-all text-[12px] text-ink">{list.redirectUri}</code>
            <CopyButton value={list.redirectUri} label="Copy" size="sm" />
          </div>
        </>
      )}

      {(dialog?.kind === "add" || dialog?.kind === "edit") && list && (
        <ZohoDetailsModal
          company={company}
          current={dialog.kind === "edit" ? dialog.org : null}
          redirectUri={list.redirectUri}
          onClose={() => setDialog(null)}
          onSaved={(r: SaveResult) => {
            const added = dialog.kind === "add";
            apply(r);
            setDialog(null);
            toast.show(
              added
                ? "Organization added. The company can now connect it."
                : r.reconnectNeeded
                  ? "Details saved. The company needs to connect this organization again."
                  : "Details saved.",
            );
          }}
        />
      )}
      <ConfirmDialog
        open={dialog?.kind === "remove"}
        title={dialog?.kind === "remove" ? `Remove ${dialog.org.name}?` : "Remove organization?"}
        confirmLabel="Remove"
        danger
        loading={busy}
        onCancel={() => setDialog(null)}
        onConfirm={() => dialog?.kind === "remove" && remove(dialog.org)}
      >
        The API details, the connection and the portal&apos;s copy of this organization&apos;s invoices, documents, send history and message templates
        are deleted. Nothing changes in Zoho Books. The company&apos;s other organizations and WhatsApp stay as they are.
      </ConfirmDialog>
    </div>
  );
}

function OrgRow({ org, onEdit, onRemove }: { org: AdminZohoOrg; onEdit: () => void; onRemove: () => void }) {
  const dc = ZOHO_DCS.find((d) => d.value === org.dc)?.label ?? org.dc;
  const badge = org.needsReconnect ? (
    <StatusBadge tone="bad">Reconnect needed</StatusBadge>
  ) : org.connectedAt ? (
    <StatusBadge tone="ok">Connected</StatusBadge>
  ) : org.configured ? (
    <StatusBadge tone="warn">Waiting for company</StatusBadge>
  ) : (
    <StatusBadge tone="draft">Not set up</StatusBadge>
  );

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
      <span className="flex size-9 shrink-0 items-center justify-center rounded bg-accent/10 text-accent" aria-hidden="true">
        <Building2 className="size-4" strokeWidth={1.8} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-ink">{org.name}</p>
        <p className="mt-0.5 text-[13px] text-muted">
          <span className="num">ID {org.orgId ?? "—"}</span>
          {dc && <> · {dc}</>}
          {org.clientSecret && (
            <>
              {" "}
              · Client ID <span className="num">{org.clientId}</span>
            </>
          )}
          {org.connectedAt && <> · connected {formatDate(org.connectedAt)}</>}
        </p>
      </div>
      {badge}
      <div className="flex items-center gap-1">
        <Button size="sm" variant="ghost" icon={<Pencil className="size-4" strokeWidth={1.8} />} onClick={onEdit}>
          Edit
        </Button>
        <Menu
          label={`More actions for ${org.name}`}
          trigger={(p) => (
            <IconButton label={`More actions for ${org.name}`} {...p}>
              <MoreHorizontal className="size-4" strokeWidth={1.8} />
            </IconButton>
          )}
          items={[{ label: "Remove organization", icon: <Trash2 className="size-4" strokeWidth={1.8} />, danger: true, onSelect: onRemove }]}
        />
      </div>
    </li>
  );
}
