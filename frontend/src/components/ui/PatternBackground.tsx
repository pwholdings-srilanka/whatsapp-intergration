import { useId } from "react";
import { cn } from "@/lib/cn";

/**
 * Decorative tile of thin outline icons (invoice, chat bubble, phone, check circle, coin,
 * building), rotated -15..15°, with dots and rings in the gaps. Original artwork.
 * Accent stroke at low opacity. Never put it behind tables or forms.
 */
export function PatternBackground({ className, opacity = 0.1 }: { className?: string; opacity?: number }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg aria-hidden="true" className={cn("pointer-events-none absolute inset-0 size-full", className)}>
      <defs>
        <pattern id={`p${id}`} width="200" height="130" patternUnits="userSpaceOnUse">
          <g
            fill="none"
            stroke={`rgba(var(--accent-rgb), ${opacity})`}
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {/* invoice */}
            <g transform="translate(14 14) rotate(-12 13 16)">
              <path d="M4 2h14l6 6v22H4z" />
              <path d="M18 2v6h6M9 14h10M9 19h10M9 24h6" />
            </g>
            {/* chat bubble */}
            <g transform="translate(78 10) rotate(10 14 12)">
              <path d="M3 4h22a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H11l-6 5v-5H3a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" />
              <path d="M8 11h12M8 15h8" />
            </g>
            {/* phone */}
            <g transform="translate(150 16) rotate(-8 10 16)">
              <rect x="2" y="1" width="16" height="30" rx="3" />
              <path d="M8 26h4" />
            </g>
            {/* check circle */}
            <g transform="translate(40 74) rotate(14 13 13)">
              <circle cx="13" cy="13" r="12" />
              <path d="m8 13 4 4 7-8" />
            </g>
            {/* coin */}
            <g transform="translate(112 72) rotate(-15 13 13)">
              <circle cx="13" cy="13" r="12" />
              <circle cx="13" cy="13" r="8" />
              <path d="M13 9v8" />
            </g>
            {/* building */}
            <g transform="translate(168 80) rotate(6 12 16)">
              <path d="M2 30h22M5 30V6l10-4v28M15 12h6v18" />
              <path d="M9 10v2M9 16v2M9 22v2" />
            </g>
          </g>
          <g fill={`rgba(var(--accent-rgb), ${opacity})`}>
            <circle cx="62" cy="50" r="1.6" />
            <circle cx="138" cy="48" r="1.6" />
            <circle cx="10" cy="104" r="1.6" />
            <circle cx="96" cy="118" r="1.6" />
          </g>
          <g fill="none" stroke={`rgba(var(--accent-rgb), ${opacity})`} strokeWidth="1.5">
            <circle cx="188" cy="58" r="4" />
            <circle cx="84" cy="62" r="3" />
            <path d="M14 66a8 8 0 0 1 12 0" />
          </g>
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#p${id})`} />
    </svg>
  );
}
