"use client";

import { CheckCircle2, Info, LogOut, QrCode, RefreshCw, Send, Smartphone, TriangleAlert, WifiOff } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { formatDate } from "@/lib/format";
import type { WhatsAppStatus as WA, WaState } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Field, Input } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { Spinner } from "@/components/ui/Spinner";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { useToast } from "@/components/ui/Toast";
import { handleCompanyAuthError, useCompany } from "../CompanyContext";
import { SettingsCard, SettingsHeader } from "./SettingsLayout";

/** States that change by themselves: the page checks again every 2 seconds. */
const MOVING: WaState[] = ["starting", "qr", "reconnecting"];
const POLL_MS = 2000;

export function WhatsAppSettings() {
  const router = useRouter();
  const toast = useToast();
  const { status, refreshStatus } = useCompany();
  const shared = status.orgs.length > 1;
  const [wa, setWa] = useState<WA | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState<"connect" | "logout" | null>(null);
  const [dialog, setDialog] = useState<"message" | "logout" | null>(null);
  const prevState = useRef<WaState | null>(null);

  const apply = useCallback(
    (w: WA) => {
      const before = prevState.current;
      prevState.current = w.state;
      setWa(w);
      if (before && before !== w.state) {
        refreshStatus();
        if (w.state === "connected" && (before === "qr" || before === "starting")) {
          toast.show(`WhatsApp connected${w.phone ? ` · ${w.phone}` : ""}.`, { tone: "success" });
        }
      }
    },
    [refreshStatus, toast],
  );

  const fail = useCallback(
    (err: unknown, fallback: string) => {
      if (handleCompanyAuthError(err, router)) return;
      toast.show(err instanceof ApiError ? err.message : fallback, { tone: "error" });
    },
    [router, toast],
  );

  // First load (and Retry)
  useEffect(() => {
    api<{ whatsapp: WA }>("/app/settings/whatsapp")
      .then((r) => {
        setLoadError(null);
        apply(r.whatsapp);
      })
      .catch((err) => {
        if (!handleCompanyAuthError(err, router)) setLoadError(err instanceof ApiError ? err.message : "Couldn't load your WhatsApp settings.");
      });
  }, [router, reload, apply]);

  // While a QR code is shown or a connection is opening, keep the page up to date.
  const moving = wa ? MOVING.includes(wa.state) : false;
  useEffect(() => {
    if (!moving) return;
    const t = setInterval(() => {
      api<{ whatsapp: WA }>("/app/settings/whatsapp")
        .then((r) => apply(r.whatsapp))
        .catch((err) => handleCompanyAuthError(err, router));
    }, POLL_MS);
    return () => clearInterval(t);
  }, [moving, apply, router]);

  const connect = async () => {
    setBusy("connect");
    try {
      apply((await api<{ whatsapp: WA }>("/app/settings/whatsapp/connect", { body: {} })).whatsapp);
    } catch (err) {
      fail(err, "Couldn't start the WhatsApp connection.");
    } finally {
      setBusy(null);
    }
  };

  const logout = async () => {
    setBusy("logout");
    try {
      apply((await api<{ whatsapp: WA }>("/app/settings/whatsapp/logout", { body: {} })).whatsapp);
      toast.show("Logged out. The portal is no longer linked to your WhatsApp.");
    } catch (err) {
      fail(err, "Couldn't log out of WhatsApp.");
    } finally {
      setBusy(null);
      setDialog(null);
    }
  };

  if (loadError) {
    return (
      <Alert tone="bad" action={<Button size="sm" onClick={() => setReload((n) => n + 1)}>Retry</Button>}>
        {loadError}
      </Alert>
    );
  }
  if (!wa) return <SettingsSkeleton />;

  const linked = wa.state === "connected" || wa.state === "offline" || (wa.state === "reconnecting" && Boolean(wa.phone));

  return (
    <>
      <SettingsHeader
        title="WhatsApp"
        description={`Link your WhatsApp number by scanning a QR code with your phone, the same way as WhatsApp Web. Invoices are sent from this number${shared ? " for all your organizations" : ""}.`}
      />

      <div className="flex flex-col gap-5">
        {linked || (wa.state === "starting" && wa.phone) ? (
          <LinkedCard wa={wa} busy={busy} onReconnect={connect} onTest={() => setDialog("message")} onLogout={() => setDialog("logout")} />
        ) : (
          <>
            {wa.lastError && wa.state === "not_linked" && (
              <Alert tone="warn">
                <strong className="font-semibold text-ink">WhatsApp was disconnected.</strong> {wa.lastError}
              </Alert>
            )}
            <PairCard wa={wa} busy={busy === "connect"} onConnect={connect} />
          </>
        )}
        <TipsCard />
      </div>

      {dialog === "message" && <TestMessageModal onClose={() => setDialog(null)} />}
      <ConfirmDialog open={dialog === "logout"} title="Log out of WhatsApp?" confirmLabel="Log out" danger loading={busy === "logout"} onCancel={() => setDialog(null)} onConfirm={logout}>
        The portal is unlinked from WhatsApp on your phone. Invoices can&apos;t be sent{shared ? " from any of your organizations" : ""} until you scan a new QR code. Your chats on the phone are not affected.
      </ConfirmDialog>
    </>
  );
}

