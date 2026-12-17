"use client";

import { useState } from "react";
import { cn } from "@/lib/cn";
import type { Dashboard } from "@/lib/types";

/**
 * Messages per day for the last 7 days: grouped bars (Sent, Delivered, Read, Failed).
 * Not stacked: they are steps one message goes through, not parts of a whole.
 * Colors: categorical slots 1-3 (validated for colour-blind separation) + the reserved "bad" red for Failed.
 * Two hues sit under 3:1 on white, so a table view is always one click away.
 */
const SERIES = [
  { key: "sent", label: "Sent", color: "#257de0" },
  { key: "delivered", label: "Delivered", color: "#f47230" },
  { key: "read", label: "Read", color: "#00b894" },
  { key: "failed", label: "Failed", color: "var(--bad)" },
] as const;

const DAY = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });
const FULL_DAY = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" });
const asDate = (ymd: string) => new Date(`${ymd}T00:00:00Z`);

/** 0, a round step, …: about 4 gridlines. */
function ticks(max: number): number[] {
  if (max <= 4) return [0, 1, 2, 3, 4];
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => Math.round(i * step));
}

export function MessagesChart({ days }: { days: Dashboard["days"] }) {
  const [table, setTable] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const totals = Object.fromEntries(SERIES.map((s) => [s.key, days.reduce((n, d) => n + d[s.key], 0)])) as Record<(typeof SERIES)[number]["key"], number>;
  const peak = Math.max(0, ...days.flatMap((d) => SERIES.map((s) => d[s.key])));
  const axis = ticks(peak);
  const top = axis.at(-1)!;
  const summary = `Messages in the last 7 days: ${totals.sent} sent, ${totals.delivered} delivered, ${totals.read} read, ${totals.failed} failed.`;

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-text-2" aria-label="Legend">
          {SERIES.map((s) => (
            <li key={s.key} className="flex items-center gap-1.5">
              <span className="size-2.5 rounded-sm" style={{ background: s.color }} aria-hidden="true" />
              {s.label}
              <span className="num text-muted">{totals[s.key]}</span>
            </li>
          ))}
        </ul>
        <button type="button" aria-pressed={table} onClick={() => setTable((t) => !t)} className="text-[13px] font-medium text-accent hover:underline">
          {table ? "Show chart" : "Show as table"}
        </button>
      </div>

      {table ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">{summary}</caption>
            <thead>
              <tr className="border-b border-divider text-left text-xs font-semibold text-muted uppercase [&>th]:px-3 [&>th]:py-2">
                <th scope="col">Day</th>
                {SERIES.map((s) => (
                  <th key={s.key} scope="col" className="text-right">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {days.map((d) => (
                <tr key={d.date} className="border-b border-divider last:border-0">
                  <th scope="row" className="px-3 py-2 text-left font-normal text-text">
                    {FULL_DAY.format(asDate(d.date))}
                  </th>
                  {SERIES.map((s) => (
                    <td key={s.key} className="num px-3 py-2 text-right text-text">
                      {d[s.key]}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <figure role="img" aria-label={summary} className="relative">
          <div className="relative ml-8 h-[200px]">
            {/* Recessive grid + y labels */}
            {axis.map((t) => (
              <div key={t} className="absolute right-0 left-0 border-t border-divider" style={{ bottom: `${(t / top) * 100}%` }} aria-hidden="true">
                <span className="num absolute -top-2 -left-8 w-6 text-right text-[11px] text-muted">{t}</span>
              </div>
            ))}
            <div className="absolute inset-0 flex">
              {days.map((d, i) => (
                <div
                  key={d.date}
                  className={cn("relative flex min-w-0 flex-1 items-end justify-center gap-px px-0.5 sm:gap-[2px] sm:px-1", hover === i && "bg-accent/[0.05]")}
                  onMouseEnter={() => setHover(i)}
                  onMouseLeave={() => setHover(null)}
                >
                  {SERIES.map((s) => (
                    <span
                      key={s.key}
                      className="block w-1.5 flex-none rounded-t-[3px] sm:w-3 sm:rounded-t-[4px]"
                      style={{ height: d[s.key] ? `max(2px, ${(d[s.key] / top) * 100}%)` : 0, background: s.color }}
                      aria-hidden="true"
                    />
                  ))}
                  {hover === i && (
                    <div
                      className={cn(
                        "pointer-events-none absolute bottom-full z-10 mb-2 w-44 rounded-md border border-border bg-surface p-2.5 text-xs shadow-lg",
                        i > days.length - 3 ? "right-0" : i < 2 ? "left-0" : "left-1/2 -translate-x-1/2",
                      )}
                      aria-hidden="true"
                    >
                      <p className="mb-1.5 font-semibold text-ink">{FULL_DAY.format(asDate(d.date))}</p>
                      {SERIES.map((s) => (
                        <p key={s.key} className="flex items-center gap-1.5 text-text-2">
                          <span className="size-2 rounded-sm" style={{ background: s.color }} />
                          {s.label}
                          <span className="num ml-auto font-medium text-ink">{d[s.key]}</span>
                        </p>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
          <div className="ml-8 flex border-t border-border-strong pt-1.5" aria-hidden="true">
            {days.map((d, i) => (
              <span key={d.date} className={cn("flex-1 text-center text-[11px]", i === days.length - 1 ? "font-semibold text-ink" : "text-muted")}>
                {i === days.length - 1 ? "Today" : DAY.format(asDate(d.date))}
              </span>
            ))}
          </div>
        </figure>
      )}
    </div>
  );
}
