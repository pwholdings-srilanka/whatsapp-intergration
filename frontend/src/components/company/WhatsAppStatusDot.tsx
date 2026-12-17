import Link from "next/link";
import { cn } from "@/lib/cn";
import type { AppStatus, WaState } from "@/lib/types";

const VIEW: Record<WaState, { dot: string; text: string; cls: string; action?: string }> = {
  connected: { dot: "bg-ok", text: "WhatsApp connected", cls: "text-ok" },
  starting: { dot: "bg-warn", text: "WhatsApp connecting…", cls: "text-warn" },
  reconnecting: { dot: "bg-warn", text: "WhatsApp reconnecting…", cls: "text-warn" },
  qr: { dot: "bg-warn", text: "Waiting for QR scan", cls: "text-warn" },
  offline: { dot: "bg-bad", text: "WhatsApp offline", cls: "text-bad", action: "Reconnect" },
  not_linked: { dot: "bg-bad", text: "WhatsApp not connected", cls: "text-bad", action: "Connect" },
};

/** Always-visible WhatsApp state in the top bar; links to its settings. Colour plus words, never colour alone. */
export function WhatsAppStatusDot({ whatsapp }: { whatsapp: AppStatus["whatsapp"] }) {
  const v = VIEW[whatsapp.state];
  const title = whatsapp.state === "connected" && whatsapp.phone ? `${v.text} · ${whatsapp.phone}` : (whatsapp.lastError ?? v.text);
  return (
    <Link
      href="/app/settings/whatsapp"
      title={title}
      className="inline-flex h-9 items-center gap-2 rounded-full border border-border px-3 text-[13px] font-medium text-text-2 transition-colors hover:bg-bg"
    >
      <span className="relative flex size-2.5" aria-hidden="true">
        {whatsapp.state !== "connected" && <span className={cn("absolute inline-flex size-full animate-ping rounded-full opacity-60 motion-reduce:hidden", v.dot)} />}
        <span className={cn("relative inline-flex size-2.5 rounded-full", v.dot)} />
      </span>
      <span className={cn("hidden sm:inline", whatsapp.state !== "connected" && v.cls)}>{v.text}</span>
      {v.action && <span className="hidden rounded-full bg-bad px-2 py-0.5 text-[12px] font-semibold text-white sm:inline">{v.action}</span>}
      <span className="sr-only sm:hidden">{v.text}</span>
    </Link>
  );
}