/** Not linked yet: steps on the left, the QR code on the right. */
function PairCard({ wa, busy, onConnect }: { wa: WA; busy: boolean; onConnect: () => void }) {
  const steps = [
    <>Open <strong>WhatsApp</strong> on the phone with your business number.</>,
    <>Tap <strong>Menu ⋮</strong> (Android) or <strong>Settings</strong> (iPhone).</>,
    <>Tap <strong>Linked devices</strong>, then <strong>Link a device</strong>.</>,
    <>Point your phone at the QR code on this screen.</>,
  ];
  return (
    <SettingsCard title="Link your phone">
      <div className="grid items-center gap-6 md:grid-cols-[1fr_auto]">
        <ol className="flex flex-col gap-3.5">
          {steps.map((s, i) => (
            <li key={i} className="flex gap-3 text-sm text-text-2">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-accent-soft text-[12px] font-semibold text-accent">{i + 1}</span>
              <span className="pt-0.5">{s}</span>
            </li>
          ))}
        </ol>

        <div className="mx-auto flex w-[264px] flex-col items-center gap-3">
          <div className="relative flex size-[264px] items-center justify-center overflow-hidden rounded-card border border-border bg-surface">
            {wa.state === "qr" && wa.qr ? (
              // eslint-disable-next-line @next/next/no-img-element -- a data URL from our own API
              <img src={wa.qr} alt="QR code to link WhatsApp. Scan it from WhatsApp → Linked devices on your phone." width={248} height={248} className="size-[248px] [image-rendering:pixelated]" />
            ) : wa.state === "starting" ? (
              <span className="flex flex-col items-center gap-3 text-sm text-muted" role="status">
                <Spinner className="size-6 text-accent" />
                Preparing a QR code…
              </span>
            ) : (
              <span className="flex flex-col items-center gap-4 px-6 text-center">
                <QrCode className="size-20 text-border-strong" strokeWidth={1.2} aria-hidden="true" />
                {wa.qrExpired && <span className="text-[13px] text-muted" role="status">The QR code expired before it was scanned.</span>}
                <Button variant="primary" loading={busy} icon={<QrCode className="size-4" strokeWidth={1.8} />} onClick={onConnect}>
                  {wa.qrExpired ? "Get a new QR code" : "Show QR code"}
                </Button>
              </span>
            )}
          </div>
          {wa.state === "qr" && (
            <p className="flex items-center gap-2 text-[13px] text-muted" role="status">
              <Spinner className="size-3.5" /> Waiting for you to scan · the code refreshes by itself
            </p>
          )}
        </div>
      </div>
    </SettingsCard>
  );
}

