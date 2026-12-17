"use client";

import { CheckCircle2, Info, TriangleAlert, X } from "lucide-react";
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";

type Tone = "success" | "info" | "error";
interface ToastAction {
  label: string;
  onClick: () => void;
}
interface ToastItem {
  id: number;
  message: string;
  tone: Tone;
  action?: ToastAction;
}
interface ToastApi {
  show: (message: string, opts?: { tone?: Tone; action?: ToastAction; durationMs?: number }) => number;
  dismiss: (id: number) => void;
}

const Ctx = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("useToast must be used inside <ToastProvider>");
  return v;
}

const icons = { success: CheckCircle2, info: Info, error: TriangleAlert };
const iconColor = { success: "text-[#4ade80]", info: "text-[#93b4ff]", error: "text-[#fca5a5]" };

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    setItems((all) => all.filter((t) => t.id !== id));
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
  }, []);

  const show = useCallback<ToastApi["show"]>(
    (message, opts = {}) => {
      const id = nextId.current++;
      setItems((all) => [...all.slice(-2), { id, message, tone: opts.tone ?? "success", action: opts.action }]);
      timers.current.set(id, setTimeout(() => dismiss(id), opts.durationMs ?? (opts.action ? 8000 : 5000)));
      return id;
    },
    [dismiss],
  );

  const api = useMemo(() => ({ show, dismiss }), [show, dismiss]);

  return (
    <Ctx.Provider value={api}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex flex-col items-center gap-2 px-4 sm:items-end sm:pr-6">
        {items.map((t) => {
          const Icon = icons[t.tone];
          return (
            <div
              key={t.id}
              role={t.tone === "error" ? "alert" : "status"}
              className="animate-toast-in pointer-events-auto flex w-full max-w-sm items-center gap-3 rounded-lg bg-pane-dark px-4 py-3 text-sm text-white shadow-pop"
            >
              <Icon className={cn("size-4 shrink-0", iconColor[t.tone])} strokeWidth={1.8} aria-hidden="true" />
              <span className="flex-1">{t.message}</span>
              {t.action && (
                <button
                  type="button"
                  className="rounded px-2 py-1 font-semibold text-[#93b4ff] hover:bg-white/10"
                  onClick={() => {
                    t.action!.onClick();
                    dismiss(t.id);
                  }}
                >
                  {t.action.label}
                </button>
              )}
              <button
                type="button"
                aria-label="Dismiss notification"
                title="Dismiss"
                className="rounded p-1 text-white/70 hover:bg-white/10 hover:text-white"
                onClick={() => dismiss(t.id)}
              >
                <X className="size-4" strokeWidth={1.8} />
              </button>
            </div>
          );
        })}
      </div>
    </Ctx.Provider>
  );
}
