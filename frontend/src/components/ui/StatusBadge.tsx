import { cn } from "@/lib/cn";

export type BadgeTone = "ok" | "bad" | "info" | "draft" | "warn";

const tones: Record<BadgeTone, string> = {
  ok: "bg-ok-bg text-ok",
  bad: "bg-bad-bg text-bad",
  info: "bg-info-bg text-info",
  draft: "bg-draft-bg text-draft",
  warn: "bg-warn-bg text-warn",
};

/** Pill with a dot and a word: meaning never relies on colour alone. */
export function StatusBadge({ tone, children, className }: { tone: BadgeTone; children: string; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap",
        tones[tone],
        className,
      )}
    >
      <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
      {children}
    </span>
  );
}