/** Linked: connected, reconnecting or offline. */
function LinkedCard({
  wa,
  busy,
  onReconnect,
  onTest,
  onLogout,
}: {
  wa: WA;
  busy: "connect" | "logout" | null;
  onReconnect: () => void;
  onTest: () => void;
  onLogout: () => void;
}) {
  const view =
    wa.state === "connected"
      ? { box: "border-ok/25 bg-ok-bg", icon: <CheckCircle2 className="size-6 shrink-0 text-ok" strokeWidth={1.8} aria-hidden="true" />, title: "Connected", badge: <StatusBadge tone="ok">Connected</StatusBadge> }
      : wa.state === "offline"
        ? { box: "border-bad/25 bg-bad-bg", icon: <WifiOff className="size-6 shrink-0 text-bad" strokeWidth={1.8} aria-hidden="true" />, title: "Offline", badge: <StatusBadge tone="bad">Offline</StatusBadge> }
        : { box: "border-warn/25 bg-warn-bg", icon: <Spinner className="size-6 shrink-0 text-warn" />, title: "Reconnecting…", badge: <StatusBadge tone="warn">Reconnecting</StatusBadge> };

  return (
    <SettingsCard>
      <div className={`flex flex-wrap items-start gap-4 rounded-card border px-5 py-4 ${view.box}`} role="status">
        {view.icon}
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-ink">
            {view.title}
            {wa.phone && (
              <>
                {" · "}
                <span className="num">{wa.phone}</span>
              </>
            )}
          </p>
          <p className="text-[13px] text-text-2">
            {wa.state === "offline"
              ? (wa.lastError ?? "The portal isn't connected to WhatsApp right now. Select Reconnect.")
              : [wa.profileName, wa.linkedAt && `linked since ${formatDate(wa.linkedAt)}`].filter(Boolean).join(" · ") || "Linked device"}
          </p>
        </div>
        {view.badge}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {wa.state === "offline" ? (
          <Button variant="primary" loading={busy === "connect"} icon={<RefreshCw className="size-4" strokeWidth={1.8} />} onClick={onReconnect}>
            Reconnect
          </Button>
        ) : (
          <Button
            variant="primary"
            icon={<Send className="size-4" strokeWidth={1.8} />}
            onClick={onTest}
            disabled={wa.state !== "connected"}
            title={wa.state !== "connected" ? "Wait until WhatsApp is connected" : undefined}
          >
            Send test message
          </Button>
        )}
        <Button variant="dangerGhost" className="ml-auto" icon={<LogOut className="size-4" strokeWidth={1.8} />} onClick={onLogout}>
          Log out
        </Button>
      </div>
    </SettingsCard>
  );
}

function TipsCard() {
  const tips = [
    { icon: Smartphone, text: <>Keep the phone switched on and online now and then. WhatsApp logs out linked devices when the phone hasn&apos;t been used for about 14 days.</> },
    {
      icon: TriangleAlert,
      text: (
        <>
          Use your business&apos;s own number that customers know. Many messages in a short time, or messages to people who don&apos;t know the number, can get it
          restricted by WhatsApp. The portal spaces out bulk sends for you.
        </>
      ),
    },
    { icon: Info, text: <>Messages sent from the portal also appear in WhatsApp on your phone, and customer replies arrive there.</> },
  ];
  return (
    <SettingsCard title="Good to know">
      <ul className="flex flex-col gap-3">
        {tips.map((t, i) => (
          <li key={i} className="flex gap-3 text-sm text-text-2">
            <t.icon className="mt-0.5 size-[18px] shrink-0 text-muted" strokeWidth={1.8} aria-hidden="true" />
            <span>{t.text}</span>
          </li>
        ))}
      </ul>
    </SettingsCard>
  );
}

function TestMessageModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const [to, setTo] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!to.trim()) return setError("Enter a mobile number.");
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ template: string }>("/app/settings/whatsapp/test-message", { body: { to } });
      toast.show(`Test message sent to ${to} using “${r.template}”.`, { tone: "success" });
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't send the test message.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      locked={busy}
      size="sm"
      title="Send a test message"
      description="Sends your default message template, filled with a sample invoice, and a sample PDF."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="wa-test-form" loading={busy} icon={<Send className="size-4" strokeWidth={1.8} />}>
            Send
          </Button>
        </>
      }
    >
      <form id="wa-test-form" onSubmit={send} noValidate>
        <Field label="Send to" required error={error} hint="A mobile number on WhatsApp, e.g. your own. Up to 5 test messages an hour.">
          {({ id, describedBy, invalid }) => (
            <Input id={id} aria-describedby={describedBy} invalid={invalid} value={to} onChange={(e) => setTo(e.target.value)} type="tel" inputMode="tel" autoComplete="tel" placeholder="+94 77 123 4567" autoFocus />
          )}
        </Field>
      </form>
    </Modal>
  );
}

export function SettingsSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading settings">
      <span className="block h-7 w-48 animate-pulse rounded bg-divider" />
      <span className="block h-20 animate-pulse rounded-card bg-divider" />
      <span className="block h-56 animate-pulse rounded-card bg-divider" />
    </div>
  );
}
